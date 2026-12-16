import { redactSecrets } from "./redactSecrets";

export type DebugLogEntry = {
	ts: number;
	level: "info" | "warn" | "error";
	source: "background" | "app";
	stage: string;
	bookmarkId?: string;
	title?: string;
	message: string;
};

export const DEBUG_LOG_KEY = "bm_debug_log";
export const DEBUG_LOG_MAX = 200;

async function readRaw(): Promise<DebugLogEntry[]> {
	if (typeof chrome !== "undefined" && chrome.storage?.local) {
		return new Promise((resolve) => {
			chrome.storage.local.get([DEBUG_LOG_KEY], (result) => {
				resolve((result[DEBUG_LOG_KEY] as DebugLogEntry[]) || []);
			});
		});
	}
	const item = localStorage.getItem(DEBUG_LOG_KEY);
	return item ? (JSON.parse(item) as DebugLogEntry[]) : [];
}

async function writeRaw(entries: DebugLogEntry[]): Promise<void> {
	if (typeof chrome !== "undefined" && chrome.storage?.local) {
		return new Promise((resolve) => {
			chrome.storage.local.set({ [DEBUG_LOG_KEY]: entries }, () => resolve());
		});
	}
	localStorage.setItem(DEBUG_LOG_KEY, JSON.stringify(entries));
}

/** Append one entry to the persistent ring buffer (survives popup/worker restarts). */
export async function debugLog(
	entry: Omit<DebugLogEntry, "ts" | "source"> &
		Partial<Pick<DebugLogEntry, "source">>,
): Promise<void> {
	try {
		const entries = await readRaw();
		entries.push({
			ts: Date.now(),
			source: entry.source || "app",
			level: entry.level,
			stage: entry.stage,
			bookmarkId: entry.bookmarkId,
			title: entry.title,
			message: redactSecrets(entry.message),
		});
		await writeRaw(entries.slice(-DEBUG_LOG_MAX));
	} catch (_e) {
		// Logging must never break the caller
	}
}

export async function readDebugLog(): Promise<DebugLogEntry[]> {
	try {
		return await readRaw();
	} catch (_e) {
		return [];
	}
}

export async function clearDebugLog(): Promise<void> {
	await writeRaw([]);
}

export function formatDebugLog(entries: DebugLogEntry[]): string {
	return entries
		.map(
			(e) =>
				`[${new Date(e.ts).toISOString()}] ${e.level.toUpperCase()} (${e.source}/${e.stage})${
					e.title ? ` "${e.title}"` : ""
				}${e.bookmarkId ? ` [#${e.bookmarkId}]` : ""}: ${redactSecrets(e.message)}`,
		)
		.join("\n");
}
