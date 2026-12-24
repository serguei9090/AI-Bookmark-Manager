/**
 * MV3 service worker.
 *
 * This file is bundled by esbuild (see scripts/compile-extension.cjs) so it can
 * share the AI implementation with the popup/dashboard instead of carrying a
 * second copy of it. Everything AI-related lives in src/services/aiService.ts.
 */
import {
	autoSortBookmarks,
	summarizeBookmark,
	withRetry,
} from "./services/aiService";
import {
	CHUNK_PREFIX,
	DUMMY_URL_PREFIX,
	METADATA_FOLDER_NAME,
	saveToShadowFolder,
} from "./services/syncStorage";
import {
	AI_PROCESSING_STALE_MS,
	type Bookmark,
	type Folder,
	type Settings,
} from "./types";
import { decryptSettings } from "./utils/crypto";
import { debugLog } from "./utils/debugLog";
import { DEFAULT_LINK_PROBE_TIMEOUT_MS, probeLink } from "./utils/linkProbe";
import { redactSecrets } from "./utils/redactSecrets";
import { validatePublicHttpUrl } from "./utils/urlUtils";

type FolderRef = { id: string; name: string };
type StoredSettings = Partial<Settings> & Record<string, unknown>;
type BookmarkMeta = {
	tags?: string[];
	summary?: string;
	manuallyAssigned?: boolean;
	ignoredDead?: boolean;
	aiFailed?: boolean;
	aiError?: string;
	aiErrorAt?: number;
	aiProcessingStartedAt?: number;
};

function log(
	level: "info" | "warn" | "error",
	stage: string,
	message: string,
	bookmark?: { id: string; title: string },
) {
	return debugLog({
		level,
		stage,
		message,
		source: "background",
		bookmarkId: bookmark?.id,
		title: bookmark?.title,
	});
}

/** chrome.storage.local.get types values as unknown; narrow at the call site. */
async function getStored(keys: string[]): Promise<Record<string, unknown>> {
	return await chrome.storage.local.get(keys);
}

function getTree(): Promise<chrome.bookmarks.BookmarkTreeNode[]> {
	return new Promise((resolve) => chrome.bookmarks.getTree(resolve));
}

function createNode(
	details: chrome.bookmarks.CreateDetails,
): Promise<chrome.bookmarks.BookmarkTreeNode> {
	return new Promise((resolve) => chrome.bookmarks.create(details, resolve));
}

function moveNode(id: string, parentId: string): Promise<void> {
	return new Promise((resolve) =>
		chrome.bookmarks.move(id, { parentId }, () => resolve()),
	);
}

function collectFolders(root: chrome.bookmarks.BookmarkTreeNode): FolderRef[] {
	const folders: FolderRef[] = [];
	const traverse = (node: chrome.bookmarks.BookmarkTreeNode) => {
		if (!node.url && node.id !== "0" && node.parentId) {
			folders.push({ id: node.id, name: node.title });
		}
		node.children?.forEach(traverse);
	};
	traverse(root);
	return folders;
}

async function readSettings(
	raw: unknown,
): Promise<{ settings: Settings; rawSettings: StoredSettings }> {
	let rawSettings = (raw || {}) as StoredSettings;
	if (typeof rawSettings === "string") rawSettings = JSON.parse(rawSettings);
	return {
		settings: decryptSettings(rawSettings) as Settings,
		rawSettings,
	};
}

/**
 * Bookmarks currently being processed. Chrome's star button creates a bookmark
 * in the last-used folder and then moves it when the user picks a folder in the
 * edit dialog, so onCreated and onMoved can both fire for the same bookmark
 * within a moment of each other.
 */
const inFlight = new Set<string>();

export async function triggerBackgroundAutoOrganize(
	id: string,
	title: string,
	url: string,
	folderId: string | null,
	/** Moves fire constantly during normal browsing; don't log a skip for each. */
	quietSkip = false,
) {
	if (inFlight.has(id)) {
		await log("info", "skip", "Already being processed", { id, title });
		return;
	}
	inFlight.add(id);
	try {
		const storage = await getStored([
			"bm_settings",
			"bm_blueprint_folders",
			"bm_metadata_bookmarks",
			"bm_metadata_folders",
		]);
		const { settings, rawSettings } = await readSettings(storage.bm_settings);

		if (!settings.autoOrganizeEnabled) {
			await log("info", "skip", "Auto-organize disabled in settings", {
				id,
				title,
			});
			return;
		}

		let targetMonitoredId = settings.monitoredFolderId || "";

		const bookmarksTree = await getTree();
		const foldersList = bookmarksTree[0]
			? collectFolders(bookmarksTree[0])
			: [];

		if (
			!targetMonitoredId ||
			!foldersList.some((f) => f.id === targetMonitoredId)
		) {
			const existing = foldersList.find(
				(f) => f.name.toLowerCase() === "tosort",
			);
			if (existing) {
				targetMonitoredId = existing.id;
				rawSettings.monitoredFolderId = existing.id;
				await chrome.storage.local.set({ bm_settings: rawSettings });
			} else {
				// Create "ToSort" folder at root Bookmarks Bar "1"
				const newFolder = await createNode({
					parentId: "1",
					title: "ToSort",
				});
				targetMonitoredId = newFolder.id;
				rawSettings.monitoredFolderId = newFolder.id;
				await chrome.storage.local.set({ bm_settings: rawSettings });

				const freshFolderMeta = await getStored(["bm_metadata_folders"]);
				const metadataFolders = (freshFolderMeta.bm_metadata_folders ||
					{}) as Record<string, { promptContext: string }>;
				metadataFolders[newFolder.id] = {
					promptContext: "Folder monitored for AI Auto-Organization",
				};
				await chrome.storage.local.set({
					bm_metadata_folders: metadataFolders,
				});
			}
		}

		// Match by name as well as by ID: several folders can share the monitored
		// name (the app and this worker have both created one in the past), and a
		// bookmark dropped into the "other" ToSort would otherwise never be sorted.
		const monitoredName = (
			foldersList.find((f) => f.id === targetMonitoredId)?.name || ""
		).toLowerCase();
		const sameNamedIds = foldersList
			.filter((f) => monitoredName && f.name.toLowerCase() === monitoredName)
			.map((f) => f.id);

		if (sameNamedIds.length > 1) {
			await log(
				"warn",
				"config",
				`Multiple folders named "${monitoredName}" exist (ids: ${sameNamedIds.join(", ")}). All are treated as monitored.`,
				{ id, title },
			);
		}

		// If the bookmark was created inside the shadow metadata folder (.ai_bookmark_metadata),
		// it was placed there because Chrome's star dialog defaults to the last-modified folder.
		// Auto-rescue it to targetMonitoredId immediately so it gets organized as intended.
		const metadataFolder = foldersList.find(
			(f) => f.name.toLowerCase() === METADATA_FOLDER_NAME.toLowerCase(),
		);
		if (folderId && metadataFolder && folderId === metadataFolder.id) {
			await moveNode(id, targetMonitoredId);
			folderId = targetMonitoredId;
			await log(
				"info",
				"redirect",
				`Rescued bookmark from shadow folder "${METADATA_FOLDER_NAME}" -> moved to monitored folder "${monitoredName || targetMonitoredId}"`,
				{ id, title },
			);
		}

		const isMonitored =
			folderId === targetMonitoredId ||
			(folderId !== null && sameNamedIds.includes(folderId));

		if (!isMonitored) {
			if (!quietSkip) {
				const parentName =
					foldersList.find((f) => f.id === folderId)?.name || "unknown";
				await log(
					"info",
					"skip",
					`Not in monitored folder (added to ${folderId} "${parentName}", monitoring ${targetMonitoredId} "${monitoredName}")`,
					{ id, title },
				);
			}
			return;
		}

		if (folderId !== targetMonitoredId) {
			await log(
				"info",
				"config",
				`Processing from folder ${folderId} which shares the monitored name "${monitoredName}"`,
				{ id, title },
			);
		}

		const bmObj: Bookmark = {
			id,
			title,
			url,
			folderId,
			tags: [],
			summary: "",
			dateAdded: Date.now(),
		};

		await log(
			"info",
			"start",
			`Auto-organize started (provider=${settings.provider}, model=${settings.model})`,
			bmObj,
		);

		// Marked before the AI call so the UI can show a "processing" spinner
		// instead of an immediate failed/retry state. If this worker gets
		// killed mid-run (MV3 can suspend it anytime), the marker is left
		// behind stale — the UI treats a marker older than
		// AI_PROCESSING_STALE_MS as a dead run and offers Retry instead of
		// spinning forever.
		//
		// Re-fetches fresh rather than reusing `storage.bm_metadata_bookmarks`
		// (read once at the top of this function): two bookmarks organized
		// concurrently would otherwise each write back a copy of that same
		// early snapshot, and whichever finishes last would silently erase
		// the other's result.
		{
			const fresh = await getStored(["bm_metadata_bookmarks"]);
			const currentMeta = (fresh.bm_metadata_bookmarks || {}) as Record<
				string,
				BookmarkMeta
			>;
			currentMeta[id] = {
				...currentMeta[id],
				aiProcessingStartedAt: Date.now(),
			};
			await chrome.storage.local.set({ bm_metadata_bookmarks: currentMeta });
		}

		const aiResult = await withRetry(
			() => summarizeBookmark(bmObj, settings),
			3,
			1500,
			(attempt, error) =>
				log(
					"warn",
					"summarize",
					`Attempt ${attempt}/3 failed: ${error instanceof Error ? error.message : String(error)}`,
					bmObj,
				),
		);
		const summary = aiResult.summary || "";
		const tags = aiResult.tags || [];

		let aiFolders = (storage.bm_blueprint_folders || []) as Folder[];
		if (aiFolders.length === 0) {
			const metaFolders = (storage.bm_metadata_folders || {}) as Record<
				string,
				{ promptContext?: string }
			>;
			aiFolders = foldersList
				.filter((f) => {
					const lower = f.name.toLowerCase();
					return (
						f.id !== targetMonitoredId &&
						!sameNamedIds.includes(f.id) &&
						lower !== METADATA_FOLDER_NAME.toLowerCase() &&
						f.name !== "Bookmarks Bar" &&
						f.name !== "Other Bookmarks" &&
						f.name !== "Mobile Bookmarks"
					);
				})
				.map((f) => ({
					id: f.id,
					parentId: null,
					name: f.name,
					promptContext: metaFolders[f.id]?.promptContext || "",
				}));

			if (aiFolders.length > 0) {
				await chrome.storage.local.set({ bm_blueprint_folders: aiFolders });
				await log(
					"info",
					"config",
					`Initialized blueprint folders from live bookmarks tree: found ${aiFolders.length} categories`,
					bmObj,
				);
			}
		}

		await log(
			"info",
			"summarize",
			`Summary OK (${summary.length} chars, ${tags.length} tags). Category folders available: ${aiFolders.length}`,
			bmObj,
		);

		const bmWithAi: Bookmark = { ...bmObj, tags, summary };

		const sortingMapping = await withRetry(
			() => autoSortBookmarks([bmWithAi], aiFolders, settings),
			3,
			1500,
			(attempt, error) =>
				log(
					"warn",
					"sort",
					`Attempt ${attempt}/3 failed: ${error instanceof Error ? error.message : String(error)}`,
					bmObj,
				),
		);

		let destRealFolderId: string | null = null;
		const matchedAiFolderId = sortingMapping[id];
		if (matchedAiFolderId && matchedAiFolderId !== "null") {
			const aiFolder = aiFolders.find((f) => f.id === matchedAiFolderId);
			if (aiFolder) {
				// Double check if folder exists in real folders
				const existingReal = foldersList.find(
					(f) =>
						f.id === aiFolder.id ||
						f.name.toLowerCase() === aiFolder.name.toLowerCase(),
				);
				if (existingReal) {
					destRealFolderId = existingReal.id;
				} else {
					const createdFolder = await createNode({
						parentId: "1",
						title: aiFolder.name,
					});
					const freshFoldersStorage = await getStored(["bm_metadata_folders"]);
					const metadataFolders = (freshFoldersStorage.bm_metadata_folders ||
						{}) as Record<string, { promptContext: string }>;
					metadataFolders[createdFolder.id] = {
						promptContext: aiFolder.promptContext || "",
					};
					await chrome.storage.local.set({
						bm_metadata_folders: metadataFolders,
					});
				}
			}
		}

		// Re-fetched fresh, not reused from the top-of-function `storage`
		// snapshot: the AI calls above can take up to a couple minutes across
		// retries, and writing back that stale snapshot here would silently
		// erase any other bookmark organized (by this worker or the app) in
		// the meantime.
		const freshMetaStorage = await getStored(["bm_metadata_bookmarks"]);
		const metadataBookmarks = (freshMetaStorage.bm_metadata_bookmarks ||
			{}) as Record<string, BookmarkMeta>;
		metadataBookmarks[id] = {
			tags,
			summary,
			manuallyAssigned: false,
			ignoredDead: false,
			aiFailed: false,
			aiError: "",
		};
		await chrome.storage.local.set({
			bm_metadata_bookmarks: metadataBookmarks,
		});

		if (destRealFolderId) {
			await moveNode(id, destRealFolderId);
		}

		// Sync tags, summary, and metadata to the shadow folder via the debounced
		// path so bursts of auto-organized bookmarks coalesce into one write
		// without blocking bookmark moves. Re-read both metadata maps together so
		// a slower concurrent worker cannot overwrite newer bookmark metadata with
		// a stale snapshot.
		try {
			const freshShadowStorage = await getStored([
				"bm_metadata_bookmarks",
				"bm_metadata_folders",
			]);
			const latestMetadataBookmarks =
				(freshShadowStorage.bm_metadata_bookmarks as
					| Record<string, BookmarkMeta>
					| undefined) ?? {};
			const latestMetadataFolders =
				(freshShadowStorage.bm_metadata_folders as
					| Record<string, { promptContext?: string }>
					| undefined) ?? {};
			saveToShadowFolder(latestMetadataBookmarks, latestMetadataFolders).catch(
				(shadowErr) => {
					console.error(
						"[background] Failed syncing metadata to shadow folder:",
						shadowErr,
					);
				},
			);
		} catch (shadowErr) {
			console.error(
				"[background] Failed syncing metadata to shadow folder:",
				shadowErr,
			);
		}

		await log(
			"info",
			"done",
			destRealFolderId
				? `Moved to folder ${destRealFolderId}`
				: `No category matched (mapping value: ${JSON.stringify(sortingMapping[id] ?? null)})`,
			bmObj,
		);
	} catch (err) {
		const errMsg = redactSecrets(
			err instanceof Error ? err.message : String(err),
		);
		console.error("AI Auto-Organize background failed:", err);
		await log("error", "failed", errMsg, { id, title });
		// Mark as failed in metadata
		try {
			const storage = await getStored(["bm_metadata_bookmarks"]);
			const metadataBookmarks = (storage.bm_metadata_bookmarks || {}) as Record<
				string,
				BookmarkMeta
			>;
			metadataBookmarks[id] = {
				...metadataBookmarks[id],
				aiFailed: true,
				aiError: errMsg,
				aiErrorAt: Date.now(),
				aiProcessingStartedAt: undefined,
			};
			await chrome.storage.local.set({
				bm_metadata_bookmarks: metadataBookmarks,
			});
		} catch (_err) {}
	} finally {
		inFlight.delete(id);
	}
}

/**
 * Cheap pre-filter for move events, which fire for every drag in the browser
 * and once per bookmark during a bulk reorganize. Only decides whether a
 * destination is worth waking the full pipeline for; the pipeline re-resolves
 * the monitored folder from a fresh tree before acting on anything.
 */
let monitoredIdsCache: { ids: Set<string>; at: number } | null = null;
const MONITORED_CACHE_MS = 5000;

async function getLikelyMonitoredIds(): Promise<Set<string>> {
	if (
		monitoredIdsCache &&
		Date.now() - monitoredIdsCache.at < MONITORED_CACHE_MS
	) {
		return monitoredIdsCache.ids;
	}
	const storage = await getStored(["bm_settings"]);
	const { settings } = await readSettings(storage.bm_settings);
	const tree = await getTree();
	const folders = tree[0] ? collectFolders(tree[0]) : [];
	const monitoredId = settings.monitoredFolderId || "";
	const monitoredName = (
		folders.find((f) => f.id === monitoredId)?.name || "tosort"
	).toLowerCase();
	const ids = new Set(
		folders
			.filter((f) => f.name.toLowerCase() === monitoredName)
			.map((f) => f.id),
	);
	if (monitoredId) ids.add(monitoredId);
	monitoredIdsCache = { ids, at: Date.now() };
	return ids;
}

function isWebLink(url: string | undefined): url is string {
	if (!url) return false;
	const lower = url.toLowerCase();
	return lower.startsWith("http://") || lower.startsWith("https://");
}

/**
 * The shadow sync folder stores its chunked metadata JSON as bookmark nodes
 * (title carries the chunk, url is a dummy placeholder) so it can ride
 * Chrome's own bookmark sync. Each chunk write is a real chrome.bookmarks
 * .create() call, which fires onCreated just like a real bookmark — and the
 * dummy url is https://, so isWebLink() alone doesn't filter it out. Without
 * this check, every chunk in a sync (commonly 50-100+ once bookmarks carry
 * embeddings) ran the full auto-organize pipeline, including a complete
 * chrome.bookmarks.getTree() call, only to discover deep inside that the
 * parent isn't the monitored folder and bail.
 */
function isSyncMetadataNode(node: { title?: string; url?: string }): boolean {
	return (
		!!node.title?.startsWith(CHUNK_PREFIX) ||
		!!node.url?.startsWith(DUMMY_URL_PREFIX)
	);
}

function registerBookmarkAndRuntimeListeners(): void {
	chrome.bookmarks.onCreated.addListener((id, node) => {
		if (isSyncMetadataNode(node)) return;
		if (isWebLink(node.url)) {
			triggerBackgroundAutoOrganize(
				id,
				node.title,
				node.url,
				node.parentId || null,
			);
		}
	});

	/**
	 * Chrome's star button creates the bookmark in the last-used folder first and
	 * only moves it when the user picks a folder in the edit dialog. Without this
	 * listener, anything filed into the monitored folder that way is created
	 * somewhere else, skipped by onCreated, and never looked at again.
	 *
	 * Moving a bookmark OUT of the monitored folder — including the move this
	 * worker performs once it has sorted one — lands on a non-monitored parent and
	 * is skipped, so there is no loop.
	 */
	chrome.bookmarks.onMoved.addListener((id, moveInfo) => {
		chrome.bookmarks.get(id, async (nodes) => {
			const node = nodes?.[0];
			if (!node || isSyncMetadataNode(node) || !isWebLink(node.url)) return;
			const monitoredIds = await getLikelyMonitoredIds();
			if (!monitoredIds.has(moveInfo.parentId)) return;
			triggerBackgroundAutoOrganize(
				id,
				node.title,
				node.url,
				moveInfo.parentId,
				true,
			);
		});
	});

	chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
		if (!message || typeof message !== "object") {
			return;
		}
		if (message.type === "CHECK_LINK") {
			if (!chrome.runtime?.id || sender?.id !== chrome.runtime.id) {
				sendResponse({
					alive: false,
					status: 403,
					message: "Blocked: Unauthorized sender",
				});
				return false;
			}
			if (typeof message.url !== "string") {
				sendResponse({
					alive: false,
					status: 400,
					message: "Blocked: Invalid URL",
				});
				return false;
			}
			const validation = validatePublicHttpUrl(message.url);
			if (!validation.valid || !validation.url) {
				sendResponse({
					alive: false,
					status: 403,
					message: validation.reason ?? "Blocked: Restricted URL",
				});
				return false;
			}
			const timeoutMs =
				typeof message.timeoutMs === "number" &&
				Number.isFinite(message.timeoutMs) &&
				message.timeoutMs > 0
					? message.timeoutMs
					: DEFAULT_LINK_PROBE_TIMEOUT_MS;
			probeLink(validation.url, { timeoutMs })
				.then((result) => sendResponse(result))
				.catch((err) =>
					sendResponse({
						alive: false,
						status: 500,
						message: err.message || "Fetch Error",
					}),
				);
			return true; // Keep message channel open for async sendResponse
		}
	});
}

// Badge logic for failed bookmark AI processing
async function updateExtensionBadge() {
	try {
		const storage = await getStored(["bm_settings", "bm_metadata_bookmarks"]);
		const { rawSettings } = await readSettings(storage.bm_settings);

		// If auto-organize is disabled, clear badge
		if (!rawSettings.autoOrganizeEnabled) {
			chrome.action.setBadgeText({ text: "" });
			return;
		}

		let targetMonitoredId = (rawSettings.monitoredFolderId as string) || "";

		const bookmarksTree = await getTree();
		const root = bookmarksTree[0];
		const foldersList = root ? collectFolders(root) : [];

		if (!targetMonitoredId) {
			const existing = foldersList.find(
				(f) => f.name.toLowerCase() === "tosort",
			);
			if (existing) targetMonitoredId = existing.id;
		}

		// Every folder sharing the monitored name counts as monitored, matching
		// how triggerBackgroundAutoOrganize decides what to process.
		const monitoredName = (
			foldersList.find((f) => f.id === targetMonitoredId)?.name || ""
		).toLowerCase();
		const monitoredIds = new Set(
			foldersList
				.filter((f) => monitoredName && f.name.toLowerCase() === monitoredName)
				.map((f) => f.id),
		);
		if (targetMonitoredId) monitoredIds.add(targetMonitoredId);

		const allBookmarks: Array<{ id: string; folderId?: string }> = [];
		const traverseBookmarks = (node: chrome.bookmarks.BookmarkTreeNode) => {
			if (node.url) {
				allBookmarks.push({ id: node.id, folderId: node.parentId });
			}
			node.children?.forEach(traverseBookmarks);
		};
		if (root) traverseBookmarks(root);

		const metadataBookmarks = (storage.bm_metadata_bookmarks || {}) as Record<
			string,
			BookmarkMeta
		>;
		let failedCount = 0;
		for (const bm of allBookmarks) {
			const meta = metadataBookmarks[bm.id] || {};
			const isUnorganized =
				bm.folderId !== undefined &&
				monitoredIds.has(bm.folderId) &&
				!meta.summary;
			if (!(meta.aiFailed || isUnorganized)) continue;

			// Don't count a bookmark that's genuinely still being processed
			// (has a fresh aiProcessingStartedAt marker) as failed — mirrors the
			// same distinction the popup/dashboard UI makes, so the toolbar
			// badge doesn't flash a false failure count while auto-organize is
			// simply still running.
			const isProcessing =
				!meta.aiFailed &&
				!!meta.aiProcessingStartedAt &&
				Date.now() - meta.aiProcessingStartedAt < AI_PROCESSING_STALE_MS;
			if (isProcessing) continue;

			failedCount++;
		}

		if (failedCount > 0) {
			chrome.action.setBadgeText({ text: failedCount.toString() });
			chrome.action.setBadgeBackgroundColor({ color: "#EF4444" });
			chrome.action.setTitle({
				title: `${failedCount} bookmark AI categorization pending/failed`,
			});
		} else {
			chrome.action.setBadgeText({ text: "" });
			chrome.action.setTitle({ title: "AI Bookmark Manager" });
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : "";
		if (
			message.includes("No SW Context") ||
			message.includes("context invalidated") ||
			message.includes("Extension context invalidated")
		) {
			return;
		}
		console.error("Failed to update extension badge:", err);
	}
}

function registerStorageListeners(): void {
	// Listen for storage changes to update badge
	chrome.storage.onChanged.addListener((changes, areaName) => {
		if (areaName !== "local") return;
		if (changes.bm_settings) {
			// The monitored folder may have changed; don't serve a stale pre-filter.
			monitoredIdsCache = null;
		}
		if (changes.bm_metadata_bookmarks || changes.bm_settings) {
			updateExtensionBadge();
		}
	});
}

// Proactively initialize ToSort folder and seed blueprint categories from browser
async function initDefaultFoldersAndBlueprint(): Promise<void> {
	try {
		const storage = await getStored([
			"bm_settings",
			"bm_blueprint_folders",
			"bm_metadata_folders",
		]);
		const { rawSettings } = await readSettings(storage.bm_settings);

		const bookmarksTree = await getTree();
		const root = bookmarksTree[0];
		if (!root) return;
		const foldersList = collectFolders(root);

		// 1. Ensure "ToSort" monitored folder exists
		let targetMonitoredId = (rawSettings.monitoredFolderId as string) || "";
		if (
			!targetMonitoredId ||
			!foldersList.some((f) => f.id === targetMonitoredId)
		) {
			const existing = foldersList.find(
				(f) => f.name.toLowerCase() === "tosort",
			);
			if (existing) {
				targetMonitoredId = existing.id;
				rawSettings.monitoredFolderId = existing.id;
				await chrome.storage.local.set({ bm_settings: rawSettings });
			} else {
				const newFolder = await createNode({
					parentId: "1",
					title: "ToSort",
				});
				targetMonitoredId = newFolder.id;
				rawSettings.monitoredFolderId = newFolder.id;
				await chrome.storage.local.set({ bm_settings: rawSettings });

				const metadataFolders = (storage.bm_metadata_folders || {}) as Record<
					string,
					{ promptContext: string }
				>;
				metadataFolders[newFolder.id] = {
					promptContext: "Folder monitored for AI Auto-Organization",
				};
				await chrome.storage.local.set({
					bm_metadata_folders: metadataFolders,
				});
			}
		}

		// 2. Initialize bm_blueprint_folders if empty or not set
		const existingBlueprint = storage.bm_blueprint_folders as
			| Folder[]
			| undefined;
		if (!existingBlueprint || existingBlueprint.length === 0) {
			const metaFolders = (storage.bm_metadata_folders || {}) as Record<
				string,
				{ promptContext?: string }
			>;
			const blueprintFolders: Folder[] = foldersList
				.filter((f) => {
					const lower = f.name.toLowerCase();
					return (
						f.id !== targetMonitoredId &&
						lower !== "tosort" &&
						lower !== METADATA_FOLDER_NAME.toLowerCase() &&
						f.name !== "Bookmarks Bar" &&
						f.name !== "Other Bookmarks" &&
						f.name !== "Mobile Bookmarks"
					);
				})
				.map((f) => ({
					id: f.id,
					parentId: null,
					name: f.name,
					promptContext: metaFolders[f.id]?.promptContext || "",
				}));

			if (blueprintFolders.length > 0) {
				await chrome.storage.local.set({
					bm_blueprint_folders: blueprintFolders,
				});
				await log(
					"info",
					"config",
					`Seeded initial blueprint with ${blueprintFolders.length} category folders from browser`,
				);
			}
		}
	} catch (err) {
		console.error(
			"Failed to initialize folders and blueprint on install/startup:",
			err,
		);
	}
}

// Setup context menu for right-clicking extension action icon
function setupContextMenus() {
	if (typeof chrome === "undefined" || !chrome.contextMenus) return;
	chrome.contextMenus.removeAll(() => {
		chrome.contextMenus.create({
			id: "open-dashboard",
			title: "Open Dashboard",
			contexts: ["action"],
		});
	});
}

if (
	typeof chrome !== "undefined" &&
	chrome.bookmarks &&
	chrome.runtime &&
	chrome.storage
) {
	registerBookmarkAndRuntimeListeners();
	registerStorageListeners();

	chrome.runtime.onInstalled.addListener(() => {
		setupContextMenus();
		updateExtensionBadge();
		initDefaultFoldersAndBlueprint();
	});

	// Run setup on startup/load
	chrome.runtime.onStartup.addListener(() => {
		setupContextMenus();
		updateExtensionBadge();
		initDefaultFoldersAndBlueprint();
	});

	chrome.contextMenus?.onClicked.addListener((info) => {
		if (info.menuItemId === "open-dashboard") {
			chrome.tabs.create({
				url: chrome.runtime.getURL("index.html"),
			});
		}
	});

	setupContextMenus();
	updateExtensionBadge();
	initDefaultFoldersAndBlueprint();
}
