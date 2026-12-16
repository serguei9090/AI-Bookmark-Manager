import type {
	Bookmark,
	CollectionReverseDelta,
	DeltaHistoryEntry,
	Folder,
	HistoryEntry,
	HistoryReverseDelta,
	LegacyHistoryEntry,
} from "../types";

export const HISTORY_PERSIST_DEBOUNCE_MS = 300;

export type HistoryStateSnapshot = {
	bookmarks: Bookmark[];
	folders: Folder[];
};

export function cloneBookmark(bookmark: Bookmark): Bookmark {
	return {
		...bookmark,
		tags: [...bookmark.tags],
	};
}

export function cloneFolder(folder: Folder): Folder {
	return { ...folder };
}

function tagsEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export function bookmarksEqual(a: Bookmark, b: Bookmark): boolean {
	return (
		a.id === b.id &&
		a.title === b.title &&
		a.url === b.url &&
		a.folderId === b.folderId &&
		a.summary === b.summary &&
		a.dateAdded === b.dateAdded &&
		a.favicon === b.favicon &&
		Boolean(a.manuallyAssigned) === Boolean(b.manuallyAssigned) &&
		Boolean(a.ignoredDead) === Boolean(b.ignoredDead) &&
		Boolean(a.aiFailed) === Boolean(b.aiFailed) &&
		(a.aiError ?? "") === (b.aiError ?? "") &&
		a.aiProcessingStartedAt === b.aiProcessingStartedAt &&
		tagsEqual(a.tags, b.tags)
	);
}

export function foldersEqual(a: Folder, b: Folder): boolean {
	return (
		a.id === b.id &&
		a.parentId === b.parentId &&
		a.name === b.name &&
		a.promptContext === b.promptContext
	);
}

function hashStringFNV1a(input: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

function hashBookmark(bm: Bookmark): number {
	const payload = [
		bm.id,
		bm.title,
		bm.url,
		bm.folderId ?? "",
		bm.summary,
		bm.tags.join("\u001f"),
		bm.manuallyAssigned ? "1" : "0",
		bm.ignoredDead ? "1" : "0",
		bm.aiFailed ? "1" : "0",
		bm.aiError ?? "",
	].join("\u001e");
	return hashStringFNV1a(payload);
}

function hashFolder(fol: Folder): number {
	const payload = [
		fol.id,
		fol.parentId ?? "",
		fol.name,
		fol.promptContext,
	].join("\u001e");
	return hashStringFNV1a(payload);
}

/**
 * Computes a fast, order-independent fingerprint of bookmarks and folders
 * so external Chrome bookmark changes can be detected without storing full snapshots.
 */
export function computeStateHash(
	bookmarks: readonly Bookmark[],
	folders: readonly Folder[],
): string {
	let bmXor = 0;
	let bmSum = 0;
	for (const bm of bookmarks) {
		const h = hashBookmark(bm);
		bmXor = (bmXor ^ h) >>> 0;
		bmSum = (bmSum + h) >>> 0;
	}

	let folXor = 0;
	let folSum = 0;
	for (const fol of folders) {
		const h = hashFolder(fol);
		folXor = (folXor ^ h) >>> 0;
		folSum = (folSum + h) >>> 0;
	}

	return `${bookmarks.length}:${folders.length}:${bmXor.toString(16)}:${bmSum.toString(16)}:${folXor.toString(16)}:${folSum.toString(16)}`;
}

export function isLegacyHistoryEntry(
	entry: HistoryEntry,
): entry is LegacyHistoryEntry {
	return entry.version !== 2 && "bookmarks" in entry && "folders" in entry;
}

export function isDeltaHistoryEntry(
	entry: HistoryEntry,
): entry is DeltaHistoryEntry {
	return entry.version === 2;
}

export function getHistoryEntryCounts(entry: HistoryEntry): {
	bookmarkCount: number;
	folderCount: number;
} {
	if (isLegacyHistoryEntry(entry)) {
		return {
			bookmarkCount: entry.bookmarkCount ?? entry.bookmarks.length,
			folderCount: entry.folderCount ?? entry.folders.length,
		};
	}
	return {
		bookmarkCount: entry.bookmarkCount,
		folderCount: entry.folderCount,
	};
}

function computeCollectionReverseDelta<T extends { id: string }>(
	before: readonly T[],
	after: readonly T[],
	equals: (a: T, b: T) => boolean,
	clone: (item: T) => T,
): CollectionReverseDelta<T> {
	const beforeMap = new Map<string, T>();
	for (const item of before) {
		beforeMap.set(item.id, item);
	}

	const afterMap = new Map<string, T>();
	const removedIds: string[] = [];
	for (const item of after) {
		afterMap.set(item.id, item);
		if (!beforeMap.has(item.id)) {
			removedIds.push(item.id);
		}
	}

	const restored: T[] = [];
	for (const item of before) {
		const afterItem = afterMap.get(item.id);
		if (!afterItem || !equals(item, afterItem)) {
			restored.push(clone(item));
		}
	}

	return { removedIds, restored };
}

export function computeReverseDelta(
	beforeBookmarks: readonly Bookmark[],
	beforeFolders: readonly Folder[],
	afterBookmarks: readonly Bookmark[],
	afterFolders: readonly Folder[],
): HistoryReverseDelta {
	return {
		bookmarks: computeCollectionReverseDelta(
			beforeBookmarks,
			afterBookmarks,
			bookmarksEqual,
			cloneBookmark,
		),
		folders: computeCollectionReverseDelta(
			beforeFolders,
			afterFolders,
			foldersEqual,
			cloneFolder,
		),
	};
}

function applyCollectionReverseDelta<T extends { id: string }>(
	current: readonly T[],
	delta: CollectionReverseDelta<T>,
	clone: (item: T) => T,
): T[] {
	const removedSet = new Set(delta.removedIds);
	const restoredMap = new Map<string, T>();
	for (const item of delta.restored) {
		restoredMap.set(item.id, clone(item));
	}

	const result: T[] = [];
	for (const item of current) {
		if (removedSet.has(item.id)) {
			continue;
		}
		const restoredItem = restoredMap.get(item.id);
		if (restoredItem) {
			result.push(restoredItem);
			restoredMap.delete(item.id);
		} else {
			result.push(clone(item));
		}
	}

	for (const remaining of restoredMap.values()) {
		result.push(remaining);
	}

	return result;
}

export function applyReverseDelta(
	state: HistoryStateSnapshot,
	delta: HistoryReverseDelta,
): HistoryStateSnapshot {
	return {
		bookmarks: applyCollectionReverseDelta(
			state.bookmarks,
			delta.bookmarks,
			cloneBookmark,
		),
		folders: applyCollectionReverseDelta(
			state.folders,
			delta.folders,
			cloneFolder,
		),
	};
}

export function createDeltaHistoryEntry(
	description: string,
	beforeBookmarks: readonly Bookmark[],
	beforeFolders: readonly Folder[],
	afterBookmarks: readonly Bookmark[],
	afterFolders: readonly Folder[],
	id: string = globalThis.crypto.randomUUID(),
	timestamp: number = Date.now(),
): DeltaHistoryEntry {
	return {
		version: 2,
		id,
		timestamp,
		description,
		bookmarkCount: afterBookmarks.length,
		folderCount: afterFolders.length,
		delta: computeReverseDelta(
			beforeBookmarks,
			beforeFolders,
			afterBookmarks,
			afterFolders,
		),
		stateHash: computeStateHash(afterBookmarks, afterFolders),
	};
}

export function createInitialHistoryEntry(
	bookmarks: readonly Bookmark[],
	folders: readonly Folder[],
	description = "System initialized (Startup)",
	id: string = globalThis.crypto.randomUUID(),
	timestamp: number = Date.now(),
): DeltaHistoryEntry {
	return {
		version: 2,
		id,
		timestamp,
		description,
		bookmarkCount: bookmarks.length,
		folderCount: folders.length,
		delta: {
			bookmarks: { removedIds: [], restored: [] },
			folders: { removedIds: [], restored: [] },
		},
		stateHash: computeStateHash(bookmarks, folders),
	};
}

export function createDivergenceFallbackEntry(
	description: string,
	currentBookmarks: readonly Bookmark[],
	currentFolders: readonly Folder[],
	id: string = globalThis.crypto.randomUUID(),
	timestamp: number = Date.now(),
): DeltaHistoryEntry {
	return {
		version: 2,
		id,
		timestamp,
		description,
		bookmarkCount: currentBookmarks.length,
		folderCount: currentFolders.length,
		delta: {
			bookmarks: { removedIds: [], restored: [] },
			folders: { removedIds: [], restored: [] },
		},
		stateHash: computeStateHash(currentBookmarks, currentFolders),
		fallbackSnapshot: {
			bookmarks: currentBookmarks.map(cloneBookmark),
			folders: currentFolders.map(cloneFolder),
		},
	};
}

/**
 * Reconstructs the exact bookmarks and folders state at `targetId` by walking
 * reverse deltas from the current live state back to `targetId`.
 * Legacy v1 entries and divergence fallback entries are returned directly.
 */
export function reconstructStateAtEntry(
	history: readonly HistoryEntry[],
	targetId: string,
	currentBookmarks: readonly Bookmark[],
	currentFolders: readonly Folder[],
): HistoryStateSnapshot | null {
	const targetIndex = history.findIndex((entry) => entry.id === targetId);
	if (targetIndex === -1) {
		return null;
	}

	const targetEntry = history[targetIndex];
	if (isLegacyHistoryEntry(targetEntry)) {
		return {
			bookmarks: targetEntry.bookmarks.map(cloneBookmark),
			folders: targetEntry.folders.map(cloneFolder),
		};
	}

	if (targetEntry.fallbackSnapshot) {
		return {
			bookmarks: targetEntry.fallbackSnapshot.bookmarks.map(cloneBookmark),
			folders: targetEntry.fallbackSnapshot.folders.map(cloneFolder),
		};
	}

	let state: HistoryStateSnapshot = {
		bookmarks: currentBookmarks.map(cloneBookmark),
		folders: currentFolders.map(cloneFolder),
	};

	for (let i = 0; i < targetIndex; i++) {
		const step = history[i];
		if (isLegacyHistoryEntry(step)) {
			state = {
				bookmarks: step.bookmarks.map(cloneBookmark),
				folders: step.folders.map(cloneFolder),
			};
		} else {
			state = applyReverseDelta(state, step.delta);
		}
	}

	return state;
}

export type DebouncedPersister<T> = {
	schedule: (value: T) => void;
	flush: () => void;
	flushImmediate: (value: T) => void;
	cancel: () => void;
	hasPending: () => boolean;
};

export function createDebouncedPersister<T>(
	persistFn: (value: T) => void | Promise<void>,
	delayMs: number = HISTORY_PERSIST_DEBOUNCE_MS,
): DebouncedPersister<T> {
	let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;
	let pendingValue: T | undefined;
	let pending = false;

	const runPersist = (value: T) => {
		try {
			const result = persistFn(value);
			if (result && typeof result.catch === "function") {
				result.catch((error: unknown) => {
					console.error("[HistoryPersister] Async persist failed:", error);
				});
			}
		} catch (error) {
			console.error("[HistoryPersister] Sync persist failed:", error);
		}
	};

	const cancel = () => {
		if (timerId !== null) {
			globalThis.clearTimeout(timerId);
			timerId = null;
		}
		pending = false;
		pendingValue = undefined;
	};

	const flush = () => {
		if (!pending) return;
		if (timerId !== null) {
			globalThis.clearTimeout(timerId);
			timerId = null;
		}
		const valueToWrite = pendingValue as T;
		pending = false;
		pendingValue = undefined;
		runPersist(valueToWrite);
	};

	const schedule = (value: T) => {
		pendingValue = value;
		pending = true;
		if (timerId !== null) {
			globalThis.clearTimeout(timerId);
		}
		timerId = globalThis.setTimeout(() => {
			flush();
		}, delayMs);
	};

	const flushImmediate = (value: T) => {
		cancel();
		runPersist(value);
	};

	const hasPending = () => pending;

	return {
		schedule,
		flush,
		flushImmediate,
		cancel,
		hasPending,
	};
}
