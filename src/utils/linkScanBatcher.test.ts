import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { setStorageItem } from "../store";
import type { Bookmark, LastScanResultsState } from "../types";
import type { LinkCheckResult } from "./linkProbe";
import {
	createScanSnapshot,
	createUiProgressFlusher,
	LINK_SCAN_CONCURRENCY,
	runLinkScanWorkers,
	SCAN_UI_FLUSH_INTERVAL_MS,
	type ScanResultsMap,
} from "./linkScanBatcher";

function makeBookmarks(count: number): Bookmark[] {
	return Array.from({ length: count }, (_, idx) => ({
		id: `bm-${idx + 1}`,
		title: `Bookmark ${idx + 1}`,
		url: `https://example-${idx + 1}.com/path/${idx + 1}`,
		folderId: "folder-1",
		tags: [],
		summary: "",
		dateAdded: 1_700_000_000_000 + idx,
	}));
}

function createMockLocalStorage() {
	const store = new Map<string, string>();
	const setCalls: Array<{ key: string; bytes: number }> = [];

	const mockStorage = {
		getItem(key: string): string | null {
			return store.get(key) ?? null;
		},
		setItem(key: string, value: string): void {
			store.set(key, value);
			setCalls.push({
				key,
				bytes: Buffer.byteLength(value, "utf8"),
			});
		},
		removeItem(key: string): void {
			store.delete(key);
		},
		clear(): void {
			store.clear();
		},
		key(index: number): string | null {
			return Array.from(store.keys())[index] ?? null;
		},
		get length(): number {
			return store.size;
		},
	};

	return { mockStorage, store, setCalls };
}

describe("linkScanBatcher", () => {
	it("persists exactly once with <100 KB serialized JSON for a 1,000-link scan", async () => {
		const bookmarks = makeBookmarks(1000);
		const localResults: ScanResultsMap = {};
		let scannedCount = 0;

		const { mockStorage, store, setCalls } = createMockLocalStorage();
		const prevLocalStorage = (
			globalThis as { localStorage?: typeof localStorage }
		).localStorage;
		const prevChrome = (globalThis as { chrome?: unknown }).chrome;

		(globalThis as { localStorage?: unknown }).localStorage = mockStorage;
		(globalThis as { chrome?: unknown }).chrome = undefined;

		let setLastScanResultsCalls = 0;
		const persistedSnapshots: LastScanResultsState[] = [];
		const persistScanSnapshot = async (snapshot: LastScanResultsState) => {
			setLastScanResultsCalls += 1;
			persistedSnapshots.push(snapshot);
			await setStorageItem("bm_last_scan_results", snapshot);
		};

		let uiFlushCount = 0;
		const flusher = createUiProgressFlusher(() => {
			uiFlushCount += 1;
		}, SCAN_UI_FLUSH_INTERVAL_MS);
		flusher.start();

		const controller = new AbortController();
		let maxInFlight = 0;
		let inFlight = 0;

		try {
			await runLinkScanWorkers({
				targets: bookmarks,
				signal: controller.signal,
				resultsTarget: localResults,
				concurrencyLimit: LINK_SCAN_CONCURRENCY,
				checkBookmark: async (bm): Promise<LinkCheckResult> => {
					inFlight += 1;
					if (inFlight > maxInFlight) {
						maxInFlight = inFlight;
					}
					await Promise.resolve();
					inFlight -= 1;
					const idx = Number.parseInt(bm.id.replace("bm-", ""), 10);
					if (idx % 20 === 0) {
						return { alive: false, status: 404, message: "HTTP 404" };
					}
					return { alive: true, status: 200, message: "OK" };
				},
				onItemProcessed: () => {
					scannedCount += 1;
					flusher.markDirty();
				},
			});
		} finally {
			flusher.stop();
		}

		// Single lifecycle-boundary persistence on completion
		const finalSnapshot = createScanSnapshot(
			localResults,
			"all",
			"complete",
			scannedCount,
			bookmarks.length,
		);
		await persistScanSnapshot(finalSnapshot);

		// Restore globals
		(globalThis as { localStorage?: unknown }).localStorage = prevLocalStorage;
		(globalThis as { chrome?: unknown }).chrome = prevChrome;

		const scanStorageWrites = setCalls.filter(
			(c) => c.key === "bm_last_scan_results",
		);
		const cumulativeBytes = scanStorageWrites.reduce(
			(sum, entry) => sum + entry.bytes,
			0,
		);

		assert.equal(setLastScanResultsCalls, 1);
		assert.equal(scanStorageWrites.length, 1);
		assert.ok(
			cumulativeBytes < 100_000,
			`Expected cumulative serialized bytes < 100 KB, got ${cumulativeBytes} bytes`,
		);
		assert.ok(maxInFlight <= LINK_SCAN_CONCURRENCY);
		assert.equal(scannedCount, 1000);
		assert.equal(Object.keys(persistedSnapshots[0].results).length, 1000);
		assert.equal(persistedSnapshots[0].scanState, "complete");
		assert.ok(uiFlushCount <= 5);

		const savedRaw = store.get("bm_last_scan_results");
		assert.ok(savedRaw);
		const parsed = JSON.parse(savedRaw) as LastScanResultsState;
		assert.equal(parsed.scannedCount, 1000);
		assert.equal(parsed.totalToScan, 1000);
		assert.equal(parsed.scopeFolderId, "all");
		assert.equal(parsed.scanState, "complete");
		assert.equal(parsed.results["bm-20"]?.status, 404);
		assert.equal(parsed.results["bm-1"]?.alive, true);
	});

	it("batches in-flight UI updates to at most once per 250 ms and stops cleanly", async () => {
		const bookmarks = makeBookmarks(30);
		const localResults: ScanResultsMap = {};
		let scannedCount = 0;

		const flushTimestamps: number[] = [];
		const flushedCounts: number[] = [];
		const flusher = createUiProgressFlusher(() => {
			flushTimestamps.push(Date.now());
			flushedCounts.push(scannedCount);
		}, SCAN_UI_FLUSH_INTERVAL_MS);

		const controller = new AbortController();
		flusher.start();

		try {
			await runLinkScanWorkers({
				targets: bookmarks,
				signal: controller.signal,
				resultsTarget: localResults,
				concurrencyLimit: LINK_SCAN_CONCURRENCY,
				checkBookmark: async (): Promise<LinkCheckResult> => {
					await new Promise((resolve) => globalThis.setTimeout(resolve, 90));
					return { alive: true, status: 200, message: "OK" };
				},
				onItemProcessed: () => {
					scannedCount += 1;
					flusher.markDirty();
				},
			});
		} finally {
			flusher.stop();
		}

		// Final flush after workers finish
		flusher.flushNow();

		// 30 bookmarks / 5 workers * 90ms ~= 540ms => at most 2-3 interval flushes + 1 final flush
		assert.ok(
			flushTimestamps.length >= 2 && flushTimestamps.length <= 5,
			`Expected 2-5 batched UI flushes, got ${flushTimestamps.length}`,
		);
		assert.equal(flushedCounts[flushedCounts.length - 1], 30);

		// Confirm no dangling timer fires after stop()
		const countAfterStop = flushTimestamps.length;
		flusher.markDirty();
		await new Promise((resolve) => globalThis.setTimeout(resolve, 320));
		assert.equal(flushTimestamps.length, countAfterStop);
	});

	it("aborts workers mid-scan and creates an immutable partial snapshot with scanState idle", async () => {
		const bookmarks = makeBookmarks(25);
		const localResults: ScanResultsMap = {};
		let scannedCount = 0;
		const controller = new AbortController();

		const flusher = createUiProgressFlusher(() => {}, 50);
		flusher.start();

		try {
			await runLinkScanWorkers({
				targets: bookmarks,
				signal: controller.signal,
				resultsTarget: localResults,
				concurrencyLimit: LINK_SCAN_CONCURRENCY,
				checkBookmark: async (): Promise<LinkCheckResult> => {
					await new Promise((resolve) => globalThis.setTimeout(resolve, 15));
					return { alive: true, status: 200, message: "OK" };
				},
				onItemProcessed: () => {
					scannedCount += 1;
					flusher.markDirty();
					if (scannedCount === 5) {
						controller.abort();
					}
				},
			});
		} finally {
			flusher.stop();
		}

		assert.equal(controller.signal.aborted, true);
		assert.ok(scannedCount >= 5 && scannedCount < bookmarks.length);

		const partialSnapshot = createScanSnapshot(
			localResults,
			"folder-1",
			"idle",
			scannedCount,
			bookmarks.length,
		);
		assert.equal(partialSnapshot.scanState, "idle");
		assert.equal(
			Object.keys(partialSnapshot.results).length,
			partialSnapshot.scannedCount,
		);

		// Mutating localResults after snapshot creation must not affect the snapshot
		localResults["bm-extra"] = {
			alive: false,
			status: 500,
			message: "Mutated",
		};
		assert.equal(partialSnapshot.results["bm-extra"], undefined);
	});

	it("prevents regression: ToolsView has no continuous useEffect calling setLastScanResults and store guards bm_last_scan_results", () => {
		const toolsViewSource = readFileSync(
			new URL("../components/ToolsView.tsx", import.meta.url),
			"utf8",
		);
		const storeSource = readFileSync(
			new URL("../store.tsx", import.meta.url),
			"utf8",
		);

		// Ensure no useEffect block directly calls setLastScanResults
		const useEffectBlocks =
			toolsViewSource.match(
				/useEffect\(\s*\(\)\s*=>\s*\{[\s\S]*?\},\s*\[[\s\S]*?\]\s*\)/gu,
			) ?? [];
		for (const block of useEffectBlocks) {
			assert.equal(
				block.includes("setLastScanResults("),
				false,
				"Regression: ToolsView.tsx must not call setLastScanResults inside a useEffect hook",
			);
		}

		// Ensure lifecycle helpers exist in ToolsView
		assert.ok(
			toolsViewSource.includes("persistScanSnapshot"),
			"ToolsView.tsx must define persistScanSnapshot helper",
		);
		assert.ok(
			toolsViewSource.includes("localResultsRef"),
			"ToolsView.tsx must track active scan results in localResultsRef",
		);

		// Ensure store.tsx guards bm_last_scan_results with lastScanLoadedRef
		assert.ok(
			storeSource.includes("lastScanLoadedRef"),
			"store.tsx must guard bm_last_scan_results persistence with lastScanLoadedRef",
		);
	});
});
