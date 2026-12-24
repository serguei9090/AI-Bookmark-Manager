import React, {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useState,
} from "react";
import {
	autoSortBookmarks,
	summarizeBookmark,
	withRetry,
} from "./services/aiService";
import {
	type BookmarkMetaItem,
	type FolderMetaItem,
	getCachedMetadataFolderId,
	invalidateMetadataFolderCache,
	isInternalSyncOperation,
	loadFromShadowFolder,
	METADATA_FOLDER_NAME,
	migrateLegacyMetadataIfNeeded,
	saveToShadowFolder,
} from "./services/syncStorage";
import type {
	Bookmark,
	Folder,
	HealthScanHistoryEntry,
	HistoryEntry,
	LastScanResultsState,
	Settings,
	Toast,
	ToastType,
} from "./types";
import { decryptSettings, encryptSettings } from "./utils/crypto";
import { debugLog } from "./utils/debugLog";
import {
	computeStateHash,
	createDebouncedPersister,
	createDeltaHistoryEntry,
	createDivergenceFallbackEntry,
	createInitialHistoryEntry,
	type DebouncedPersister,
	HISTORY_PERSIST_DEBOUNCE_MS,
	isDeltaHistoryEntry,
	reconstructStateAtEntry,
} from "./utils/historyDelta";
import { redactSecrets } from "./utils/redactSecrets";
import { isExtension } from "./utils/urlUtils";

// Initial Data
const initialBookmarks: Bookmark[] = [];

const initialFolders: Folder[] = [];

const initialSettings: Settings = {
	provider: "gemini",
	model: "gemini-3.5-flash",
	customUrl: "",
	apiKey: "",
	systemPrompt: "You are an intelligent bookmark manager assistant.",
	darkMode: false,
	temperature: 0.7,
	maxTokens: 0,
	viewMode: "dashboard",
	geminiUrl: "",
	geminiApiKey: "",
	openaiUrl: "",
	openaiApiKey: "",
	ollamaUrl: "",
	ollamaApiKey: "",
	lmstudioUrl: "",
	lmstudioApiKey: "",
	customApiKey: "",
	maxHistoryEntries: 10,
	autoOrganizeEnabled: false,
	monitoredFolderId: "",
	apiRequestsPerMinute: 15,
};

// Chrome-protected root bookmark node IDs — never modify these directly
const CHROME_ROOT_IDS = new Set(["0", "1", "2", "3"]);

/** Safe wrapper: skip chrome.bookmarks.update on protected root nodes */
const safeBmUpdate = (
	id: string,
	changes: { title?: string; url?: string },
	cb: () => void,
) => {
	if (CHROME_ROOT_IDS.has(id)) {
		cb();
		return;
	}
	chrome.bookmarks.update(id, changes, () => cb());
};

/** Safe wrapper: skip chrome.bookmarks.move on protected root nodes */
const safeBmMove = (id: string, dest: { parentId: string }, cb: () => void) => {
	if (CHROME_ROOT_IDS.has(id)) {
		cb();
		return;
	}
	chrome.bookmarks.move(id, dest, () => cb());
};

/** Safe wrapper: skip chrome.bookmarks.remove on protected root nodes */
const safeBmRemove = (id: string, cb: () => void) => {
	if (CHROME_ROOT_IDS.has(id)) {
		cb();
		return;
	}
	chrome.bookmarks.remove(id, () => cb());
};

/** Safe wrapper: skip chrome.bookmarks.removeTree on protected root nodes */
const safeBmRemoveTree = (id: string, cb: () => void) => {
	if (CHROME_ROOT_IDS.has(id)) {
		cb();
		return;
	}
	chrome.bookmarks.removeTree(id, () => cb());
};

/** Default concurrency cap for batched chrome.bookmarks IPC calls */
export const CHROME_API_BATCH_SIZE = 25;

/** Run async tasks in bounded Promise.all batches to avoid serial IPC stalls */
export async function runInBatches<T, R>(
	items: readonly T[],
	worker: (item: T) => Promise<R>,
	batchSize: number = CHROME_API_BATCH_SIZE,
): Promise<R[]> {
	const effectiveBatchSize = Math.max(1, Math.floor(batchSize));
	const results: R[] = [];
	for (let i = 0; i < items.length; i += effectiveBatchSize) {
		const chunk = items.slice(i, i + effectiveBatchSize);
		const batchResults = await Promise.all(chunk.map(worker));
		results.push(...batchResults);
	}
	return results;
}

const createChromeBookmark = (
	details: chrome.bookmarks.CreateDetails,
): Promise<chrome.bookmarks.BookmarkTreeNode | undefined> =>
	new Promise((resolve) => {
		chrome.bookmarks.create(details, (created) => resolve(created));
	});

const safeBmUpdateAsync = (
	id: string,
	changes: { title?: string; url?: string },
): Promise<void> =>
	new Promise((resolve) => {
		safeBmUpdate(id, changes, resolve);
	});

const safeBmMoveAsync = (
	id: string,
	dest: { parentId: string },
): Promise<void> =>
	new Promise((resolve) => {
		safeBmMove(id, dest, resolve);
	});

const safeBmRemoveAsync = (id: string): Promise<void> =>
	new Promise((resolve) => {
		safeBmRemove(id, resolve);
	});

const safeBmRemoveTreeAsync = (id: string): Promise<void> =>
	new Promise((resolve) => {
		safeBmRemoveTree(id, resolve);
	});

const getFlatChromeTree = (): Promise<chrome.bookmarks.BookmarkTreeNode[]> =>
	new Promise((resolve) => {
		chrome.bookmarks.getTree((tree) => {
			const list: chrome.bookmarks.BookmarkTreeNode[] = [];
			const traverse = (node: chrome.bookmarks.BookmarkTreeNode) => {
				list.push(node);
				if (node.children) {
					for (const child of node.children) {
						traverse(child);
					}
				}
			};
			if (tree && tree.length > 0) {
				traverse(tree[0]);
			}
			resolve(list);
		});
	});

const folderLookupKey = (parentId: string, title: string): string =>
	`${parentId}\0${title}`;

const pushToQueueMap = <T,>(
	map: Map<string, T[]>,
	key: string,
	value: T,
): void => {
	const existing = map.get(key);
	if (existing) {
		existing.push(value);
	} else {
		map.set(key, [value]);
	}
};

const claimFromQueueMap = <T,>(
	map: Map<string, T[]>,
	key: string,
): T | undefined => {
	const queue = map.get(key);
	if (!queue || queue.length === 0) {
		return undefined;
	}
	return queue.shift();
};

const partitionReadyFolders = (
	pending: readonly Folder[],
	resolvedIds: Readonly<Record<string, string>>,
	knownFolderIds: ReadonlyMap<string, Folder>,
): { ready: Folder[]; nextPending: Folder[] } => {
	const ready: Folder[] = [];
	const nextPending: Folder[] = [];
	for (const folder of pending) {
		const hasResolvedParent =
			!folder.parentId ||
			Boolean(resolvedIds[folder.parentId]) ||
			!knownFolderIds.has(folder.parentId);
		if (hasResolvedParent) {
			ready.push(folder);
		} else {
			nextPending.push(folder);
		}
	}
	return { ready, nextPending };
};

type BookmarkReconcileTask =
	| {
			kind: "update_or_move";
			bm: Bookmark;
			existing: chrome.bookmarks.BookmarkTreeNode;
			parentId: string;
	  }
	| {
			kind: "create";
			bm: Bookmark;
			parentId: string;
	  };

/**
 * Reconcile Chrome's bookmark tree to match a target snapshot using O(1) lookup
 * maps and bounded parallel batches.
 */
export async function revertChromeBookmarksTree(
	targetBookmarks: readonly Bookmark[],
	targetFolders: readonly Folder[],
	batchSize: number = CHROME_API_BATCH_SIZE,
): Promise<void> {
	const currentNodes = await getFlatChromeTree();
	const currentFolders = currentNodes.filter((n) => !n.url && n.id !== "0");
	const currentBookmarks = currentNodes.filter((n) => Boolean(n.url));

	const targetFolderById = new Map<string, Folder>();
	for (const folder of targetFolders) {
		targetFolderById.set(folder.id, folder);
	}

	const currentFoldersByKey = new Map<
		string,
		chrome.bookmarks.BookmarkTreeNode[]
	>();
	for (const folder of currentFolders) {
		if (folder.parentId) {
			pushToQueueMap(
				currentFoldersByKey,
				folderLookupKey(folder.parentId, folder.title),
				folder,
			);
		}
	}

	const currentBookmarksByUrl = new Map<
		string,
		chrome.bookmarks.BookmarkTreeNode[]
	>();
	for (const bookmark of currentBookmarks) {
		if (bookmark.url) {
			pushToQueueMap(currentBookmarksByUrl, bookmark.url, bookmark);
		}
	}

	const oldIdToNewId: Record<string, string> = {
		"1": "1", // Bookmarks Bar
		"2": "2", // Other Bookmarks
		"3": "3", // Mobile Bookmarks
	};

	// Phase 1: Create missing folders level-by-level in topological order
	let pendingFolders = targetFolders.filter((f) => !oldIdToNewId[f.id]);
	while (pendingFolders.length > 0) {
		let { ready, nextPending } = partitionReadyFolders(
			pendingFolders,
			oldIdToNewId,
			targetFolderById,
		);

		// Break cyclic parent references by falling back to Bookmarks Bar ("1")
		if (ready.length === 0) {
			ready = [pendingFolders[0]];
			nextPending = pendingFolders.slice(1);
		}

		const foldersToCreate: Array<{ folder: Folder; parentId: string }> = [];
		for (const folder of ready) {
			const parentId =
				folder.parentId && oldIdToNewId[folder.parentId]
					? oldIdToNewId[folder.parentId]
					: "1";
			const existing = claimFromQueueMap(
				currentFoldersByKey,
				folderLookupKey(parentId, folder.name),
			);
			if (existing) {
				oldIdToNewId[folder.id] = existing.id;
			} else {
				foldersToCreate.push({ folder, parentId });
			}
		}

		await runInBatches(
			foldersToCreate,
			async ({ folder, parentId }) => {
				const created = await createChromeBookmark({
					parentId,
					title: folder.name,
				});
				if (created) {
					oldIdToNewId[folder.id] = created.id;
				}
			},
			batchSize,
		);

		pendingFolders = nextPending;
	}

	// Phase 2: Pre-claim matching bookmarks by URL before launching parallel batches
	const createdBookmarkIds = new Set<string>();
	const bookmarkTasks: BookmarkReconcileTask[] = [];

	for (const bm of targetBookmarks) {
		const parentId =
			bm.folderId && oldIdToNewId[bm.folderId]
				? oldIdToNewId[bm.folderId]
				: "1";
		const existing = claimFromQueueMap(currentBookmarksByUrl, bm.url);

		if (existing) {
			oldIdToNewId[bm.id] = existing.id;
			createdBookmarkIds.add(existing.id);

			if (!CHROME_ROOT_IDS.has(existing.id)) {
				const needsTitleUpdate = existing.title !== bm.title;
				const needsMove = existing.parentId !== parentId;
				if (needsTitleUpdate || needsMove) {
					bookmarkTasks.push({
						kind: "update_or_move",
						bm,
						existing,
						parentId,
					});
				}
			}
		} else {
			bookmarkTasks.push({ kind: "create", bm, parentId });
		}
	}

	await runInBatches(
		bookmarkTasks,
		async (task) => {
			if (task.kind === "update_or_move") {
				if (task.existing.title !== task.bm.title) {
					await safeBmUpdateAsync(task.existing.id, { title: task.bm.title });
				}
				if (task.existing.parentId !== task.parentId) {
					await safeBmMoveAsync(task.existing.id, {
						parentId: task.parentId,
					});
				}
				return;
			}

			const created = await createChromeBookmark({
				parentId: task.parentId,
				title: task.bm.title,
				url: task.bm.url,
			});
			if (created) {
				oldIdToNewId[task.bm.id] = created.id;
				createdBookmarkIds.add(created.id);
			}
		},
		batchSize,
	);

	// Phase 3: Delete stale bookmarks in bounded batches
	const staleBookmarks = currentBookmarks.filter(
		(cb) => !createdBookmarkIds.has(cb.id) && !CHROME_ROOT_IDS.has(cb.id),
	);
	await runInBatches(
		staleBookmarks,
		(cb) => safeBmRemoveAsync(cb.id),
		batchSize,
	);

	// Phase 4: Delete root-most stale folders in bounded batches (never touch roots)
	const targetNewFolderIds = new Set(Object.values(oldIdToNewId));
	const staleFolders = currentFolders.filter(
		(cf) => !CHROME_ROOT_IDS.has(cf.id) && !targetNewFolderIds.has(cf.id),
	);
	const staleFolderIds = new Set(staleFolders.map((cf) => cf.id));
	const rootMostStaleFolders = staleFolders.filter(
		(cf) => !cf.parentId || !staleFolderIds.has(cf.parentId),
	);
	await runInBatches(
		rootMostStaleFolders,
		(cf) => safeBmRemoveTreeAsync(cf.id),
		batchSize,
	);

	// Phase 5: Persist metadata with resolved IDs
	const bmsMeta: Record<string, BookmarkMetaItem> = {};
	for (const b of targetBookmarks) {
		const newId = oldIdToNewId[b.id] || b.id;
		bmsMeta[newId] = {
			tags: b.tags,
			summary: b.summary,
			manuallyAssigned: b.manuallyAssigned || false,
		};
	}

	const folsMeta: Record<string, FolderMetaItem> = {};
	for (const f of targetFolders) {
		const newId = oldIdToNewId[f.id] || f.id;
		folsMeta[newId] = { promptContext: f.promptContext };
	}

	await setStorageItem("bm_metadata_bookmarks", bmsMeta);
	await setStorageItem("bm_metadata_folders", folsMeta);
}

/**
 * Inject a preset folder/bookmark hierarchy into Chrome using bounded parallel
 * batches and a single metadata read/write per storage key.
 */
export async function injectPresetDataIntoChrome(
	name: string,
	bms: readonly Bookmark[],
	fols: readonly Folder[],
	batchSize: number = CHROME_API_BATCH_SIZE,
): Promise<void> {
	const presetRoot = await createChromeBookmark({
		parentId: "1",
		title: `Preset: ${name}`,
	});
	if (!presetRoot) {
		throw new Error(`Failed to create preset root folder: ${name}`);
	}

	const folderIdMap: Record<string, string> = {};
	const folderById = new Map<string, Folder>();
	for (const folder of fols) {
		folderById.set(folder.id, folder);
	}

	const currentFoldersMeta =
		(await getStorageItem<Record<string, FolderMetaItem>>(
			"bm_metadata_folders",
		)) ?? {};

	let pendingFolders = [...fols];
	while (pendingFolders.length > 0) {
		let { ready, nextPending } = partitionReadyFolders(
			pendingFolders,
			folderIdMap,
			folderById,
		);

		if (ready.length === 0) {
			ready = [pendingFolders[0]];
			nextPending = pendingFolders.slice(1);
		}

		await runInBatches(
			ready,
			async (folder) => {
				const parentId =
					folder.parentId && folderIdMap[folder.parentId]
						? folderIdMap[folder.parentId]
						: presetRoot.id;
				const createdFolder = await createChromeBookmark({
					parentId,
					title: folder.name,
				});
				if (createdFolder) {
					folderIdMap[folder.id] = createdFolder.id;
					currentFoldersMeta[createdFolder.id] = {
						promptContext: folder.promptContext || "",
					};
				}
			},
			batchSize,
		);

		pendingFolders = nextPending;
	}

	await setStorageItem("bm_metadata_folders", currentFoldersMeta);

	const currentBookmarksMeta =
		(await getStorageItem<Record<string, BookmarkMetaItem>>(
			"bm_metadata_bookmarks",
		)) ?? {};

	await runInBatches(
		bms,
		async (bm) => {
			const parentId =
				bm.folderId && folderIdMap[bm.folderId]
					? folderIdMap[bm.folderId]
					: presetRoot.id;
			const createdBookmark = await createChromeBookmark({
				parentId,
				title: bm.title,
				url: bm.url,
			});
			if (createdBookmark) {
				currentBookmarksMeta[createdBookmark.id] = {
					tags: bm.tags || [],
					summary: bm.summary || "",
					manuallyAssigned: bm.manuallyAssigned || false,
				};
			}
		},
		batchSize,
	);

	await setStorageItem("bm_metadata_bookmarks", currentBookmarksMeta);
}

/** Normalize a parentId: map null / "0" / undefined -> "1" (Bookmarks Bar) */
const safeParentId = (id: string | null | undefined): string =>
	!id || (CHROME_ROOT_IDS.has(id) && id !== "1" && id !== "2" && id !== "3")
		? "1"
		: id;

// Utility functions for storage persistence
async function getStorageItem<T = unknown>(key: string): Promise<T | null> {
	if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
		return new Promise((resolve) => {
			chrome.storage.local.get([key], (result) => {
				resolve((result[key] as T) ?? null);
			});
		});
	}
	const item = localStorage.getItem(key);
	return item ? (JSON.parse(item) as T) : null;
}

export async function setStorageItem(
	key: string,
	value: unknown,
	syncShadow: typeof saveToShadowFolder = saveToShadowFolder,
): Promise<void> {
	if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
		await new Promise<void>((resolve) => {
			chrome.storage.local.set({ [key]: value }, () => {
				resolve();
			});
		});

		// Cross-device sync: only bookmark and folder metadata are mirrored
		// into the `.ai_bookmark_metadata` shadow folder.
		if (key === "bm_metadata_bookmarks" || key === "bm_metadata_folders") {
			try {
				const bmsMeta =
					key === "bm_metadata_bookmarks"
						? (value as Record<string, BookmarkMetaItem>)
						: ((await getStorageItem<Record<string, BookmarkMetaItem>>(
								"bm_metadata_bookmarks",
							)) ?? {});
				const folsMeta =
					key === "bm_metadata_folders"
						? (value as Record<string, FolderMetaItem>)
						: ((await getStorageItem<Record<string, FolderMetaItem>>(
								"bm_metadata_folders",
							)) ?? {});
				syncShadow(bmsMeta, folsMeta).catch((err) => {
					console.warn("[SyncStorage] Background shadow save error:", err);
				});
			} catch (e) {
				console.warn("[SyncStorage] Failed syncing to shadow folder:", e);
			}
		}
		return;
	}
	localStorage.setItem(key, JSON.stringify(value));
}

const resolveBatchFolderChromeParentId = (
	folder: Folder,
	folderById: ReadonlyMap<string, Folder>,
	idMap: Readonly<Record<string, string>>,
): string => {
	if (folder.parentId && folderById.has(folder.parentId)) {
		const mappedParentId = idMap[folder.parentId];
		return mappedParentId ? mappedParentId : safeParentId(null);
	}
	return safeParentId(folder.parentId);
};

const formatBatchAddFoldersDescription = (
	createdCount: number,
	firstCreatedName: string,
	customDescription?: string,
): string => {
	if (customDescription) return customDescription;
	if (createdCount === 1) return `Added folder: ${firstCreatedName}`;
	return `Added ${createdCount} folders`;
};

/**
 * Create missing folders in Chrome level-by-level with bounded concurrency and
 * a single `bm_metadata_folders` storage write.
 * Returns a map from each requested blueprint folder ID to its new Chrome ID,
 * or `""` when Chrome fails to create that folder.
 */
export async function createFoldersInChromeBatch(
	foldersToCreate: readonly Folder[],
	batchSize: number = CHROME_API_BATCH_SIZE,
): Promise<Record<string, string>> {
	if (foldersToCreate.length === 0) {
		return {};
	}

	const folderById = new Map<string, Folder>();
	for (const folder of foldersToCreate) {
		folderById.set(folder.id, folder);
	}

	const idMap: Record<string, string> = {};
	const createdMeta: Record<string, FolderMetaItem> = {};
	let pendingFolders = [...foldersToCreate];

	while (pendingFolders.length > 0) {
		let { ready, nextPending } = partitionReadyFolders(
			pendingFolders,
			idMap,
			folderById,
		);

		if (ready.length === 0) {
			ready = [pendingFolders[0]];
			nextPending = pendingFolders.slice(1);
		}

		await runInBatches(
			ready,
			async (folder) => {
				const parentId = resolveBatchFolderChromeParentId(
					folder,
					folderById,
					idMap,
				);
				const created = await createChromeBookmark({
					parentId,
					title: folder.name,
				});
				if (!created) {
					console.error("Failed to create folder:", chrome.runtime.lastError);
					idMap[folder.id] = "";
					return;
				}
				idMap[folder.id] = created.id;
				createdMeta[created.id] = {
					promptContext: folder.promptContext ?? "",
				};
			},
			batchSize,
		);

		pendingFolders = nextPending;
	}

	if (Object.keys(createdMeta).length > 0) {
		const currentMeta =
			(await getStorageItem<Record<string, FolderMetaItem>>(
				"bm_metadata_folders",
			)) ?? {};
		const mergedMeta: Record<string, FolderMetaItem> = {
			...currentMeta,
			...createdMeta,
		};
		await setStorageItem("bm_metadata_folders", mergedMeta);
	}

	return idMap;
}

const createFoldersInSandboxBatch = (
	foldersToCreate: readonly Folder[],
): {
	readonly idMap: Record<string, string>;
	readonly createdFolders: Folder[];
	readonly createdMeta: Record<string, FolderMetaItem>;
} => {
	const folderById = new Map<string, Folder>();
	for (const folder of foldersToCreate) {
		folderById.set(folder.id, folder);
	}

	const idMap: Record<string, string> = {};
	const createdFolders: Folder[] = [];
	const createdMeta: Record<string, FolderMetaItem> = {};
	let pendingFolders = [...foldersToCreate];

	while (pendingFolders.length > 0) {
		let { ready, nextPending } = partitionReadyFolders(
			pendingFolders,
			idMap,
			folderById,
		);

		if (ready.length === 0) {
			ready = [pendingFolders[0]];
			nextPending = pendingFolders.slice(1);
		}

		for (const folder of ready) {
			const newId = crypto.randomUUID();
			let resolvedParentId: string | null = folder.parentId;
			if (folder.parentId && folderById.has(folder.parentId)) {
				resolvedParentId = idMap[folder.parentId] ?? null;
			}
			idMap[folder.id] = newId;
			createdFolders.push({
				id: newId,
				parentId: resolvedParentId,
				name: folder.name,
				promptContext: folder.promptContext ?? "",
			});
			createdMeta[newId] = {
				promptContext: folder.promptContext ?? "",
			};
		}

		pendingFolders = nextPending;
	}

	return { idMap, createdFolders, createdMeta };
};

export interface RunBatchAddFoldersOptions {
	readonly foldersToCreate: readonly Folder[];
	readonly description?: string;
	readonly isExtensionEnv?: boolean;
	readonly batchSize?: number;
	readonly getBookmarks: () => readonly Bookmark[];
	readonly getFolders: () => readonly Folder[];
	readonly setReconciling: (value: boolean) => void;
	readonly loadData: () => Promise<{
		bookmarks: Bookmark[];
		folders: Folder[];
	}>;
	readonly setFoldersState: (nextFolders: Folder[]) => void;
	readonly pushHistory: (
		description: string,
		beforeBookmarks: readonly Bookmark[],
		beforeFolders: readonly Folder[],
		afterBookmarks: readonly Bookmark[],
		afterFolders: readonly Folder[],
	) => void;
}

export async function runBatchAddFolders(
	options: RunBatchAddFoldersOptions,
): Promise<Record<string, string>> {
	const {
		foldersToCreate,
		description,
		isExtensionEnv = isExtension,
		batchSize = CHROME_API_BATCH_SIZE,
		getBookmarks,
		getFolders,
		setReconciling,
		loadData,
		setFoldersState,
		pushHistory,
	} = options;

	if (foldersToCreate.length === 0) {
		return {};
	}

	const prevBookmarks = getBookmarks();
	const prevFolders = getFolders();

	if (isExtensionEnv) {
		setReconciling(true);
		try {
			const idMap = await createFoldersInChromeBatch(
				foldersToCreate,
				batchSize,
			);
			const createdEntries = foldersToCreate.filter((f) =>
				Boolean(idMap[f.id]),
			);
			if (createdEntries.length > 0) {
				const loaded = await loadData();
				pushHistory(
					formatBatchAddFoldersDescription(
						createdEntries.length,
						createdEntries[0].name,
						description,
					),
					prevBookmarks,
					prevFolders,
					loaded.bookmarks,
					loaded.folders,
				);
			}
			return idMap;
		} finally {
			setReconciling(false);
		}
	}

	const { idMap, createdFolders, createdMeta } =
		createFoldersInSandboxBatch(foldersToCreate);
	const nextFolders = [...prevFolders, ...createdFolders];
	setFoldersState(nextFolders);
	pushHistory(
		formatBatchAddFoldersDescription(
			createdFolders.length,
			createdFolders[0].name,
			description,
		),
		prevBookmarks,
		prevFolders,
		prevBookmarks,
		nextFolders,
	);

	const currentMeta =
		(await getStorageItem<Record<string, FolderMetaItem>>(
			"bm_metadata_folders",
		)) ?? {};
	await setStorageItem("bm_metadata_folders", {
		...currentMeta,
		...createdMeta,
	});

	return idMap;
}

export type BulkBookmarkMetadataUpdate = {
	summary: string;
	tags: string[];
};

export type BulkSummarizeProgress = {
	done: number;
	total: number;
};

type StoredBookmarkMetaItem = BookmarkMetaItem & {
	aiProcessingStartedAt?: number;
};

export async function persistBulkBookmarkMetadata(
	updates: ReadonlyMap<string, BulkBookmarkMetadataUpdate>,
	syncShadow: typeof saveToShadowFolder = saveToShadowFolder,
): Promise<void> {
	if (updates.size === 0) return;

	const currentMeta =
		(await getStorageItem<Record<string, StoredBookmarkMetaItem>>(
			"bm_metadata_bookmarks",
		)) ?? {};
	const nextMeta: Record<string, StoredBookmarkMetaItem> = { ...currentMeta };

	for (const [id, update] of updates) {
		const existing = nextMeta[id];
		nextMeta[id] = {
			...existing,
			tags: update.tags,
			summary: update.summary,
		};
	}

	await setStorageItem("bm_metadata_bookmarks", nextMeta, syncShadow);
}

export function applyBulkSummaryUpdates(
	bookmarks: readonly Bookmark[],
	updates: ReadonlyMap<string, BulkBookmarkMetadataUpdate>,
): Bookmark[] {
	if (updates.size === 0) return [...bookmarks];
	return bookmarks.map((bm) => {
		const update = updates.get(bm.id);
		if (!update) return bm;
		return {
			...bm,
			summary: update.summary,
			tags: update.tags,
		};
	});
}

function selectBulkSummarizeTargets(
	bookmarks: readonly Bookmark[],
	mode: "unsummarized" | "all",
): Bookmark[] {
	return bookmarks.filter((b) => {
		const lowerUrl = b.url?.toLowerCase() ?? "";
		const isWebLink =
			lowerUrl.startsWith("http://") || lowerUrl.startsWith("https://");
		if (!isWebLink) return false;

		if (mode === "unsummarized") {
			return b.summary === "";
		}
		return true;
	});
}

async function summarizeSingleBookmarkForBulk(
	bm: Bookmark,
	settings: Settings,
	summarize: typeof summarizeBookmark,
): Promise<BulkBookmarkMetadataUpdate> {
	try {
		const data = await summarize(bm, settings);
		const newTags =
			Array.isArray(data.tags) && data.tags.length > 0
				? Array.from(new Set(data.tags))
				: ["ai-generated"];

		return {
			summary: data.summary || "Summary generated successfully.",
			tags: newTags,
		};
	} catch (e) {
		console.error(`Bulk summarize failed for ${bm.title}:`, e);
		const errMsg = redactSecrets(
			e instanceof Error ? e.message : "connection failed",
		);
		return {
			summary: `Failsafe Summary for ${bm.title}: expert reference. (Error: ${errMsg})`,
			tags: ["failsafe", "ai"],
		};
	}
}

export type RunBulkSummarizeOptions = {
	mode: "unsummarized" | "all";
	bookmarks: readonly Bookmark[];
	folders: readonly Folder[];
	settings: Settings;
	isAborted: () => boolean;
	getLatestBookmarks?: () => readonly Bookmark[];
	getLatestFolders?: () => readonly Folder[];
	summarize?: typeof summarizeBookmark;
	onProgress?: (progress: BulkSummarizeProgress) => void;
	onBatchApplied?: (
		nextBookmarks: Bookmark[],
		batchUpdates: ReadonlyMap<string, BulkBookmarkMetadataUpdate>,
	) => void;
	onHistoryCommit?: (
		description: string,
		beforeBookmarks: readonly Bookmark[],
		beforeFolders: readonly Folder[],
		afterBookmarks: readonly Bookmark[],
		afterFolders: readonly Folder[],
	) => void;
	persistMetadata?: typeof persistBulkBookmarkMetadata;
	batchSize?: number;
};

export type RunBulkSummarizeResult = {
	bookmarks: Bookmark[];
	updatedCount: number;
};

export async function runBulkSummarize(
	options: RunBulkSummarizeOptions,
): Promise<RunBulkSummarizeResult> {
	const {
		mode,
		bookmarks,
		folders,
		settings,
		isAborted,
		getLatestBookmarks,
		getLatestFolders,
		summarize = summarizeBookmark,
		onProgress,
		onBatchApplied,
		onHistoryCommit,
		persistMetadata = persistBulkBookmarkMetadata,
		batchSize = 3,
	} = options;

	const beforeBookmarks = bookmarks;
	const beforeFolders = folders;
	const targetBookmarks = selectBulkSummarizeTargets(beforeBookmarks, mode);
	const total = targetBookmarks.length;
	onProgress?.({ done: 0, total });

	if (total === 0) {
		return { bookmarks: [...beforeBookmarks], updatedCount: 0 };
	}

	let latestBookmarks: Bookmark[] = [...beforeBookmarks];
	const allUpdates = new Map<string, BulkBookmarkMetadataUpdate>();
	let doneCount = 0;

	try {
		for (let i = 0; i < total; i += batchSize) {
			if (isAborted()) {
				break;
			}

			const batch = targetBookmarks.slice(i, i + batchSize);
			const batchUpdates = new Map<string, BulkBookmarkMetadataUpdate>();

			await Promise.all(
				batch.map(async (bm) => {
					if (isAborted()) return;
					const update = await summarizeSingleBookmarkForBulk(
						bm,
						settings,
						summarize,
					);
					batchUpdates.set(bm.id, update);
					allUpdates.set(bm.id, update);
					doneCount += 1;
					onProgress?.({ done: doneCount, total });
				}),
			);

			if (batchUpdates.size > 0) {
				const baseBookmarks = getLatestBookmarks
					? getLatestBookmarks()
					: latestBookmarks;
				latestBookmarks = applyBulkSummaryUpdates(baseBookmarks, batchUpdates);
				onBatchApplied?.(latestBookmarks, batchUpdates);
			}
		}
	} finally {
		if (allUpdates.size > 0) {
			const finalBaseBookmarks = getLatestBookmarks
				? getLatestBookmarks()
				: latestBookmarks;
			latestBookmarks = applyBulkSummaryUpdates(finalBaseBookmarks, allUpdates);
			await persistMetadata(allUpdates);
			const afterFolders = getLatestFolders
				? getLatestFolders()
				: beforeFolders;
			const label = allUpdates.size === 1 ? "bookmark" : "bookmarks";
			onHistoryCommit?.(
				`Bulk summarized ${allUpdates.size} ${label}`,
				beforeBookmarks,
				beforeFolders,
				latestBookmarks,
				afterFolders,
			);
		}
	}

	return {
		bookmarks: latestBookmarks,
		updatedCount: allUpdates.size,
	};
}

export type BatchBookmarkChromeUpdate = {
	id: string;
	title: string;
	url: string;
};

export type BatchBookmarkChromeMove = {
	id: string;
	parentId: string;
};

export type BatchBookmarkOperation =
	| { type: "update"; id: string; title: string; url: string }
	| { type: "move"; id: string; parentId: string };

export type BatchBookmarkUpdatePlan = {
	updates: BatchBookmarkChromeUpdate[];
	moves: BatchBookmarkChromeMove[];
	operations: BatchBookmarkOperation[];
	meta: Record<string, BookmarkMetaItem>;
};

export function computeBatchBookmarkUpdates(
	prevBookmarks: readonly Bookmark[],
	newBookmarks: readonly Bookmark[],
	currentMeta:
		| Readonly<Record<string, BookmarkMetaItem>>
		| null
		| undefined = null,
): BatchBookmarkUpdatePlan {
	const prevById = new Map<string, Bookmark>();
	for (const bm of prevBookmarks) {
		if (!prevById.has(bm.id)) {
			prevById.set(bm.id, bm);
		}
	}

	const updates: BatchBookmarkChromeUpdate[] = [];
	const moves: BatchBookmarkChromeMove[] = [];
	const operations: BatchBookmarkOperation[] = [];
	const meta: Record<string, BookmarkMetaItem> = { ...(currentMeta ?? {}) };

	for (const newBm of newBookmarks) {
		const oldBm = prevById.get(newBm.id);
		if (!oldBm) continue;

		if (newBm.title !== oldBm.title || newBm.url !== oldBm.url) {
			const update: BatchBookmarkChromeUpdate = {
				id: newBm.id,
				title: newBm.title,
				url: newBm.url,
			};
			updates.push(update);
			operations.push({ type: "update", ...update });
		}

		if (newBm.folderId !== oldBm.folderId) {
			const parentId = safeParentId(newBm.folderId);
			const move: BatchBookmarkChromeMove = { id: newBm.id, parentId };
			moves.push(move);
			operations.push({ type: "move", ...move });
		}

		const existingMeta = meta[newBm.id];
		meta[newBm.id] = {
			tags: newBm.tags ?? [],
			summary: newBm.summary ?? "",
			manuallyAssigned:
				newBm.manuallyAssigned ?? existingMeta?.manuallyAssigned ?? false,
			ignoredDead: newBm.ignoredDead ?? existingMeta?.ignoredDead ?? false,
		};
	}

	return { updates, moves, operations, meta };
}

type AppContextType = {
	bookmarks: Bookmark[];
	folders: Folder[];
	aiFolders: Folder[];
	settings: Settings;
	history: HistoryEntry[];
	setBookmarks: React.Dispatch<React.SetStateAction<Bookmark[]>>;
	setFolders: React.Dispatch<React.SetStateAction<Folder[]>>;
	setAiFolders: React.Dispatch<React.SetStateAction<Folder[]>>;
	setSettings: React.Dispatch<React.SetStateAction<Settings>>;
	updateBookmark: (id: string, updates: Partial<Bookmark>) => void;
	deleteBookmark: (id: string) => void;
	addBookmark: (bookmark: Bookmark) => void;
	batchUpdateBookmarks: (newBookmarks: Bookmark[], description: string) => void;
	bulkDeleteBookmarks: (ids: string[], description: string) => void;
	updateFolder: (id: string, updates: Partial<Folder>) => void;
	addFolder: (folder: Omit<Folder, "id"> & { id?: string }) => Promise<string>;
	batchAddFolders: (
		foldersToCreate: readonly Folder[],
		description?: string,
	) => Promise<Record<string, string>>;
	deleteFolder: (id: string) => void;
	bulkDeleteFolders: (ids: string[], description: string) => void;
	addAiFolder: (folder: Folder) => void;
	updateAiFolder: (id: string, updates: Partial<Folder>) => void;
	deleteAiFolder: (id: string) => void;
	reloadAiFoldersFromReal: () => void;
	revertToState: (id: string) => void;
	clearHistory: () => void;
	injectPresetData: (name: string, bms: Bookmark[], fols: Folder[]) => void;
	clearDatabase: () => void;
	ignoredSites: string[];
	addIgnoredSite: (site: string) => void;
	removeIgnoredSite: (site: string) => void;
	healthScanHistory: HealthScanHistoryEntry[];
	setHealthScanHistory: React.Dispatch<
		React.SetStateAction<HealthScanHistoryEntry[]>
	>;
	clearHealthScanHistory: () => void;
	lastScanResults: LastScanResultsState | null;
	setLastScanResults: React.Dispatch<
		React.SetStateAction<LastScanResultsState | null>
	>;
	triggerAutoOrganize: (
		id: string,
		title: string,
		url: string,
		folderId: string | null,
		force?: boolean,
	) => Promise<void>;
	toasts: Toast[];
	addToast: (message: string, type: ToastType) => void;
	removeToast: (id: string) => void;
	isBulkSummarizing: boolean;
	bulkProgress: { done: number; total: number };
	handleBulkSummarize: (mode: "unsummarized" | "all") => Promise<void>;
	stopBulkSummarize: () => void;
};

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({
	children,
}) => {
	const [bookmarks, setBookmarks] = useState<Bookmark[]>(() => {
		if (isExtension) {
			return [];
		}
		const saved = localStorage.getItem("bm_bookmarks");
		return saved ? JSON.parse(saved) : initialBookmarks;
	});

	const [folders, setFolders] = useState<Folder[]>(() => {
		if (isExtension) {
			return [];
		}
		const saved = localStorage.getItem("bm_folders");
		return saved ? JSON.parse(saved) : initialFolders;
	});

	const [aiFolders, setAiFolders] = useState<Folder[]>([]);

	const [settings, setSettings] = useState<Settings>(() => {
		if (typeof window !== "undefined") {
			const saved = localStorage.getItem("bm_settings");
			if (saved) {
				try {
					const parsed = JSON.parse(saved);
					return decryptSettings({ ...initialSettings, ...parsed });
				} catch (_e) {
					return initialSettings;
				}
			}
		}
		return initialSettings;
	});

	const isReconcilingRef = React.useRef(false);
	/** Guards settings persistence until the stored settings have been loaded. */
	const settingsLoadedRef = React.useRef(false);
	/** Guards history persistence until stored history has been loaded. */
	const historyLoadedRef = React.useRef(false);
	/** Guards last scan results persistence until stored scan results have been loaded. */
	const lastScanLoadedRef = React.useRef(false);
	/** Tracks the initially hydrated lastScanResults reference to skip redundant write-back. */
	const hydratedLastScanRef = React.useRef<LastScanResultsState | null>(null);
	/** Tracks whether live bookmark/folder state has completed its initial load. */
	const hasLoadedLiveStateRef = React.useRef(false);

	const [history, setHistory] = useState<HistoryEntry[]>(() => {
		if (isExtension) {
			return [];
		}
		const saved = localStorage.getItem("bm_history");
		return saved ? JSON.parse(saved) : [];
	});

	const bookmarksRef = React.useRef<Bookmark[]>(bookmarks);
	bookmarksRef.current = bookmarks;
	const foldersRef = React.useRef<Folder[]>(folders);
	foldersRef.current = folders;
	const historyRef = React.useRef<HistoryEntry[]>(history);
	historyRef.current = history;
	const maxHistoryEntriesRef = React.useRef<number>(
		settings.maxHistoryEntries ?? 10,
	);
	maxHistoryEntriesRef.current = settings.maxHistoryEntries ?? 10;

	const historyPersisterRef = React.useRef<DebouncedPersister<HistoryEntry[]>>(
		createDebouncedPersister<HistoryEntry[]>(
			(entries) => setStorageItem("bm_history", entries),
			HISTORY_PERSIST_DEBOUNCE_MS,
		),
	);

	const [ignoredSites, setIgnoredSites] = useState<string[]>([]);
	const [healthScanHistory, setHealthScanHistory] = useState<
		HealthScanHistoryEntry[]
	>([]);
	const [lastScanResults, setLastScanResults] =
		useState<LastScanResultsState | null>(null);
	const [toasts, setToasts] = useState<Toast[]>([]);

	const addToast = useCallback((message: string, type: ToastType) => {
		const id = crypto.randomUUID();
		setToasts((prev) => [...prev, { id, message, type }]);
		setTimeout(() => {
			setToasts((prev) => prev.filter((t) => t.id !== id));
		}, 4000);
	}, []);

	const removeToast = useCallback((id: string) => {
		setToasts((prev) => prev.filter((t) => t.id !== id));
	}, []);

	// Bulk Summarize background states
	const [isBulkSummarizing, setIsBulkSummarizing] = useState(false);
	const [bulkProgress, setBulkProgress] = useState({ done: 0, total: 0 });
	const bulkAbortRef = React.useRef(false);

	const initializeHistoryIfEmpty = useCallback(
		(bms: Bookmark[], fols: Folder[]) => {
			setHistory((prev) => {
				if (prev.length === 0) {
					const entry = createInitialHistoryEntry(bms, fols);
					const next = [entry];
					historyRef.current = next;
					return next;
				}
				return prev;
			});
		},
		[],
	);

	const reconcileHistoryWithLoadedState = useCallback(
		(
			loadedBookmarks: Bookmark[],
			loadedFolders: Folder[],
			isInitialLoad: boolean,
			prevBookmarks: Bookmark[],
			prevFolders: Folder[],
		) => {
			if (!historyLoadedRef.current) {
				return;
			}
			const currentHistory = historyRef.current;
			if (currentHistory.length === 0) {
				initializeHistoryIfEmpty(loadedBookmarks, loadedFolders);
				return;
			}

			const head = currentHistory[0];
			const loadedHash = computeStateHash(loadedBookmarks, loadedFolders);
			if (isDeltaHistoryEntry(head) && head.stateHash === loadedHash) {
				return;
			}

			const maxEntries = maxHistoryEntriesRef.current;
			if (isInitialLoad) {
				// Only record an offline divergence fallback if the head is a v2 delta
				// entry whose hash no longer matches the live Chrome bookmark tree.
				if (
					isDeltaHistoryEntry(head) &&
					head.stateHash &&
					head.stateHash !== loadedHash
				) {
					setHistory((prev) => {
						const fallbackEntry = createDivergenceFallbackEntry(
							"External Chrome bookmark sync",
							loadedBookmarks,
							loadedFolders,
						);
						const next = [fallbackEntry, ...prev].slice(0, maxEntries);
						historyRef.current = next;
						return next;
					});
				}
				return;
			}

			// External change while the UI is open: we have both prior and new states
			// in memory, so record a compact reverse delta to keep the chain lossless.
			if (computeStateHash(prevBookmarks, prevFolders) !== loadedHash) {
				setHistory((prev) => {
					const entry = createDeltaHistoryEntry(
						"External Chrome bookmark sync",
						prevBookmarks,
						prevFolders,
						loadedBookmarks,
						loadedFolders,
					);
					const next = [entry, ...prev].slice(0, maxEntries);
					historyRef.current = next;
					return next;
				});
			}
		},
		[initializeHistoryIfEmpty],
	);

	// Async data loader for extension / metadata merge
	const loadData = useCallback(async (): Promise<{
		bookmarks: Bookmark[];
		folders: Folder[];
	}> => {
		if (isExtension) {
			try {
				// 1. Instantly read local storage metadata cache (~1-2ms)
				const localBookmarksMeta =
					(await getStorageItem<
						Record<
							string,
							BookmarkMetaItem & { aiProcessingStartedAt?: number }
						>
					>("bm_metadata_bookmarks")) || {};
				const localFoldersMeta =
					(await getStorageItem<Record<string, FolderMetaItem>>(
						"bm_metadata_folders",
					)) || {};

				// 2. Fetch and display Chrome bookmarks tree immediately (<50ms initial render!)
				const loaded = await new Promise<{
					bookmarks: Bookmark[];
					folders: Folder[];
				}>((resolve) => {
					chrome.bookmarks.getTree((tree) => {
						const foldersList: Folder[] = [];
						const bookmarksList: Bookmark[] = [];

						const traverse = (node: chrome.bookmarks.BookmarkTreeNode) => {
							// Filter out internal sync metadata folder so it never appears in the user UI
							if (!node.url && node.title === METADATA_FOLDER_NAME) {
								return;
							}

							const isRoot = node.id === "0" || !node.parentId;
							if (!isRoot) {
								const isFolder = !node.url;
								const parentIdMapped =
									node.parentId === "0" || !node.parentId
										? null
										: node.parentId;

								if (isFolder) {
									const meta = localFoldersMeta[node.id] || {};
									foldersList.push({
										id: node.id,
										parentId: parentIdMapped,
										name: node.title,
										promptContext: meta.promptContext || "",
									});
								} else {
									const meta = localBookmarksMeta[node.id] || {};
									bookmarksList.push({
										id: node.id,
										title: node.title,
										url: node.url || "",
										folderId: parentIdMapped,
										tags: meta.tags || [],
										summary: meta.summary || "",
										dateAdded: node.dateAdded || Date.now(),
										manuallyAssigned: meta.manuallyAssigned || false,
										ignoredDead: meta.ignoredDead || false,
										aiFailed: meta.aiFailed || false,
										aiError: meta.aiError || "",
										aiProcessingStartedAt: meta.aiProcessingStartedAt,
									});
								}
							}

							if (node.children) {
								for (const child of node.children) {
									traverse(child);
								}
							}
						};

						if (tree && tree.length > 0) {
							traverse(tree[0]);
						}

						const wasInitialLoad = !hasLoadedLiveStateRef.current;
						const prevBookmarks = bookmarksRef.current;
						const prevFolders = foldersRef.current;

						bookmarksRef.current = bookmarksList;
						foldersRef.current = foldersList;
						hasLoadedLiveStateRef.current = true;
						setBookmarks(bookmarksList);
						setFolders(foldersList);

						if (!isReconcilingRef.current) {
							reconcileHistoryWithLoadedState(
								bookmarksList,
								foldersList,
								wasInitialLoad,
								prevBookmarks,
								prevFolders,
							);
						}

						getStorageItem<Folder[]>("bm_blueprint_folders").then(
							(savedAiFolders) => {
								if (savedAiFolders) {
									setAiFolders(savedAiFolders);
								} else {
									const initialAiFolders = foldersList.map((f) => ({ ...f }));
									setAiFolders(initialAiFolders);
									setStorageItem("bm_blueprint_folders", initialAiFolders);
								}
							},
						);

						resolve({ bookmarks: bookmarksList, folders: foldersList });
					});
				});

				// 3. Background asynchronous sync from shadow folder (non-blocking: never freezes or delays popup opening)
				(async () => {
					let syncedPayload = await loadFromShadowFolder();
					if (!syncedPayload) {
						syncedPayload = await migrateLegacyMetadataIfNeeded(getStorageItem);
					}

					if (syncedPayload) {
						const hasBookmarkSync =
							Object.keys(syncedPayload.bookmarks).length > 0;
						const hasFolderSync = Object.keys(syncedPayload.folders).length > 0;

						if (hasBookmarkSync || hasFolderSync) {
							const mergedBookmarks = {
								...localBookmarksMeta,
								...syncedPayload.bookmarks,
							};
							const mergedFolders = {
								...localFoldersMeta,
								...syncedPayload.folders,
							};

							// Cache directly to local storage to warm up next startup without re-triggering shadow save loop
							if (chrome.storage?.local) {
								await new Promise<void>((res) => {
									chrome.storage.local.set(
										{
											bm_metadata_bookmarks: mergedBookmarks,
											bm_metadata_folders: mergedFolders,
										},
										() => res(),
									);
								});
							}

							// Seamlessly update in-memory state with any synced enrichment
							setBookmarks((prev) =>
								prev.map((bm) => {
									const meta = syncedPayload?.bookmarks[bm.id];
									if (!meta) return bm;
									return {
										...bm,
										tags: meta.tags ?? bm.tags,
										summary: meta.summary ?? bm.summary,
										manuallyAssigned:
											meta.manuallyAssigned ?? bm.manuallyAssigned,
										ignoredDead: meta.ignoredDead ?? bm.ignoredDead,
										aiFailed: meta.aiFailed ?? bm.aiFailed,
										aiError: meta.aiError ?? bm.aiError,
									};
								}),
							);

							setFolders((prev) =>
								prev.map((f) => {
									const meta = syncedPayload?.folders[f.id];
									if (!meta) return f;
									return {
										...f,
										promptContext: meta.promptContext ?? f.promptContext,
									};
								}),
							);
						}
					}
				})().catch((err) => {
					console.warn("[SyncStorage] Background shadow sync error:", err);
				});
				return loaded;
			} catch (err) {
				console.error("Error loading bookmarks from Chrome API", err);
				return {
					bookmarks: bookmarksRef.current,
					folders: foldersRef.current,
				};
			}
		} else {
			// Sandbox fallback loading
			const savedBookmarks = localStorage.getItem("bm_bookmarks");
			const savedFolders = localStorage.getItem("bm_folders");

			let bookmarksList: Bookmark[] = savedBookmarks
				? JSON.parse(savedBookmarks)
				: [];
			let foldersList: Folder[] = savedFolders ? JSON.parse(savedFolders) : [];

			const bookmarksMeta =
				(await getStorageItem<
					Record<string, BookmarkMetaItem & { aiProcessingStartedAt?: number }>
				>("bm_metadata_bookmarks")) || {};
			const foldersMeta =
				(await getStorageItem<Record<string, FolderMetaItem>>(
					"bm_metadata_folders",
				)) || {};

			bookmarksList = bookmarksList.map((bm) => {
				const meta = bookmarksMeta[bm.id] || {};
				return {
					...bm,
					tags: meta.tags || bm.tags || [],
					summary: meta.summary || bm.summary || "",
					manuallyAssigned:
						meta.manuallyAssigned || bm.manuallyAssigned || false,
					ignoredDead: meta.ignoredDead || bm.ignoredDead || false,
					aiFailed: meta.aiFailed || bm.aiFailed || false,
					aiError: meta.aiError || bm.aiError || "",
					aiProcessingStartedAt: meta.aiProcessingStartedAt,
				};
			});

			foldersList = foldersList.map((fol) => {
				const meta = foldersMeta[fol.id] || {};
				return {
					...fol,
					promptContext: meta.promptContext || fol.promptContext || "",
				};
			});

			const wasInitialLoad = !hasLoadedLiveStateRef.current;
			const prevBookmarks = bookmarksRef.current;
			const prevFolders = foldersRef.current;

			bookmarksRef.current = bookmarksList;
			foldersRef.current = foldersList;
			hasLoadedLiveStateRef.current = true;
			setBookmarks(bookmarksList);
			setFolders(foldersList);
			reconcileHistoryWithLoadedState(
				bookmarksList,
				foldersList,
				wasInitialLoad,
				prevBookmarks,
				prevFolders,
			);

			const savedAiFolders = await getStorageItem<Folder[]>(
				"bm_blueprint_folders",
			);
			if (savedAiFolders) {
				setAiFolders(savedAiFolders);
			} else {
				const initialAiFolders = foldersList.map((f) => ({ ...f }));
				setAiFolders(initialAiFolders);
				await setStorageItem("bm_blueprint_folders", initialAiFolders);
			}

			return { bookmarks: bookmarksList, folders: foldersList };
		}
	}, [reconcileHistoryWithLoadedState]);

	// Save updates in sandbox mode to localStorage
	useEffect(() => {
		if (!isExtension) {
			localStorage.setItem("bm_bookmarks", JSON.stringify(bookmarks));
		}
	}, [bookmarks]);

	useEffect(() => {
		if (!isExtension) {
			localStorage.setItem("bm_folders", JSON.stringify(folders));
		}
	}, [folders]);

	// Load settings and history asynchronously on mount for both extension and web
	useEffect(() => {
		getStorageItem<Settings>("bm_settings").then((savedSettings) => {
			if (savedSettings) {
				setSettings(decryptSettings(savedSettings));
			}
			// Only start persisting once the stored values are in state, otherwise
			// the first render would write defaults over them (and the background
			// worker would read a blank monitoredFolderId).
			settingsLoadedRef.current = true;
		});
		getStorageItem<HistoryEntry[]>("bm_history")
			.then((savedHistory) => {
				historyLoadedRef.current = true;
				if (savedHistory && savedHistory.length > 0) {
					historyRef.current = savedHistory;
					setHistory(savedHistory);
					if (hasLoadedLiveStateRef.current) {
						reconcileHistoryWithLoadedState(
							bookmarksRef.current,
							foldersRef.current,
							true,
							bookmarksRef.current,
							foldersRef.current,
						);
					}
				} else if (hasLoadedLiveStateRef.current) {
					initializeHistoryIfEmpty(bookmarksRef.current, foldersRef.current);
				}
			})
			.catch((err) => {
				console.error("[Store] Failed to load bm_history:", err);
				historyLoadedRef.current = true;
			});
		getStorageItem<string[]>("bm_ignored_sites").then((saved) => {
			if (saved) {
				setIgnoredSites(saved);
			}
		});
		getStorageItem<HealthScanHistoryEntry[]>("bm_health_scan_history").then(
			(saved) => {
				if (saved) {
					setHealthScanHistory(saved);
				}
			},
		);
		getStorageItem<LastScanResultsState>("bm_last_scan_results")
			.then((saved) => {
				if (saved) {
					hydratedLastScanRef.current = saved;
					setLastScanResults(saved);
				}
				lastScanLoadedRef.current = true;
			})
			.catch((err) => {
				console.error("[Store] Failed to load bm_last_scan_results:", err);
				lastScanLoadedRef.current = true;
			});
	}, [initializeHistoryIfEmpty, reconcileHistoryWithLoadedState]);

	useEffect(() => {
		if (settingsLoadedRef.current) {
			const encrypted = encryptSettings(settings);
			setStorageItem("bm_settings", encrypted);
		}

		if (settings.darkMode) {
			document.documentElement.classList.add("dark");
		} else {
			document.documentElement.classList.remove("dark");
		}
	}, [settings]);

	useEffect(() => {
		historyRef.current = history;
		if (!historyLoadedRef.current) {
			return;
		}
		historyPersisterRef.current.schedule(history);
	}, [history]);

	useEffect(() => {
		const handleVisibilityChange = () => {
			if (document.visibilityState === "hidden") {
				historyPersisterRef.current.flush();
			}
		};
		const handleBeforeUnload = () => {
			historyPersisterRef.current.flush();
		};

		document.addEventListener("visibilitychange", handleVisibilityChange);
		globalThis.addEventListener("beforeunload", handleBeforeUnload);

		return () => {
			document.removeEventListener("visibilitychange", handleVisibilityChange);
			globalThis.removeEventListener("beforeunload", handleBeforeUnload);
			historyPersisterRef.current.flush();
		};
	}, []);

	useEffect(() => {
		setStorageItem("bm_ignored_sites", ignoredSites);
	}, [ignoredSites]);

	useEffect(() => {
		setStorageItem("bm_health_scan_history", healthScanHistory);
	}, [healthScanHistory]);

	useEffect(() => {
		if (!lastScanLoadedRef.current) {
			return;
		}
		if (
			hydratedLastScanRef.current !== null &&
			lastScanResults === hydratedLastScanRef.current
		) {
			hydratedLastScanRef.current = null;
			return;
		}
		setStorageItem("bm_last_scan_results", lastScanResults);
	}, [lastScanResults]);

	const pushHistory = useCallback(
		(
			description: string,
			beforeBookmarks: readonly Bookmark[],
			beforeFolders: readonly Folder[],
			afterBookmarks: readonly Bookmark[],
			afterFolders: readonly Folder[],
		) => {
			const maxEntries = settings.maxHistoryEntries ?? 10;
			setHistory((prev) => {
				const entry = createDeltaHistoryEntry(
					description,
					beforeBookmarks,
					beforeFolders,
					afterBookmarks,
					afterFolders,
				);
				const next = [entry, ...prev].slice(0, maxEntries);
				historyRef.current = next;
				return next;
			});
		},
		[settings.maxHistoryEntries],
	);

	const addBookmark = (bookmark: Bookmark) => {
		if (isExtension) {
			const prevBookmarks = bookmarksRef.current;
			const prevFolders = foldersRef.current;
			isReconcilingRef.current = true;
			const parentId = bookmark.folderId || undefined;
			chrome.bookmarks.create(
				{
					parentId,
					title: bookmark.title,
					url: bookmark.url,
				},
				(created) => {
					if (!created) {
						isReconcilingRef.current = false;
						console.error(
							"Failed to create bookmark:",
							chrome.runtime.lastError,
						);
						return;
					}
					getStorageItem<Record<string, BookmarkMetaItem>>(
						"bm_metadata_bookmarks",
					).then((currentMeta) => {
						const meta = currentMeta || {};
						meta[created.id] = {
							tags: bookmark.tags || [],
							summary: bookmark.summary || "",
							manuallyAssigned: bookmark.manuallyAssigned || false,
							ignoredDead: bookmark.ignoredDead || false,
						};
						setStorageItem("bm_metadata_bookmarks", meta).then(async () => {
							const loaded = await loadData();
							pushHistory(
								`Added bookmark: ${bookmark.title}`,
								prevBookmarks,
								prevFolders,
								loaded.bookmarks,
								loaded.folders,
							);
							isReconcilingRef.current = false;
							// Do NOT auto-organize here: chrome.bookmarks.create above
							// already fired chrome.bookmarks.onCreated, and the background
							// worker owns that path. Running it here too would put two
							// pipelines on the same bookmark, doubling API calls and
							// racing on the metadata write and the folder move.
						});
					});
				},
			);
		} else {
			const newBookmark: Bookmark = {
				...bookmark,
				id: bookmark.id || crypto.randomUUID(),
			};
			const prevBookmarks = bookmarksRef.current;
			const prevFolders = foldersRef.current;
			const nextBookmarks = [newBookmark, ...prevBookmarks];
			bookmarksRef.current = nextBookmarks;
			pushHistory(
				`Added bookmark: ${newBookmark.title}`,
				prevBookmarks,
				prevFolders,
				nextBookmarks,
				prevFolders,
			);
			setBookmarks(nextBookmarks);

			getStorageItem<Record<string, BookmarkMetaItem>>(
				"bm_metadata_bookmarks",
			).then((currentMeta) => {
				const meta = currentMeta || {};
				meta[newBookmark.id] = {
					tags: newBookmark.tags || [],
					summary: newBookmark.summary || "",
					manuallyAssigned: newBookmark.manuallyAssigned || false,
					ignoredDead: newBookmark.ignoredDead || false,
				};
				setStorageItem("bm_metadata_bookmarks", meta).then(() => {
					triggerAutoOrganize(
						newBookmark.id,
						newBookmark.title,
						newBookmark.url,
						newBookmark.folderId,
					);
				});
			});
		}
	};

	const updateBookmark = useCallback(
		(id: string, updates: Partial<Bookmark>) => {
			const prevBookmarks = bookmarksRef.current;
			const prevFolders = foldersRef.current;
			const bm = prevBookmarks.find((b) => b.id === id);
			if (!bm) return;

			if (isExtension) {
				isReconcilingRef.current = true;
				const promises: Promise<unknown>[] = [];

				const title = updates.title !== undefined ? updates.title : undefined;
				const url = updates.url !== undefined ? updates.url : undefined;

				if (title !== undefined || url !== undefined) {
					promises.push(
						new Promise<void>((resolve) => {
							safeBmUpdate(id, { title, url }, resolve);
						}),
					);
				}

				if (
					updates.folderId !== undefined &&
					updates.folderId !== bm.folderId
				) {
					const parentId = safeParentId(updates.folderId);
					promises.push(
						new Promise<void>((resolve) => {
							safeBmMove(id, { parentId }, resolve);
						}),
					);
				}

				if (
					updates.tags !== undefined ||
					updates.summary !== undefined ||
					updates.manuallyAssigned !== undefined ||
					updates.ignoredDead !== undefined
				) {
					const metadataPromise = getStorageItem<
						Record<string, BookmarkMetaItem>
					>("bm_metadata_bookmarks").then((currentMeta) => {
						const meta = currentMeta || {};
						meta[id] = {
							tags:
								updates.tags !== undefined
									? updates.tags
									: meta[id]?.tags || [],
							summary:
								updates.summary !== undefined
									? updates.summary
									: meta[id]?.summary || "",
							manuallyAssigned:
								updates.manuallyAssigned !== undefined
									? updates.manuallyAssigned
									: meta[id]?.manuallyAssigned || false,
							ignoredDead:
								updates.ignoredDead !== undefined
									? updates.ignoredDead
									: meta[id]?.ignoredDead || false,
						};
						return setStorageItem("bm_metadata_bookmarks", meta);
					});
					promises.push(metadataPromise);
				}

				Promise.all(promises)
					.then(async () => {
						const loaded = await loadData();
						pushHistory(
							`Updated bookmark: ${bm.title}`,
							prevBookmarks,
							prevFolders,
							loaded.bookmarks,
							loaded.folders,
						);
						isReconcilingRef.current = false;
					})
					.catch((err) => {
						isReconcilingRef.current = false;
						console.error("Error updating bookmark:", err);
					});
			} else {
				const nextBookmarks = prevBookmarks.map((b) =>
					b.id === id ? { ...b, ...updates } : b,
				);
				bookmarksRef.current = nextBookmarks;
				pushHistory(
					`Updated bookmark: ${bm.title}`,
					prevBookmarks,
					prevFolders,
					nextBookmarks,
					prevFolders,
				);
				setBookmarks(nextBookmarks);

				getStorageItem<Record<string, BookmarkMetaItem>>(
					"bm_metadata_bookmarks",
				).then((currentMeta) => {
					const meta = currentMeta || {};
					meta[id] = {
						tags:
							updates.tags !== undefined ? updates.tags : meta[id]?.tags || [],
						summary:
							updates.summary !== undefined
								? updates.summary
								: meta[id]?.summary || "",
						manuallyAssigned:
							updates.manuallyAssigned !== undefined
								? updates.manuallyAssigned
								: meta[id]?.manuallyAssigned || false,
						ignoredDead:
							updates.ignoredDead !== undefined
								? updates.ignoredDead
								: meta[id]?.ignoredDead || false,
					};
					setStorageItem("bm_metadata_bookmarks", meta);
				});
			}
		},
		[loadData, pushHistory],
	);

	const handleBulkSummarize = useCallback(
		async (mode: "unsummarized" | "all") => {
			setIsBulkSummarizing(true);
			bulkAbortRef.current = false;

			const beforeBookmarks = bookmarksRef.current;
			const beforeFolders = foldersRef.current;

			try {
				await runBulkSummarize({
					mode,
					bookmarks: beforeBookmarks,
					folders: beforeFolders,
					settings,
					isAborted: () => bulkAbortRef.current,
					getLatestBookmarks: () => bookmarksRef.current,
					getLatestFolders: () => foldersRef.current,
					onProgress: (progress) => {
						setBulkProgress(progress);
					},
					onBatchApplied: (nextBookmarks) => {
						bookmarksRef.current = nextBookmarks;
						setBookmarks(nextBookmarks);
					},
					onHistoryCommit: (
						description,
						prevBms,
						prevFols,
						nextBms,
						nextFols,
					) => {
						pushHistory(description, prevBms, prevFols, nextBms, nextFols);
					},
				});
			} finally {
				setIsBulkSummarizing(false);
			}
		},
		[settings, pushHistory],
	);

	const stopBulkSummarize = useCallback(() => {
		bulkAbortRef.current = true;
		setIsBulkSummarizing(false);
	}, []);

	const deleteBookmark = (id: string) => {
		const prevBookmarks = bookmarksRef.current;
		const prevFolders = foldersRef.current;
		const bm = prevBookmarks.find((b) => b.id === id);
		const description = `Deleted bookmark: ${bm ? bm.title : id}`;

		if (isExtension) {
			isReconcilingRef.current = true;
			safeBmRemove(id, () => {
				getStorageItem<Record<string, BookmarkMetaItem>>(
					"bm_metadata_bookmarks",
				).then((currentMeta) => {
					let deletePromise = Promise.resolve();
					if (currentMeta?.[id]) {
						delete currentMeta[id];
						deletePromise = setStorageItem(
							"bm_metadata_bookmarks",
							currentMeta,
						);
					}
					deletePromise
						.then(async () => {
							const loaded = await loadData();
							pushHistory(
								description,
								prevBookmarks,
								prevFolders,
								loaded.bookmarks,
								loaded.folders,
							);
							isReconcilingRef.current = false;
						})
						.catch((err) => {
							isReconcilingRef.current = false;
							console.error("Error in deleteBookmark:", err);
						});
				});
			});
		} else {
			const nextBookmarks = prevBookmarks.filter((b) => b.id !== id);
			bookmarksRef.current = nextBookmarks;
			pushHistory(
				description,
				prevBookmarks,
				prevFolders,
				nextBookmarks,
				prevFolders,
			);
			setBookmarks(nextBookmarks);

			getStorageItem<Record<string, BookmarkMetaItem>>(
				"bm_metadata_bookmarks",
			).then((currentMeta) => {
				if (currentMeta?.[id]) {
					delete currentMeta[id];
					setStorageItem("bm_metadata_bookmarks", currentMeta);
				}
			});
		}
	};

	const batchUpdateBookmarks = (
		newBookmarks: Bookmark[],
		description: string,
	) => {
		const prevBookmarks = bookmarksRef.current;
		const prevFolders = foldersRef.current;

		if (isExtension) {
			isReconcilingRef.current = true;
			const promises: Promise<unknown>[] = [];

			getStorageItem<Record<string, BookmarkMetaItem>>(
				"bm_metadata_bookmarks",
			).then((currentMeta) => {
				const { operations, meta } = computeBatchBookmarkUpdates(
					prevBookmarks,
					newBookmarks,
					currentMeta,
				);

				for (const op of operations) {
					if (op.type === "update") {
						promises.push(
							new Promise<void>((resolve) => {
								safeBmUpdate(op.id, { title: op.title, url: op.url }, resolve);
							}),
						);
					} else {
						promises.push(
							new Promise<void>((resolve) => {
								safeBmMove(op.id, { parentId: op.parentId }, resolve);
							}),
						);
					}
				}

				const storagePromise = setStorageItem("bm_metadata_bookmarks", meta);
				promises.push(storagePromise);

				Promise.all(promises)
					.then(async () => {
						const loaded = await loadData();
						pushHistory(
							description,
							prevBookmarks,
							prevFolders,
							loaded.bookmarks,
							loaded.folders,
						);
						isReconcilingRef.current = false;
					})
					.catch((err) => {
						isReconcilingRef.current = false;
						console.error("Error in batchUpdateBookmarks:", err);
					});
			});
		} else {
			bookmarksRef.current = newBookmarks;
			pushHistory(
				description,
				prevBookmarks,
				prevFolders,
				newBookmarks,
				prevFolders,
			);
			setBookmarks(newBookmarks);

			getStorageItem<Record<string, BookmarkMetaItem>>(
				"bm_metadata_bookmarks",
			).then((currentMeta) => {
				const meta = currentMeta || {};
				newBookmarks.forEach((bm) => {
					meta[bm.id] = {
						tags: bm.tags || [],
						summary: bm.summary || "",
						manuallyAssigned:
							bm.manuallyAssigned !== undefined
								? bm.manuallyAssigned
								: meta[bm.id]?.manuallyAssigned || false,
						ignoredDead:
							bm.ignoredDead !== undefined
								? bm.ignoredDead
								: meta[bm.id]?.ignoredDead || false,
					};
				});
				setStorageItem("bm_metadata_bookmarks", meta);
			});
		}
	};

	const bulkDeleteBookmarks = (ids: string[], description: string) => {
		const prevBookmarks = bookmarksRef.current;
		const prevFolders = foldersRef.current;

		if (isExtension) {
			isReconcilingRef.current = true;
			const removePromises = ids.map((id) => {
				return new Promise<void>((resolve) => {
					safeBmRemove(id, resolve);
				});
			});

			Promise.all(removePromises).then(() => {
				getStorageItem<Record<string, BookmarkMetaItem>>(
					"bm_metadata_bookmarks",
				).then((currentMeta) => {
					if (currentMeta) {
						for (const id of ids) {
							delete currentMeta[id];
						}
					}
					const deletePromise = currentMeta
						? setStorageItem("bm_metadata_bookmarks", currentMeta)
						: Promise.resolve();

					deletePromise
						.then(async () => {
							const loaded = await loadData();
							pushHistory(
								description,
								prevBookmarks,
								prevFolders,
								loaded.bookmarks,
								loaded.folders,
							);
							isReconcilingRef.current = false;
						})
						.catch((err) => {
							isReconcilingRef.current = false;
							console.error("Error in bulkDeleteBookmarks:", err);
						});
				});
			});
		} else {
			const idSet = new Set(ids);
			const nextBookmarks = prevBookmarks.filter((b) => !idSet.has(b.id));
			bookmarksRef.current = nextBookmarks;
			pushHistory(
				description,
				prevBookmarks,
				prevFolders,
				nextBookmarks,
				prevFolders,
			);
			setBookmarks(nextBookmarks);

			getStorageItem<Record<string, BookmarkMetaItem>>(
				"bm_metadata_bookmarks",
			).then((currentMeta) => {
				if (currentMeta) {
					ids.forEach((id) => {
						delete currentMeta[id];
					});
					setStorageItem("bm_metadata_bookmarks", currentMeta);
				}
			});
		}
	};

	const addFolder = useCallback(
		(folder: Omit<Folder, "id"> & { id?: string }): Promise<string> => {
			return new Promise((resolve) => {
				const folderId = folder.id || crypto.randomUUID();
				const prevBookmarks = bookmarksRef.current;
				const prevFolders = foldersRef.current;
				if (isExtension) {
					isReconcilingRef.current = true;
					chrome.bookmarks.create(
						{
							parentId: safeParentId(folder.parentId),
							title: folder.name,
						},
						(created) => {
							if (!created) {
								isReconcilingRef.current = false;
								console.error(
									"Failed to create folder:",
									chrome.runtime.lastError,
								);
								resolve("");
								return;
							}
							getStorageItem<Record<string, FolderMetaItem>>(
								"bm_metadata_folders",
							).then((currentMeta) => {
								const meta = currentMeta || {};
								meta[created.id] = {
									promptContext: folder.promptContext || "",
								};
								setStorageItem("bm_metadata_folders", meta).then(async () => {
									const loaded = await loadData();
									pushHistory(
										`Added folder: ${folder.name}`,
										prevBookmarks,
										prevFolders,
										loaded.bookmarks,
										loaded.folders,
									);
									isReconcilingRef.current = false;
									resolve(created.id);
								});
							});
						},
					);
				} else {
					const newFolder: Folder = {
						parentId: folder.parentId,
						name: folder.name,
						promptContext: folder.promptContext || "",
						id: folderId,
					};
					const nextFolders = [...prevFolders, newFolder];
					foldersRef.current = nextFolders;
					pushHistory(
						`Added folder: ${newFolder.name}`,
						prevBookmarks,
						prevFolders,
						prevBookmarks,
						nextFolders,
					);
					setFolders(nextFolders);

					getStorageItem<Record<string, FolderMetaItem>>(
						"bm_metadata_folders",
					).then((currentMeta) => {
						const meta = currentMeta || {};
						meta[newFolder.id] = {
							promptContext: newFolder.promptContext || "",
						};
						setStorageItem("bm_metadata_folders", meta).then(() => {
							resolve(newFolder.id);
						});
					});
				}
			});
		},
		[loadData, pushHistory],
	);

	const batchAddFolders = useCallback(
		(
			foldersToCreate: readonly Folder[],
			description?: string,
		): Promise<Record<string, string>> => {
			return runBatchAddFolders({
				foldersToCreate,
				description,
				getBookmarks: () => bookmarksRef.current,
				getFolders: () => foldersRef.current,
				setReconciling: (value) => {
					isReconcilingRef.current = value;
				},
				loadData,
				setFoldersState: (nextFolders) => {
					foldersRef.current = nextFolders;
					setFolders(nextFolders);
				},
				pushHistory,
			});
		},
		[loadData, pushHistory],
	);

	const updateFolder = (id: string, updates: Partial<Folder>) => {
		const prevBookmarks = bookmarksRef.current;
		const prevFolders = foldersRef.current;
		const fol = prevFolders.find((f) => f.id === id);
		if (!fol) return;
		const description = `Updated folder: ${fol.name}`;

		if (isExtension) {
			isReconcilingRef.current = true;
			const promises: Promise<unknown>[] = [];

			if (updates.name !== undefined) {
				promises.push(
					new Promise<void>((resolve) => {
						safeBmUpdate(id, { title: updates.name }, resolve);
					}),
				);
			}
			if (updates.parentId !== undefined && updates.parentId !== fol.parentId) {
				const parentId = safeParentId(updates.parentId);
				promises.push(
					new Promise<void>((resolve) => {
						safeBmMove(id, { parentId }, resolve);
					}),
				);
			}

			if (updates.promptContext !== undefined) {
				const metadataPromise = getStorageItem<Record<string, FolderMetaItem>>(
					"bm_metadata_folders",
				).then((currentMeta) => {
					const meta = currentMeta || {};
					meta[id] = {
						promptContext: updates.promptContext || "",
					};
					return setStorageItem("bm_metadata_folders", meta);
				});
				promises.push(metadataPromise);
			}

			Promise.all(promises)
				.then(async () => {
					const loaded = await loadData();
					pushHistory(
						description,
						prevBookmarks,
						prevFolders,
						loaded.bookmarks,
						loaded.folders,
					);
					isReconcilingRef.current = false;
				})
				.catch((err) => {
					isReconcilingRef.current = false;
					console.error("Error updating folder:", err);
				});
		} else {
			const nextFolders = prevFolders.map((f) =>
				f.id === id ? { ...f, ...updates } : f,
			);
			foldersRef.current = nextFolders;
			pushHistory(
				description,
				prevBookmarks,
				prevFolders,
				prevBookmarks,
				nextFolders,
			);
			setFolders(nextFolders);

			getStorageItem<Record<string, FolderMetaItem>>(
				"bm_metadata_folders",
			).then((currentMeta) => {
				const meta = currentMeta || {};
				meta[id] = {
					promptContext:
						updates.promptContext !== undefined
							? updates.promptContext
							: meta[id]?.promptContext || "",
				};
				setStorageItem("bm_metadata_folders", meta);
			});
		}
	};

	const deleteFolder = (id: string) => {
		const prevBookmarks = bookmarksRef.current;
		const prevFolders = foldersRef.current;
		const fol = prevFolders.find((f) => f.id === id);
		if (!fol) return;
		const description = `Deleted folder: ${fol.name}`;

		if (isExtension) {
			isReconcilingRef.current = true;
			chrome.bookmarks.getSubTree(id, (results) => {
				if (results && results.length > 0) {
					const folderNode = results[0];
					const parentId = safeParentId(folderNode.parentId);

					const movePromises = (folderNode.children || []).map((child) => {
						return new Promise<void>((resolve) => {
							safeBmMove(child.id, { parentId }, resolve);
						});
					});

					Promise.all(movePromises).then(() => {
						safeBmRemove(id, () => {
							getStorageItem<Record<string, FolderMetaItem>>(
								"bm_metadata_folders",
							).then((currentMeta) => {
								let deletePromise = Promise.resolve();
								if (currentMeta?.[id]) {
									delete currentMeta[id];
									deletePromise = setStorageItem(
										"bm_metadata_folders",
										currentMeta,
									);
								}
								deletePromise
									.then(async () => {
										const loaded = await loadData();
										pushHistory(
											description,
											prevBookmarks,
											prevFolders,
											loaded.bookmarks,
											loaded.folders,
										);
										isReconcilingRef.current = false;
									})
									.catch((err) => {
										isReconcilingRef.current = false;
										console.error("Error in deleteFolder:", err);
									});
							});
						});
					});
				} else {
					isReconcilingRef.current = false;
				}
			});
		} else {
			// Promote child folders when parent is deleted in sandbox mode
			const nextFolders = prevFolders
				.filter((f) => f.id !== id)
				.map((f) => (f.parentId === id ? { ...f, parentId: fol.parentId } : f));
			const nextBookmarks = prevBookmarks.map((b) =>
				b.folderId === id ? { ...b, folderId: null } : b,
			);
			foldersRef.current = nextFolders;
			bookmarksRef.current = nextBookmarks;
			pushHistory(
				description,
				prevBookmarks,
				prevFolders,
				nextBookmarks,
				nextFolders,
			);
			setFolders(nextFolders);
			setBookmarks(nextBookmarks);

			getStorageItem<Record<string, FolderMetaItem>>(
				"bm_metadata_folders",
			).then((currentMeta) => {
				if (currentMeta?.[id]) {
					delete currentMeta[id];
					setStorageItem("bm_metadata_folders", currentMeta);
				}
			});
		}
	};

	const bulkDeleteFolders = (ids: string[], description: string) => {
		const prevBookmarks = bookmarksRef.current;
		const prevFolders = foldersRef.current;
		const emptyFolderIds = new Set(ids);
		if (isExtension) {
			isReconcilingRef.current = true;
			// Filter target folders to locate root-most folders to delete in one go
			const rootMostIds = ids.filter((id) => {
				const fol = prevFolders.find((f) => f.id === id);
				return !fol?.parentId || !emptyFolderIds.has(fol.parentId);
			});

			const removePromises = rootMostIds.map((id) => {
				return new Promise<void>((resolve) => {
					safeBmRemoveTree(id, resolve);
				});
			});

			Promise.all(removePromises).then(() => {
				getStorageItem<Record<string, FolderMetaItem>>(
					"bm_metadata_folders",
				).then((currentMeta) => {
					if (currentMeta) {
						for (const id of ids) {
							delete currentMeta[id];
						}
					}
					const deletePromise = currentMeta
						? setStorageItem("bm_metadata_folders", currentMeta)
						: Promise.resolve();

					deletePromise
						.then(async () => {
							const loaded = await loadData();
							pushHistory(
								description,
								prevBookmarks,
								prevFolders,
								loaded.bookmarks,
								loaded.folders,
							);
							isReconcilingRef.current = false;
						})
						.catch((err) => {
							isReconcilingRef.current = false;
							console.error("Error in bulkDeleteFolders:", err);
						});
				});
			});
		} else {
			const nextFolders = prevFolders.filter((f) => !emptyFolderIds.has(f.id));
			const nextBookmarks = prevBookmarks.map((b) =>
				b.folderId && emptyFolderIds.has(b.folderId)
					? { ...b, folderId: null }
					: b,
			);
			foldersRef.current = nextFolders;
			bookmarksRef.current = nextBookmarks;
			pushHistory(
				description,
				prevBookmarks,
				prevFolders,
				nextBookmarks,
				nextFolders,
			);
			setFolders(nextFolders);
			setBookmarks(nextBookmarks);

			getStorageItem<Record<string, FolderMetaItem>>(
				"bm_metadata_folders",
			).then((currentMeta) => {
				if (currentMeta) {
					ids.forEach((id) => {
						delete currentMeta[id];
					});
					setStorageItem("bm_metadata_folders", currentMeta);
				}
			});
		}
	};

	const revertChromeBookmarks = async (
		targetBookmarks: Bookmark[],
		targetFolders: Folder[],
	) => {
		if (!isExtension) return;
		await revertChromeBookmarksTree(targetBookmarks, targetFolders);
	};

	const revertToState = async (id: string) => {
		const currentHistory = historyRef.current;
		const entry = currentHistory.find((h) => h.id === id);
		if (!entry) return;

		const prevBookmarks = bookmarksRef.current;
		const prevFolders = foldersRef.current;
		const reconstructed = reconstructStateAtEntry(
			currentHistory,
			id,
			prevBookmarks,
			prevFolders,
		);
		if (!reconstructed) return;

		const description = `Reverted to: ${entry.description}`;

		if (isExtension) {
			isReconcilingRef.current = true;
			try {
				await revertChromeBookmarks(
					reconstructed.bookmarks,
					reconstructed.folders,
				);
				const loaded = await loadData();
				pushHistory(
					description,
					prevBookmarks,
					prevFolders,
					loaded.bookmarks,
					loaded.folders,
				);
			} catch (err) {
				console.error("Error during bookmarks revert reconciliation:", err);
			} finally {
				isReconcilingRef.current = false;
			}
		} else {
			bookmarksRef.current = reconstructed.bookmarks;
			foldersRef.current = reconstructed.folders;
			pushHistory(
				description,
				prevBookmarks,
				prevFolders,
				reconstructed.bookmarks,
				reconstructed.folders,
			);
			setBookmarks(reconstructed.bookmarks);
			setFolders(reconstructed.folders);

			const bmsMeta: Record<string, BookmarkMetaItem> = {};
			for (const bm of reconstructed.bookmarks) {
				bmsMeta[bm.id] = {
					tags: bm.tags || [],
					summary: bm.summary || "",
					manuallyAssigned: bm.manuallyAssigned || false,
					ignoredDead: bm.ignoredDead || false,
				};
			}
			const folsMeta: Record<string, FolderMetaItem> = {};
			for (const fol of reconstructed.folders) {
				folsMeta[fol.id] = {
					promptContext: fol.promptContext || "",
				};
			}
			setStorageItem("bm_metadata_bookmarks", bmsMeta);
			setStorageItem("bm_metadata_folders", folsMeta);
		}
	};

	const clearHistory = () => {
		historyRef.current = [];
		setHistory([]);
		historyPersisterRef.current.flushImmediate([]);
	};

	const injectPresetData = (name: string, bms: Bookmark[], fols: Folder[]) => {
		const prevBookmarks = bookmarksRef.current;
		const prevFolders = foldersRef.current;
		const description = `Injected preset: ${name}`;
		if (isExtension) {
			isReconcilingRef.current = true;
			injectPresetDataIntoChrome(name, bms, fols)
				.then(async () => {
					const loaded = await loadData();
					pushHistory(
						description,
						prevBookmarks,
						prevFolders,
						loaded.bookmarks,
						loaded.folders,
					);
				})
				.catch((err) => {
					console.error("Error injecting preset data:", err);
				})
				.finally(() => {
					isReconcilingRef.current = false;
				});
		} else {
			bookmarksRef.current = bms;
			foldersRef.current = fols;
			pushHistory(description, prevBookmarks, prevFolders, bms, fols);
			setBookmarks(bms);
			setFolders(fols);

			getStorageItem<Record<string, BookmarkMetaItem>>(
				"bm_metadata_bookmarks",
			).then((currentBookmarksMeta) => {
				const bookmarksMeta = currentBookmarksMeta || {};
				bms.forEach((bm) => {
					bookmarksMeta[bm.id] = {
						tags: bm.tags || [],
						summary: bm.summary || "",
						manuallyAssigned: bm.manuallyAssigned || false,
					};
				});
				setStorageItem("bm_metadata_bookmarks", bookmarksMeta);
			});

			getStorageItem<Record<string, FolderMetaItem>>(
				"bm_metadata_folders",
			).then((currentFoldersMeta) => {
				const foldersMeta = currentFoldersMeta || {};
				fols.forEach((f) => {
					foldersMeta[f.id] = {
						promptContext: f.promptContext || "",
					};
				});
				setStorageItem("bm_metadata_folders", foldersMeta);
			});
		}
	};

	const clearDatabase = () => {
		const prevBookmarks = bookmarksRef.current;
		const prevFolders = foldersRef.current;
		const description = "Cleared bookmarks and folders database";

		if (isExtension) {
			isReconcilingRef.current = true;
			chrome.bookmarks.getTree((tree) => {
				const root = tree[0];
				const removePromises: Promise<void>[] = [];
				if (root.children) {
					root.children.forEach((child) => {
						// child is "1" (Bookmarks Bar), "2" (Other), "3" (Mobile) — safe as parent
						if (child.children) {
							child.children.forEach((subChild) => {
								// Never removeTree on protected root nodes themselves
								if (CHROME_ROOT_IDS.has(subChild.id)) return;
								removePromises.push(
									new Promise<void>((resolve) => {
										safeBmRemoveTree(subChild.id, () => {
											if (chrome.runtime.lastError) {
												console.warn(
													"Skipped protected node:",
													subChild.id,
													chrome.runtime.lastError,
												);
											}
											resolve();
										});
									}),
								);
							});
						}
					});
				}
				Promise.all(removePromises)
					.then(async () => {
						await setStorageItem("bm_metadata_bookmarks", {});
						await setStorageItem("bm_metadata_folders", {});
						const loaded = await loadData();
						pushHistory(
							description,
							prevBookmarks,
							prevFolders,
							loaded.bookmarks,
							loaded.folders,
						);
					})
					.catch((err) => {
						console.error("Error in clearDatabase:", err);
					})
					.finally(() => {
						isReconcilingRef.current = false;
					});
			});
		} else {
			bookmarksRef.current = [];
			foldersRef.current = [];
			pushHistory(description, prevBookmarks, prevFolders, [], []);
			setBookmarks([]);
			setFolders([]);
			setStorageItem("bm_metadata_bookmarks", {});
			setStorageItem("bm_metadata_folders", {});
		}
	};

	const addAiFolder = (folder: Folder) => {
		setAiFolders((prev) => {
			const next = [...prev, folder];
			setStorageItem("bm_blueprint_folders", next);
			return next;
		});
	};

	const updateAiFolder = (id: string, updates: Partial<Folder>) => {
		setAiFolders((prev) => {
			const next = prev.map((f) => (f.id === id ? { ...f, ...updates } : f));
			setStorageItem("bm_blueprint_folders", next);
			return next;
		});
	};

	const deleteAiFolder = (id: string) => {
		setAiFolders((prev) => {
			const next = prev.filter((f) => f.id !== id && f.parentId !== id);
			setStorageItem("bm_blueprint_folders", next);
			return next;
		});
	};

	const reloadAiFoldersFromReal = () => {
		const next = folders.map((rf) => {
			const existing = aiFolders.find(
				(af) =>
					af.id === rf.id || af.name.toLowerCase() === rf.name.toLowerCase(),
			);
			return {
				...rf,
				promptContext: existing ? existing.promptContext : "",
			};
		});
		setAiFolders(next);
		setStorageItem("bm_blueprint_folders", next);
	};

	const addIgnoredSite = useCallback((site: string) => {
		const clean = site.trim().toLowerCase();
		if (!clean) return;
		setIgnoredSites((prev) => {
			if (prev.includes(clean)) return prev;
			return [...prev, clean];
		});
	}, []);

	const removeIgnoredSite = useCallback((site: string) => {
		const clean = site.trim().toLowerCase();
		setIgnoredSites((prev) => prev.filter((s) => s !== clean));
	}, []);

	const triggerAutoOrganize = useCallback(
		async (
			id: string,
			title: string,
			url: string,
			folderId: string | null,
			force = false,
		) => {
			if (!settings.autoOrganizeEnabled && !force) return;

			// Skip auto-organizing non-web links (e.g. system page URLs) unless forced
			const isWebLink =
				url &&
				(url.toLowerCase().startsWith("http://") ||
					url.toLowerCase().startsWith("https://"));
			if (!isWebLink && !force) return;

			let targetMonitoredId = settings.monitoredFolderId || "";

			if (
				!targetMonitoredId ||
				!folders.some((f) => f.id === targetMonitoredId)
			) {
				const existing = folders.find((f) => f.name.toLowerCase() === "tosort");
				if (existing) {
					targetMonitoredId = existing.id;
					setSettings((prev) => ({ ...prev, monitoredFolderId: existing.id }));
				} else {
					const newFolderId = await addFolder({
						parentId: null,
						name: "ToSort",
						promptContext: "Folder monitored for AI Auto-Organization",
					});
					targetMonitoredId = newFolderId;
					setSettings((prev) => ({
						...prev,
						monitoredFolderId: newFolderId,
					}));
				}
			}

			// Match by name as well as by ID — several folders can share the
			// monitored name, and the background worker treats them all as monitored.
			const monitoredName = (
				folders.find((f) => f.id === targetMonitoredId)?.name || ""
			).toLowerCase();
			const isMonitored =
				folderId === targetMonitoredId ||
				(monitoredName !== "" &&
					folders.some(
						(f) => f.id === folderId && f.name.toLowerCase() === monitoredName,
					));

			if (!force && !isMonitored) {
				debugLog({
					level: "info",
					stage: "skip",
					bookmarkId: id,
					title,
					message: `Not in monitored folder (added to ${folderId}, monitoring ${targetMonitoredId} "${monitoredName}")`,
				});
				return;
			}

			addToast(`AI Auto-Organizing: "${title}"...`, "info");

			try {
				const bmObj: Bookmark = {
					id,
					title,
					url,
					folderId,
					tags: [],
					summary: "",
					dateAdded: Date.now(),
				};

				debugLog({
					level: "info",
					stage: "start",
					bookmarkId: id,
					title,
					message: `Auto-organize started (provider=${settings.provider}, model=${settings.model}, categories=${aiFolders.length})`,
				});

				// Marked before the AI call so the UI can show a "processing"
				// spinner instead of jumping straight to a failed/retry state.
				await getStorageItem("bm_metadata_bookmarks").then((currentMeta) => {
					const meta = (currentMeta as Record<string, unknown>) || {};
					meta[id] = {
						...(meta[id] as object),
						aiProcessingStartedAt: Date.now(),
					};
					return setStorageItem("bm_metadata_bookmarks", meta);
				});
				setBookmarks((prev) =>
					prev.map((b) =>
						b.id === id ? { ...b, aiProcessingStartedAt: Date.now() } : b,
					),
				);

				const aiResult = await withRetry(
					() => summarizeBookmark(bmObj, settings),
					3,
					1500,
					(attempt, error) => {
						const msg = error instanceof Error ? error.message : String(error);
						debugLog({
							level: "warn",
							stage: "summarize",
							bookmarkId: id,
							title,
							message: `Attempt ${attempt}/3 failed: ${msg}`,
						});
						addToast(
							`AI summarize failed, retrying (${attempt + 1}/3) for "${title}"...`,
							"warning",
						);
					},
				);

				const bmWithAi: Bookmark = {
					...bmObj,
					tags: aiResult.tags,
					summary: aiResult.summary,
				};

				const sortingMapping = await withRetry(
					() => autoSortBookmarks([bmWithAi], aiFolders, settings),
					3,
					1500,
					(attempt, error) => {
						const msg = error instanceof Error ? error.message : String(error);
						debugLog({
							level: "warn",
							stage: "sort",
							bookmarkId: id,
							title,
							message: `Attempt ${attempt}/3 failed: ${msg}`,
						});
						addToast(
							`AI sort failed, retrying (${attempt + 1}/3) for "${title}"...`,
							"warning",
						);
					},
				);

				let destRealFolderId: string | null = null;
				let destFolderName = "";
				const matchedAiFolderId = sortingMapping[id];
				if (matchedAiFolderId) {
					const aiFolder = aiFolders.find((f) => f.id === matchedAiFolderId);
					if (aiFolder) {
						destFolderName = aiFolder.name;
						const existingReal = folders.find(
							(rf) =>
								rf.id === aiFolder.id ||
								rf.name.toLowerCase() === aiFolder.name.toLowerCase(),
						);
						if (existingReal) {
							destRealFolderId = existingReal.id;
						} else {
							const createdId = await addFolder({
								parentId: null,
								name: aiFolder.name,
								promptContext: aiFolder.promptContext || "",
							});
							destRealFolderId = createdId;
						}
					}
				}

				if (isExtension) {
					isReconcilingRef.current = true;
					const promises: Promise<unknown>[] = [];

					const metadataPromise = getStorageItem("bm_metadata_bookmarks").then(
						(currentMeta) => {
							const meta = (currentMeta as Record<string, unknown>) || {};
							meta[id] = {
								tags: aiResult.tags,
								summary: aiResult.summary,
								manuallyAssigned: false,
								ignoredDead: false,
								aiFailed: false,
								aiError: "",
							};
							return setStorageItem("bm_metadata_bookmarks", meta);
						},
					);
					promises.push(metadataPromise);

					if (destRealFolderId) {
						const movePromise = new Promise<void>((resolve) => {
							chrome.bookmarks.move(
								id,
								{ parentId: destRealFolderId || "1" },
								() => resolve(),
							);
						});
						promises.push(movePromise);
					}

					await Promise.all(promises);
					await loadData();
					isReconcilingRef.current = false;
				} else {
					getStorageItem("bm_metadata_bookmarks").then((currentMeta) => {
						const meta = (currentMeta as Record<string, unknown>) || {};
						meta[id] = {
							tags: aiResult.tags,
							summary: aiResult.summary,
							manuallyAssigned: false,
							ignoredDead: false,
							aiFailed: false,
							aiError: "",
						};
						setStorageItem("bm_metadata_bookmarks", meta).then(() => {
							setBookmarks((prev) =>
								prev.map((b) =>
									b.id === id
										? {
												...b,
												tags: aiResult.tags,
												summary: aiResult.summary,
												folderId: destRealFolderId,
												aiFailed: false,
												aiError: "",
												aiProcessingStartedAt: undefined,
											}
										: b,
								),
							);
						});
					});
				}

				debugLog({
					level: "info",
					stage: "done",
					bookmarkId: id,
					title,
					message: destFolderName
						? `Moved to "${destFolderName}"`
						: `No category matched (mapping value: ${JSON.stringify(sortingMapping[id] ?? null)})`,
				});

				if (destFolderName) {
					addToast(
						`AI Auto-Organized: "${title}" moved to "${destFolderName}"`,
						"success",
					);
				} else {
					addToast(`AI processed: "${title}" (no category matched)`, "warning");
				}
			} catch (err) {
				const errMsg = redactSecrets(
					err instanceof Error ? err.message : String(err),
				);
				console.error("AI Auto-Organize failed for bookmark:", id, err);
				debugLog({
					level: "error",
					stage: "failed",
					bookmarkId: id,
					title,
					message: errMsg,
				});

				if (isExtension) {
					getStorageItem("bm_metadata_bookmarks").then((currentMeta) => {
						const meta = (currentMeta as Record<string, unknown>) || {};
						meta[id] = {
							...(meta[id] as object),
							aiFailed: true,
							aiError: errMsg,
							aiErrorAt: Date.now(),
							aiProcessingStartedAt: undefined,
						};
						setStorageItem("bm_metadata_bookmarks", meta).then(() => {
							loadData();
						});
					});
				} else {
					getStorageItem("bm_metadata_bookmarks").then((currentMeta) => {
						const meta = (currentMeta as Record<string, unknown>) || {};
						meta[id] = {
							...(meta[id] as object),
							aiFailed: true,
							aiError: errMsg,
							aiErrorAt: Date.now(),
							aiProcessingStartedAt: undefined,
						};
						setStorageItem("bm_metadata_bookmarks", meta).then(() => {
							setBookmarks((prev) =>
								prev.map((b) =>
									b.id === id
										? {
												...b,
												aiFailed: true,
												aiError: errMsg,
												aiProcessingStartedAt: undefined,
											}
										: b,
								),
							);
						});
					});
				}

				addToast(`AI Auto-Organize failed for "${title}": ${errMsg}`, "error");
			}
		},
		[settings, folders, aiFolders, addFolder, loadData, addToast],
	);

	// Sync event listeners for external Chrome Bookmark updates
	useEffect(() => {
		loadData();

		if (isExtension) {
			const handleRemoved = (
				id: string,
				removeInfo: { parentId: string; index: number },
			) => {
				if (isReconcilingRef.current || isInternalSyncOperation) return;
				const metaFolderId = getCachedMetadataFolderId();
				if (id === metaFolderId) {
					invalidateMetadataFolderCache();
					return;
				}
				if (metaFolderId && removeInfo.parentId === metaFolderId) {
					return;
				}
				loadData();
			};
			const handleChanged = (id: string) => {
				if (isReconcilingRef.current || isInternalSyncOperation) return;
				const metaFolderId = getCachedMetadataFolderId();
				if (id === metaFolderId) return;
				loadData();
			};
			const handleMoved = (
				id: string,
				moveInfo: {
					parentId: string;
					index: number;
					oldParentId: string;
					oldIndex: number;
				},
			) => {
				if (isReconcilingRef.current || isInternalSyncOperation) return;
				const metaFolderId = getCachedMetadataFolderId();
				if (
					id === metaFolderId ||
					(metaFolderId &&
						(moveInfo.parentId === metaFolderId ||
							moveInfo.oldParentId === metaFolderId))
				) {
					return;
				}
				loadData();
			};
			const handleStorageChanged = (
				changes: Record<string, chrome.storage.StorageChange>,
				areaName: string,
			) => {
				if (areaName !== "local") return;
				if (isInternalSyncOperation) return;

				if (changes.bm_blueprint_folders && !isReconcilingRef.current) {
					getStorageItem<Folder[]>("bm_blueprint_folders").then((saved) => {
						if (saved) setAiFolders(saved);
					});
				}

				// Picks up the background service worker's direct metadata writes
				// (processing-started marker, and completions that don't also move
				// the bookmark) while this page is open, so state updates live
				// instead of waiting for the next full reload.
				//
				// Applies changes.newValue directly to state rather than calling
				// loadData(): loadData's own shadow-sync step unconditionally
				// rewrites bm_metadata_bookmarks whenever synced data exists
				// (src/store.tsx's shadow-folder merge block), so reacting to
				// this change by calling loadData() would trigger another
				// bm_metadata_bookmarks write, which fires this listener again —
				// an infinite loop. A plain setState can't write to storage, so
				// it can't feed back into itself.
				if (changes.bm_metadata_bookmarks && !isReconcilingRef.current) {
					const newMeta = changes.bm_metadata_bookmarks.newValue as
						| Record<
								string,
								BookmarkMetaItem & { aiProcessingStartedAt?: number }
						  >
						| undefined;
					if (newMeta) {
						setBookmarks((prev) =>
							prev.map((bm) => {
								const meta = newMeta[bm.id];
								if (!meta) return bm;
								return {
									...bm,
									tags: meta.tags ?? bm.tags,
									summary: meta.summary ?? bm.summary,
									manuallyAssigned:
										meta.manuallyAssigned ?? bm.manuallyAssigned,
									ignoredDead: meta.ignoredDead ?? bm.ignoredDead,
									aiFailed: meta.aiFailed ?? false,
									aiError: meta.aiError ?? "",
									aiProcessingStartedAt: meta.aiProcessingStartedAt,
								};
							}),
						);
					}
				}
			};

			chrome.bookmarks.onRemoved.addListener(handleRemoved);
			chrome.bookmarks.onChanged.addListener(handleChanged);
			chrome.bookmarks.onMoved.addListener(handleMoved);
			chrome.storage.onChanged.addListener(handleStorageChanged);

			return () => {
				chrome.bookmarks.onRemoved.removeListener(handleRemoved);
				chrome.bookmarks.onChanged.removeListener(handleChanged);
				chrome.bookmarks.onMoved.removeListener(handleMoved);
				chrome.storage.onChanged.removeListener(handleStorageChanged);
			};
		}
	}, [loadData]);

	const clearHealthScanHistory = useCallback(() => {
		setHealthScanHistory([]);
	}, []);

	return (
		<AppContext.Provider
			value={{
				bookmarks,
				folders,
				aiFolders,
				settings,
				history,
				setBookmarks,
				setFolders,
				setAiFolders,
				setSettings,
				updateBookmark,
				deleteBookmark,
				addBookmark,
				batchUpdateBookmarks,
				bulkDeleteBookmarks,
				updateFolder,
				addFolder,
				batchAddFolders,
				deleteFolder,
				bulkDeleteFolders,
				addAiFolder,
				updateAiFolder,
				deleteAiFolder,
				reloadAiFoldersFromReal,
				revertToState,
				clearHistory,
				injectPresetData,
				clearDatabase,
				ignoredSites,
				addIgnoredSite,
				removeIgnoredSite,
				healthScanHistory,
				setHealthScanHistory,
				clearHealthScanHistory,
				lastScanResults,
				setLastScanResults,
				triggerAutoOrganize,
				toasts,
				addToast,
				removeToast,
				isBulkSummarizing,
				bulkProgress,
				handleBulkSummarize,
				stopBulkSummarize,
			}}
		>
			{children}
		</AppContext.Provider>
	);
};

export const useAppContext = () => {
	const context = useContext(AppContext);
	if (!context)
		throw new Error("useAppContext must be used within AppProvider");
	return context;
};
