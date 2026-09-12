/**
 * SyncStorage Service
 *
 * Implements native cross-device synchronization for AI Bookmark Manager metadata
 * (tags, summaries, promptContext, and status flags) using Google Chrome's built-in
 * bookmark sync mechanism via a managed shadow folder: `.ai_bookmark_metadata`.
 */

export const METADATA_FOLDER_NAME = ".ai_bookmark_metadata";
export const CHUNK_PREFIX = "bm_meta_v1_";
export const DUMMY_URL_PREFIX = "https://ai-bookmark-manager.local/sync#";

export type BookmarkMetaItem = {
	tags?: string[];
	summary?: string;
	manuallyAssigned?: boolean;
	ignoredDead?: boolean;
	aiFailed?: boolean;
	aiError?: string;
	embedding?: number[];
};

export type FolderMetaItem = {
	promptContext?: string;
};

/**
 * The subset of Settings that affects how search should behave, mirrored
 * into the shadow folder so external readers (the MCP server) can honor the
 * same semantic-search on/off state the extension UI shows, without ever
 * syncing secrets like API keys through the Chrome-synced bookmark tree.
 */
export type SearchSettingsMeta = {
	semanticSearchEnabled?: boolean;
	embeddingProvider?: "gemini" | "local";
};

export type SyncPayload = {
	version: number;
	updatedAt: number;
	bookmarks: Record<string, BookmarkMetaItem>;
	folders: Record<string, FolderMetaItem>;
	searchSettings?: SearchSettingsMeta;
};

export function hasChromeBookmarks(): boolean {
	return (
		typeof chrome !== "undefined" &&
		typeof chrome.bookmarks !== "undefined" &&
		typeof chrome.bookmarks.getTree === "function"
	);
}

export function chunkPayload(
	payload: SyncPayload,
	maxChunkSize = 3800,
): string[] {
	const json = JSON.stringify(payload);
	const chunks: string[] = [];
	for (let i = 0; i < json.length; i += maxChunkSize) {
		chunks.push(json.slice(i, i + maxChunkSize));
	}
	return chunks;
}

export function reassembleChunks(
	chunks: Array<{ index: number; total: number; data: string }>,
): SyncPayload | null {
	if (chunks.length === 0) return null;

	// Guard against a torn read: executeSaveToShadowFolder deletes the old
	// chunk set and recreates it (concurrently, but still not atomically), so
	// a read landing mid-write (another tab, another device's sync, or the
	// popup closing mid-save) can see a mix of two different writes' chunks.
	// Only reconstruct from a complete, self-consistent set — every chunk
	// agreeing on the same total, and every index 0..total-1 present exactly
	// once. This is expected and self-healing (the next successful write
	// replaces the whole set), so it's logged quietly rather than as a
	// warning/error — it isn't something the user needs to act on.
	const total = chunks[0].total;
	const seen = new Set<number>();
	for (const c of chunks) {
		if (c.total !== total) {
			console.debug(
				"[SyncStorage] Skipping reassembly: chunks disagree on total (torn read)",
			);
			return null;
		}
		seen.add(c.index);
	}
	if (seen.size !== total) {
		console.debug(
			`[SyncStorage] Skipping reassembly: expected ${total} chunks, saw ${seen.size} distinct indices (torn read)`,
		);
		return null;
	}

	chunks.sort((a, b) => a.index - b.index);
	const fullJson = chunks.map((c) => c.data).join("");
	try {
		return JSON.parse(fullJson) as SyncPayload;
	} catch (err) {
		console.error("[SyncStorage] Failed parsing reassembled chunks:", err);
		return null;
	}
}

let cachedMetadataFolderId: string | null = null;
export let isInternalSyncOperation = false;

export function getCachedMetadataFolderId(): string | null {
	return cachedMetadataFolderId;
}

export function invalidateMetadataFolderCache(): void {
	cachedMetadataFolderId = null;
}

export async function getOrCreateMetadataFolder(): Promise<string | null> {
	if (!hasChromeBookmarks()) return null;

	if (cachedMetadataFolderId) {
		const exists = await new Promise<boolean>((resolve) => {
			try {
				chrome.bookmarks.get(cachedMetadataFolderId as string, (results) => {
					if (chrome.runtime.lastError || !results || results.length === 0) {
						resolve(false);
					} else {
						resolve(true);
					}
				});
			} catch {
				resolve(false);
			}
		});
		if (exists) {
			return cachedMetadataFolderId;
		}
		cachedMetadataFolderId = null;
	}

	return new Promise((resolve) => {
		try {
			chrome.bookmarks.getTree((tree) => {
				if (!tree || tree.length === 0) {
					resolve(null);
					return;
				}

				let targetParentId = "2";
				let existingFolderId: string | null = null;
				const findFolder = (node: chrome.bookmarks.BookmarkTreeNode) => {
					if (!node.url && node.title === METADATA_FOLDER_NAME) {
						existingFolderId = node.id;
						return;
					}
					if (node.children) {
						for (const child of node.children) {
							findFolder(child);
						}
					}
				};

				findFolder(tree[0]);

				if (existingFolderId) {
					cachedMetadataFolderId = existingFolderId;
					resolve(existingFolderId);
					return;
				}

				const rootChildren = tree[0]?.children || [];
				const otherBookmarksNode = rootChildren.find(
					(c) => c.id === "2" || c.title.toLowerCase().includes("other"),
				);
				if (otherBookmarksNode) {
					targetParentId = otherBookmarksNode.id;
				} else if (rootChildren.length > 0) {
					targetParentId = rootChildren[0].id;
				}

				chrome.bookmarks.create(
					{
						parentId: targetParentId,
						title: METADATA_FOLDER_NAME,
					},
					(newFolder) => {
						const createdId = newFolder ? newFolder.id : null;
						cachedMetadataFolderId = createdId;
						resolve(createdId);
					},
				);
			});
		} catch (err) {
			console.error(
				"[SyncStorage] Failed finding/creating metadata folder:",
				err,
			);
			resolve(null);
		}
	});
}

function readShadowFolderOnce(
	folderId: string,
): Promise<{ payload: SyncPayload | null; hadChunks: boolean }> {
	return new Promise((resolve) => {
		chrome.bookmarks.getChildren(folderId, (children) => {
			if (!children || children.length === 0) {
				resolve({ payload: null, hadChunks: false });
				return;
			}

			const chunkData: Array<{ index: number; total: number; data: string }> =
				[];
			for (const child of children) {
				if (child.title?.startsWith(CHUNK_PREFIX)) {
					try {
						const headerEnd = child.title.indexOf(":::");
						if (headerEnd !== -1) {
							const header = child.title.slice(0, headerEnd);
							const data = child.title.slice(headerEnd + 3);
							const parts = header.replace(CHUNK_PREFIX, "").split("_");
							const index = Number.parseInt(parts[0], 10);
							const total = Number.parseInt(parts[1], 10);
							if (!Number.isNaN(index) && !Number.isNaN(total)) {
								chunkData.push({ index, total, data });
							}
						}
					} catch (e) {
						console.error("[SyncStorage] Failed reading chunk child:", e);
					}
				}
			}

			resolve({
				payload: reassembleChunks(chunkData),
				hadChunks: chunkData.length > 0,
			});
		});
	});
}

export async function loadFromShadowFolder(): Promise<SyncPayload | null> {
	const folderId = await getOrCreateMetadataFolder();
	if (!folderId) return null;

	const first = await readShadowFolderOnce(folderId);
	if (first.payload || !first.hadChunks) return first.payload;

	// Chunks were present but didn't reassemble into a complete set — likely
	// caught an in-flight write. That write (this page's own queue, another
	// tab, or another device's sync) usually finishes within a couple hundred
	// ms, so one quick retry resolves most torn reads without the caller ever
	// seeing a gap.
	await new Promise((r) => setTimeout(r, 300));
	return (await readShadowFolderOnce(folderId)).payload;
}

let pendingSaveTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * executeSaveToShadowFolder removes and recreates chunk nodes one Chrome API
 * call at a time, which takes a while for a large payload. Chaining every
 * debounced write onto this queue guarantees writes run strictly one at a
 * time within this page, instead of two overlapping runs interleaving their
 * remove/create calls and leaving a mixed, half-old-half-new chunk set.
 */
let writeQueue: Promise<void> = Promise.resolve();

export async function saveToShadowFolder(
	bookmarksMeta: Record<string, BookmarkMetaItem>,
	foldersMeta: Record<string, FolderMetaItem>,
	searchSettings?: SearchSettingsMeta,
): Promise<boolean> {
	if (pendingSaveTimer) {
		clearTimeout(pendingSaveTimer);
	}

	return new Promise((resolve) => {
		pendingSaveTimer = setTimeout(() => {
			writeQueue = writeQueue
				.then(() =>
					executeSaveToShadowFolder(bookmarksMeta, foldersMeta, searchSettings),
				)
				.then(resolve, (err) => {
					console.error("[SyncStorage] Queued shadow save failed:", err);
					resolve(false);
				});
		}, 800);
	});
}

/**
 * Embeddings never leave this device via Chrome sync: they're tied to
 * whichever embedding provider/model generated them, meaningless on a
 * device that hasn't downloaded that model, and — at ~5-7KB per bookmark as
 * JSON — the reason chunk counts ballooned into the dozens once real local
 * embeddings shipped. Tags/summaries/promptContext stay small and sync
 * fine; embeddings stay in chrome.storage.local (see MCP's local JSON file
 * export instead, for anything external that wants them).
 */
function stripEmbeddings(
	bookmarksMeta: Record<string, BookmarkMetaItem>,
): Record<string, BookmarkMetaItem> {
	const stripped: Record<string, BookmarkMetaItem> = {};
	for (const [id, meta] of Object.entries(bookmarksMeta)) {
		const { embedding: _embedding, ...rest } = meta;
		stripped[id] = rest;
	}
	return stripped;
}

async function executeSaveToShadowFolder(
	bookmarksMeta: Record<string, BookmarkMetaItem>,
	foldersMeta: Record<string, FolderMetaItem>,
	searchSettings?: SearchSettingsMeta,
): Promise<boolean> {
	const folderId = await getOrCreateMetadataFolder();
	if (!folderId) return false;

	const payload: SyncPayload = {
		version: 1,
		updatedAt: Date.now(),
		bookmarks: stripEmbeddings(bookmarksMeta),
		folders: foldersMeta,
		searchSettings,
	};

	const rawChunks = chunkPayload(payload);

	isInternalSyncOperation = true;
	try {
		return await new Promise((resolve) => {
			chrome.bookmarks.getChildren(folderId, async (children) => {
				const toRemove = (children || []).filter((c) =>
					c.title?.startsWith(CHUNK_PREFIX),
				);

				// Each chrome.bookmarks call is a real round-trip; awaiting them
				// one at a time turned a large embedded library (many chunks) into
				// a multi-minute freeze. Nothing here has an ordering dependency
				// within a phase (every chunk carries its own index/total), so
				// firing each phase concurrently is safe and cuts wall-clock time
				// from O(chunks × latency) to roughly O(latency).
				await Promise.all(
					toRemove.map(
						(child) =>
							new Promise<void>((res) => {
								chrome.bookmarks.remove(child.id, () => res());
							}),
					),
				);

				await Promise.all(
					rawChunks.map((chunk, i) => {
						const title = `${CHUNK_PREFIX}${i}_${rawChunks.length}:::${chunk}`;
						const url = `${DUMMY_URL_PREFIX}${i}`;
						return new Promise<void>((res) => {
							chrome.bookmarks.create({ parentId: folderId, title, url }, () =>
								res(),
							);
						});
					}),
				);

				resolve(true);
			});
		});
	} finally {
		setTimeout(() => {
			isInternalSyncOperation = false;
		}, 150);
	}
}

export async function migrateLegacyMetadataIfNeeded(
	getLegacyItem: (key: string) => Promise<unknown>,
): Promise<SyncPayload | null> {
	const existingSync = await loadFromShadowFolder();
	if (existingSync && Object.keys(existingSync.bookmarks).length > 0) {
		return existingSync;
	}

	const legacyBms =
		((await getLegacyItem("bm_metadata_bookmarks")) as Record<
			string,
			BookmarkMetaItem
		>) || {};
	const legacyFolders =
		((await getLegacyItem("bm_metadata_folders")) as Record<
			string,
			FolderMetaItem
		>) || {};

	if (
		Object.keys(legacyBms).length === 0 &&
		Object.keys(legacyFolders).length === 0
	) {
		return null;
	}

	console.log(
		"[SyncStorage] Migrating legacy metadata to Chrome shadow sync folder...",
	);
	await saveToShadowFolder(legacyBms, legacyFolders);

	return {
		version: 1,
		updatedAt: Date.now(),
		bookmarks: legacyBms,
		folders: legacyFolders,
	};
}
