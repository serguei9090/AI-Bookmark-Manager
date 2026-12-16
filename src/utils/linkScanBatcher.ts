import type { Bookmark, LastScanResultsState } from "../types";
import type { LinkCheckResult } from "./linkProbe";

export const SCAN_UI_FLUSH_INTERVAL_MS = 250;
export const LINK_SCAN_CONCURRENCY = 5;

export type ScanResultsMap = Record<string, LinkCheckResult>;

export type UiProgressFlusher = Readonly<{
	start: () => void;
	markDirty: () => void;
	flushNow: () => void;
	stop: () => void;
}>;

/**
 * Create a shallow-cloned, immutable LastScanResultsState snapshot so later
 * mutations to a mutable scan ref cannot alias persisted context/storage data.
 */
export function createScanSnapshot(
	results: Readonly<ScanResultsMap>,
	scopeFolderId: string,
	scanState: LastScanResultsState["scanState"],
	scannedCount: number,
	totalToScan: number,
): LastScanResultsState {
	return {
		results: { ...results },
		scopeFolderId,
		scanState,
		scannedCount,
		totalToScan,
	};
}

/**
 * Batch high-frequency scan progress updates onto a fixed timer interval so
 * React state updates at most once per interval while workers run, with an
 * explicit final flush and clean timer teardown.
 */
export function createUiProgressFlusher(
	onFlush: () => void,
	intervalMs: number = SCAN_UI_FLUSH_INTERVAL_MS,
): UiProgressFlusher {
	let timerId: ReturnType<typeof globalThis.setInterval> | null = null;
	let isDirty = false;

	const flushIfDirty = (): void => {
		if (!isDirty) {
			return;
		}
		isDirty = false;
		onFlush();
	};

	const stop = (): void => {
		if (timerId !== null) {
			globalThis.clearInterval(timerId);
			timerId = null;
		}
		isDirty = false;
	};

	const start = (): void => {
		stop();
		timerId = globalThis.setInterval(flushIfDirty, intervalMs);
	};

	const markDirty = (): void => {
		isDirty = true;
	};

	const flushNow = (): void => {
		isDirty = false;
		onFlush();
	};

	return {
		start,
		markDirty,
		flushNow,
		stop,
	};
}

export type RunLinkScanWorkersOptions = Readonly<{
	targets: readonly Bookmark[];
	signal: AbortSignal;
	resultsTarget: ScanResultsMap;
	checkBookmark: (
		bookmark: Bookmark,
		signal: AbortSignal,
	) => Promise<LinkCheckResult>;
	onItemProcessed: () => void;
	concurrencyLimit?: number;
}>;

/**
 * Run bounded-concurrency link checks over target bookmarks, writing each
 * result directly into the mutable resultsTarget map and notifying the caller
 * without triggering per-link React state or AppContext writes.
 */
export async function runLinkScanWorkers(
	options: RunLinkScanWorkersOptions,
): Promise<void> {
	const {
		targets,
		signal,
		resultsTarget,
		checkBookmark,
		onItemProcessed,
		concurrencyLimit = LINK_SCAN_CONCURRENCY,
	} = options;

	let index = 0;

	const worker = async (): Promise<void> => {
		while (index < targets.length && !signal.aborted) {
			const currentIndex = index++;
			if (currentIndex >= targets.length) {
				break;
			}

			const bookmark = targets[currentIndex];
			try {
				const result = await checkBookmark(bookmark, signal);
				if (signal.aborted) {
					break;
				}
				resultsTarget[bookmark.id] = result;
				onItemProcessed();
			} catch (err) {
				if (signal.aborted) {
					break;
				}
				console.warn(
					`[LinkScan] Link check failed for bookmark ${bookmark.id}:`,
					err,
				);
				resultsTarget[bookmark.id] = {
					alive: false,
					status: 0,
					message: "Failed Check",
				};
				onItemProcessed();
			}
		}
	};

	const workerCount = Math.min(concurrencyLimit, targets.length);
	const workers = Array.from({ length: workerCount }, worker);
	await Promise.all(workers);
}
