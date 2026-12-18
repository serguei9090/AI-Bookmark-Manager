import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type BookmarkMetaItem,
	CHUNK_PREFIX,
	chunkPayload,
	DUMMY_URL_PREFIX,
	type FolderMetaItem,
	invalidateMetadataFolderCache,
	METADATA_FOLDER_NAME,
	saveToShadowFolder,
} from "./services/syncStorage";
import {
	type BulkBookmarkMetadataUpdate,
	CHROME_API_BATCH_SIZE,
	computeBatchBookmarkUpdates,
	injectPresetDataIntoChrome,
	persistBulkBookmarkMetadata,
	revertChromeBookmarksTree,
	runBulkSummarize,
	runInBatches,
	setStorageItem,
} from "./store";
import type { Bookmark, Folder, Settings } from "./types";

const PROTECTED_ROOT_IDS = new Set(["0", "1", "2", "3"]);
const SHADOW_FOLDER_NAME = "_AI_Bookmark_Manager_Metadata";
const SHADOW_CHUNK_PREFIX = "__BM_SYNC_CHUNK_";

interface MockNode {
	id: string;
	parentId?: string;
	title: string;
	url?: string;
	children?: MockNode[];
}

interface MockChromeStats {
	getTreeCalls: number;
	createCalls: number;
	updateCalls: number;
	moveCalls: number;
	removeCalls: number;
	removeTreeCalls: number;
	removedTreeIds: string[];
	maxConcurrentOps: number;
	storageGetCounts: Map<string, number>;
	storageSetCounts: Map<string, number>;
	concurrentSameNodeViolations: string[];
}

interface MockChromeEnv {
	chrome: typeof chrome;
	stats: MockChromeStats;
	storage: Record<string, unknown>;
	getNode: (id: string) => MockNode | undefined;
	getAllUserFolders: () => MockNode[];
	getAllUserBookmarks: () => MockNode[];
	seedFolder: (parentId: string, title: string, customId?: string) => MockNode;
	seedBookmark: (
		parentId: string,
		title: string,
		url: string,
		customId?: string,
	) => MockNode;
}

const isShadowSyncNode = (title?: string): boolean =>
	title === SHADOW_FOLDER_NAME ||
	Boolean(title?.startsWith(SHADOW_CHUNK_PREFIX));

function createMockChromeEnv(latencyMs: number): MockChromeEnv {
	let nextId = 100;
	const nodes = new Map<string, MockNode>();

	const root: MockNode = { id: "0", title: "", children: [] };
	const bar: MockNode = {
		id: "1",
		parentId: "0",
		title: "Bookmarks Bar",
		children: [],
	};
	const other: MockNode = {
		id: "2",
		parentId: "0",
		title: "Other Bookmarks",
		children: [],
	};
	const mobile: MockNode = {
		id: "3",
		parentId: "0",
		title: "Mobile Bookmarks",
		children: [],
	};
	root.children = [bar, other, mobile];

	for (const n of [root, bar, other, mobile]) {
		nodes.set(n.id, n);
	}

	const storage: Record<string, unknown> = {};
	const stats: MockChromeStats = {
		getTreeCalls: 0,
		createCalls: 0,
		updateCalls: 0,
		moveCalls: 0,
		removeCalls: 0,
		removeTreeCalls: 0,
		removedTreeIds: [],
		maxConcurrentOps: 0,
		storageGetCounts: new Map<string, number>(),
		storageSetCounts: new Map<string, number>(),
		concurrentSameNodeViolations: [],
	};

	let activeOps = 0;
	const activeNodeMutations = new Set<string>();

	const scheduleIpc = (fn: () => void, trackNodeId?: string) => {
		activeOps += 1;
		if (activeOps > stats.maxConcurrentOps) {
			stats.maxConcurrentOps = activeOps;
		}
		if (trackNodeId) {
			if (activeNodeMutations.has(trackNodeId)) {
				stats.concurrentSameNodeViolations.push(trackNodeId);
			}
			activeNodeMutations.add(trackNodeId);
		}

		const finish = () => {
			try {
				fn();
			} finally {
				if (trackNodeId) {
					activeNodeMutations.delete(trackNodeId);
				}
				activeOps -= 1;
			}
		};

		if (latencyMs > 0) {
			setTimeout(finish, latencyMs);
		} else {
			queueMicrotask(finish);
		}
	};

	const cloneSubtree = (node: MockNode): chrome.bookmarks.BookmarkTreeNode => ({
		id: node.id,
		parentId: node.parentId,
		title: node.title,
		url: node.url,
		syncing: false,
		children: node.children ? node.children.map(cloneSubtree) : undefined,
	});

	const detachFromParent = (node: MockNode) => {
		if (!node.parentId) return;
		const parent = nodes.get(node.parentId);
		if (parent?.children) {
			parent.children = parent.children.filter((c) => c.id !== node.id);
		}
	};

	const deleteSubtree = (node: MockNode) => {
		if (node.children) {
			for (const child of [...node.children]) {
				deleteSubtree(child);
			}
		}
		nodes.delete(node.id);
	};

	const seedFolder = (
		parentId: string,
		title: string,
		customId?: string,
	): MockNode => {
		const id = customId ?? String(nextId++);
		const parent = nodes.get(parentId);
		if (!parent?.children) {
			throw new Error(`Parent folder ${parentId} not found`);
		}
		const folder: MockNode = { id, parentId, title, children: [] };
		parent.children.push(folder);
		nodes.set(id, folder);
		return folder;
	};

	const seedBookmark = (
		parentId: string,
		title: string,
		url: string,
		customId?: string,
	): MockNode => {
		const id = customId ?? String(nextId++);
		const parent = nodes.get(parentId);
		if (!parent?.children) {
			throw new Error(`Parent folder ${parentId} not found`);
		}
		const bookmark: MockNode = { id, parentId, title, url };
		parent.children.push(bookmark);
		nodes.set(id, bookmark);
		return bookmark;
	};

	const mockChrome = {
		runtime: {
			lastError: undefined,
		},
		bookmarks: {
			getTree(cb: (tree: chrome.bookmarks.BookmarkTreeNode[]) => void) {
				scheduleIpc(() => {
					stats.getTreeCalls += 1;
					cb([cloneSubtree(root)]);
				});
			},
			getChildren(
				id: string,
				cb: (children: chrome.bookmarks.BookmarkTreeNode[]) => void,
			) {
				scheduleIpc(() => {
					const node = nodes.get(id);
					cb((node?.children ?? []).map(cloneSubtree));
				});
			},
			search(
				query: { title?: string },
				cb: (results: chrome.bookmarks.BookmarkTreeNode[]) => void,
			) {
				scheduleIpc(() => {
					const matches: chrome.bookmarks.BookmarkTreeNode[] = [];
					for (const node of nodes.values()) {
						if (query.title && node.title === query.title) {
							matches.push(cloneSubtree(node));
						}
					}
					cb(matches);
				});
			},
			create(
				details: chrome.bookmarks.CreateDetails,
				cb?: (result: chrome.bookmarks.BookmarkTreeNode) => void,
			) {
				const isShadow = isShadowSyncNode(details.title);
				scheduleIpc(() => {
					if (!isShadow) {
						stats.createCalls += 1;
					}
					const parentId = details.parentId ?? "1";
					const parent = nodes.get(parentId);
					if (!parent?.children) {
						throw new Error(`Cannot create under missing parent ${parentId}`);
					}
					const id = String(nextId++);
					const node: MockNode = details.url
						? {
								id,
								parentId,
								title: details.title ?? "",
								url: details.url,
							}
						: {
								id,
								parentId,
								title: details.title ?? "",
								children: [],
							};
					parent.children.push(node);
					nodes.set(id, node);
					cb?.(cloneSubtree(node));
				});
			},
			update(
				id: string,
				changes: { title?: string; url?: string },
				cb?: (result: chrome.bookmarks.BookmarkTreeNode) => void,
			) {
				if (PROTECTED_ROOT_IDS.has(id)) {
					throw new Error(`Attempted to update protected root node ${id}`);
				}
				scheduleIpc(() => {
					stats.updateCalls += 1;
					const node = nodes.get(id);
					if (!node) {
						throw new Error(`Cannot update missing node ${id}`);
					}
					if (changes.title !== undefined) {
						node.title = changes.title;
					}
					if (changes.url !== undefined) {
						node.url = changes.url;
					}
					cb?.(cloneSubtree(node));
				}, id);
			},
			move(
				id: string,
				dest: { parentId?: string },
				cb?: (result: chrome.bookmarks.BookmarkTreeNode) => void,
			) {
				if (PROTECTED_ROOT_IDS.has(id)) {
					throw new Error(`Attempted to move protected root node ${id}`);
				}
				scheduleIpc(() => {
					stats.moveCalls += 1;
					const node = nodes.get(id);
					const newParentId = dest.parentId ?? "1";
					const newParent = nodes.get(newParentId);
					if (!node || !newParent?.children) {
						throw new Error(
							`Cannot move node ${id} to missing parent ${newParentId}`,
						);
					}
					detachFromParent(node);
					node.parentId = newParentId;
					newParent.children.push(node);
					cb?.(cloneSubtree(node));
				}, id);
			},
			remove(id: string, cb?: () => void) {
				if (PROTECTED_ROOT_IDS.has(id)) {
					throw new Error(`Attempted to remove protected root node ${id}`);
				}
				scheduleIpc(() => {
					const node = nodes.get(id);
					if (node && !isShadowSyncNode(node.title)) {
						stats.removeCalls += 1;
					}
					if (node) {
						detachFromParent(node);
						nodes.delete(id);
					}
					cb?.();
				}, id);
			},
			removeTree(id: string, cb?: () => void) {
				if (PROTECTED_ROOT_IDS.has(id)) {
					throw new Error(`Attempted to removeTree protected root node ${id}`);
				}
				scheduleIpc(() => {
					stats.removeTreeCalls += 1;
					stats.removedTreeIds.push(id);
					const node = nodes.get(id);
					if (node) {
						detachFromParent(node);
						deleteSubtree(node);
					}
					cb?.();
				}, id);
			},
		},
		storage: {
			local: {
				get(keys: string[], cb: (result: Record<string, unknown>) => void) {
					scheduleIpc(() => {
						const out: Record<string, unknown> = {};
						for (const key of keys) {
							stats.storageGetCounts.set(
								key,
								(stats.storageGetCounts.get(key) ?? 0) + 1,
							);
							if (key in storage) {
								out[key] = storage[key];
							}
						}
						cb(out);
					});
				},
				set(items: Record<string, unknown>, cb?: () => void) {
					scheduleIpc(() => {
						for (const [key, value] of Object.entries(items)) {
							storage[key] = value;
							stats.storageSetCounts.set(
								key,
								(stats.storageSetCounts.get(key) ?? 0) + 1,
							);
						}
						cb?.();
					});
				},
			},
		},
	} as unknown as typeof chrome;

	const getAllUserFolders = (): MockNode[] =>
		Array.from(nodes.values()).filter(
			(n) =>
				!n.url && !PROTECTED_ROOT_IDS.has(n.id) && !isShadowSyncNode(n.title),
		);

	const getAllUserBookmarks = (): MockNode[] =>
		Array.from(nodes.values()).filter(
			(n) => Boolean(n.url) && !isShadowSyncNode(n.title),
		);

	return {
		chrome: mockChrome,
		stats,
		storage,
		getNode: (id: string) => nodes.get(id),
		getAllUserFolders,
		getAllUserBookmarks,
		seedFolder,
		seedBookmark,
	};
}

async function withMockChrome<T>(
	env: MockChromeEnv,
	fn: () => Promise<T>,
): Promise<T> {
	const globalObj = globalThis as { chrome?: typeof chrome };
	const previousChrome = globalObj.chrome;
	globalObj.chrome = env.chrome;
	try {
		return await fn();
	} finally {
		globalObj.chrome = previousChrome;
	}
}

function makeFolder(id: string, overrides: Partial<Folder> = {}): Folder {
	return {
		id,
		parentId: null,
		name: `Folder ${id}`,
		promptContext: `Context ${id}`,
		...overrides,
	};
}

function makeBookmark(id: string, overrides: Partial<Bookmark> = {}): Bookmark {
	return {
		id,
		title: `Bookmark ${id}`,
		url: `https://example.com/${id}`,
		folderId: null,
		tags: [`tag-${id}`],
		summary: `Summary ${id}`,
		dateAdded: 1_700_000_000_000,
		manuallyAssigned: false,
		...overrides,
	};
}

describe("runInBatches", () => {
	it("bounds concurrency to batchSize and preserves result order", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const items = Array.from({ length: 30 }, (_, i) => i);

		const results = await runInBatches(
			items,
			async (n) => {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 2));
				inFlight -= 1;
				return n * 2;
			},
			7,
		);

		assert.equal(maxInFlight, 7);
		assert.deepEqual(
			results,
			items.map((n) => n * 2),
		);
	});
});

describe("revertChromeBookmarksTree", () => {
	it("reduces wall-clock runtime on 500 bookmarks compared to serial execution", async () => {
		const bookmarkCount = 500;
		const folderCount = 20;
		const latencyMs = 2;

		const targetFolders: Folder[] = Array.from(
			{ length: folderCount },
			(_, idx) =>
				makeFolder(`tf-${idx}`, {
					name: `Category ${idx}`,
					parentId: idx >= 10 ? `tf-${idx - 10}` : null,
				}),
		);
		const targetBookmarks: Bookmark[] = Array.from(
			{ length: bookmarkCount },
			(_, idx) =>
				makeBookmark(`tb-${idx}`, {
					title: `Site ${idx}`,
					url: `https://bench.example.com/item/${idx}`,
					folderId: `tf-${idx % folderCount}`,
				}),
		);

		// Baseline: batchSize = 1 (serial IPC round-trips)
		const serialEnv = createMockChromeEnv(latencyMs);
		const serialStart = performance.now();
		await withMockChrome(serialEnv, () =>
			revertChromeBookmarksTree(targetBookmarks, targetFolders, 1),
		);
		const serialMs = performance.now() - serialStart;

		// Optimized: default bounded batching
		const batchedEnv = createMockChromeEnv(latencyMs);
		const batchedStart = performance.now();
		await withMockChrome(batchedEnv, () =>
			revertChromeBookmarksTree(
				targetBookmarks,
				targetFolders,
				CHROME_API_BATCH_SIZE,
			),
		);
		const batchedMs = performance.now() - batchedStart;

		assert.equal(batchedEnv.getAllUserFolders().length, folderCount);
		assert.equal(batchedEnv.getAllUserBookmarks().length, bookmarkCount);
		assert.equal(batchedEnv.stats.concurrentSameNodeViolations.length, 0);
		assert.ok(
			batchedEnv.stats.maxConcurrentOps > 1,
			"Expected batched execution to run multiple IPC calls concurrently",
		);
		assert.ok(
			batchedMs * 5 < serialMs,
			`Expected batched revert (${batchedMs.toFixed(1)}ms) to be at least 5x faster than serial (${serialMs.toFixed(1)}ms)`,
		);
	});

	it("skips chrome.bookmarks.update when title already matches and chrome.bookmarks.move when parent matches", async () => {
		const env = createMockChromeEnv(1);
		const workFolder = env.seedFolder("1", "Work");
		env.seedBookmark(workFolder.id, "Same Title", "https://example.com/same");
		env.seedBookmark(workFolder.id, "Old Title", "https://example.com/rename");
		env.seedBookmark("1", "Move Me", "https://example.com/move");

		const targetFolders = [makeFolder("f-work", { name: "Work" })];
		const targetBookmarks = [
			makeBookmark("b1", {
				title: "Same Title",
				url: "https://example.com/same",
				folderId: "f-work",
			}),
			makeBookmark("b2", {
				title: "New Title",
				url: "https://example.com/rename",
				folderId: "f-work",
			}),
			makeBookmark("b3", {
				title: "Move Me",
				url: "https://example.com/move",
				folderId: "f-work",
			}),
		];

		await withMockChrome(env, () =>
			revertChromeBookmarksTree(targetBookmarks, targetFolders),
		);

		assert.equal(env.stats.updateCalls, 1);
		assert.equal(env.stats.moveCalls, 1);
		assert.equal(env.stats.createCalls, 0);
		assert.equal(env.stats.removeCalls, 0);
	});

	it("handles duplicate URLs safely without mutating the same Chrome node twice", async () => {
		const env = createMockChromeEnv(2);
		const folderA = env.seedFolder("1", "Folder A");
		const folderB = env.seedFolder("1", "Folder B");
		env.seedBookmark("1", "Dup Old 1", "https://dup.example.com");
		env.seedBookmark("1", "Dup Old 2", "https://dup.example.com");
		env.seedBookmark("1", "Extra Stale", "https://extra.example.com");
		env.seedBookmark("1", "Extra Stale 2", "https://extra.example.com");

		const targetFolders = [
			makeFolder("fa", { name: "Folder A" }),
			makeFolder("fb", { name: "Folder B" }),
		];
		const targetBookmarks = [
			makeBookmark("t1", {
				title: "Dup Target 1",
				url: "https://dup.example.com",
				folderId: "fa",
			}),
			makeBookmark("t2", {
				title: "Dup Target 2",
				url: "https://dup.example.com",
				folderId: "fb",
			}),
			makeBookmark("t3", {
				title: "Dup Target 3",
				url: "https://dup.example.com",
				folderId: "fb",
			}),
			makeBookmark("t4", {
				title: "Extra Keep",
				url: "https://extra.example.com",
				folderId: "fa",
			}),
		];

		await withMockChrome(env, () =>
			revertChromeBookmarksTree(targetBookmarks, targetFolders),
		);

		assert.equal(env.stats.concurrentSameNodeViolations.length, 0);
		const finalBookmarks = env.getAllUserBookmarks();
		const dupNodes = finalBookmarks.filter(
			(b) => b.url === "https://dup.example.com",
		);
		const extraNodes = finalBookmarks.filter(
			(b) => b.url === "https://extra.example.com",
		);

		assert.equal(dupNodes.length, 3);
		assert.deepEqual(dupNodes.map((b) => b.title).sort(), [
			"Dup Target 1",
			"Dup Target 2",
			"Dup Target 3",
		]);
		assert.equal(dupNodes.filter((b) => b.parentId === folderA.id).length, 1);
		assert.equal(dupNodes.filter((b) => b.parentId === folderB.id).length, 2);
		assert.equal(extraNodes.length, 1);
		assert.equal(extraNodes[0].title, "Extra Keep");
		assert.equal(env.stats.removeCalls, 1);
	});

	it("preserves nested folders, falls back to Bookmarks Bar on missing/cyclic parents, protects roots, and prunes root-most stale folders", async () => {
		const env = createMockChromeEnv(1);
		const staleParent = env.seedFolder("1", "Stale Root");
		const staleChild = env.seedFolder(staleParent.id, "Stale Child");
		env.seedFolder(staleChild.id, "Stale Grandchild");

		const targetFolders = [
			makeFolder("child", { name: "Child", parentId: "parent" }),
			makeFolder("grandchild", { name: "Grandchild", parentId: "child" }),
			makeFolder("parent", { name: "Parent", parentId: null }),
			makeFolder("orphan", { name: "Orphan", parentId: "non-existent" }),
			makeFolder("cyc-a", { name: "Cycle A", parentId: "cyc-b" }),
			makeFolder("cyc-b", { name: "Cycle B", parentId: "cyc-a" }),
		];
		const targetBookmarks = [
			makeBookmark("bm-deep", {
				title: "Deep Link",
				url: "https://deep.example.com",
				folderId: "grandchild",
			}),
		];

		await withMockChrome(env, () =>
			revertChromeBookmarksTree(targetBookmarks, targetFolders),
		);

		// Protected root nodes remain untouched
		for (const rootId of ["0", "1", "2", "3"]) {
			assert.ok(env.getNode(rootId), `Root node ${rootId} must remain intact`);
		}

		// Stale subtree deleted via single removeTree on root-most stale folder
		assert.deepEqual(env.stats.removedTreeIds, [staleParent.id]);

		// Verify nested hierarchy
		const foldersByName = new Map(
			env.getAllUserFolders().map((f) => [f.title, f]),
		);
		const parentNode = foldersByName.get("Parent");
		const childNode = foldersByName.get("Child");
		const grandchildNode = foldersByName.get("Grandchild");
		const orphanNode = foldersByName.get("Orphan");
		const cycleANode = foldersByName.get("Cycle A");
		const cycleBNode = foldersByName.get("Cycle B");

		assert.ok(parentNode && childNode && grandchildNode);
		assert.equal(parentNode.parentId, "1");
		assert.equal(childNode.parentId, parentNode.id);
		assert.equal(grandchildNode.parentId, childNode.id);

		// Missing and cyclic parents resolved gracefully under "1"
		assert.ok(orphanNode && cycleANode && cycleBNode);
		assert.equal(orphanNode.parentId, "1");
		assert.equal(cycleANode.parentId, "1");
		assert.equal(cycleBNode.parentId, cycleANode.id);

		const deepBm = env.getAllUserBookmarks()[0];
		assert.equal(deepBm.parentId, grandchildNode.id);
	});
});

describe("injectPresetDataIntoChrome", () => {
	it("writes bm_metadata_folders once, batches 500 bookmarks and nested folders, and beats serial runtime", async () => {
		const bookmarkCount = 500;
		const folderCount = 24;
		const latencyMs = 2;

		const presetFolders: Folder[] = Array.from(
			{ length: folderCount },
			(_, idx) =>
				makeFolder(`pf-${idx}`, {
					name: `Preset Folder ${idx}`,
					parentId: idx >= 8 ? `pf-${idx - 8}` : null,
					promptContext: `Prompt ${idx}`,
				}),
		);
		const presetBookmarks: Bookmark[] = Array.from(
			{ length: bookmarkCount },
			(_, idx) =>
				makeBookmark(`pb-${idx}`, {
					title: `Preset Bookmark ${idx}`,
					url: `https://preset.example.com/${idx}`,
					folderId: `pf-${idx % folderCount}`,
				}),
		);

		// Baseline: batchSize = 1
		const serialEnv = createMockChromeEnv(latencyMs);
		const serialStart = performance.now();
		await withMockChrome(serialEnv, () =>
			injectPresetDataIntoChrome("DevPack", presetBookmarks, presetFolders, 1),
		);
		const serialMs = performance.now() - serialStart;

		// Optimized: default bounded batching
		const batchedEnv = createMockChromeEnv(latencyMs);
		const batchedStart = performance.now();
		await withMockChrome(batchedEnv, () =>
			injectPresetDataIntoChrome(
				"DevPack",
				presetBookmarks,
				presetFolders,
				CHROME_API_BATCH_SIZE,
			),
		);
		const batchedMs = performance.now() - batchedStart;

		// Single metadata write per key regardless of folder/bookmark count
		assert.equal(
			batchedEnv.stats.storageSetCounts.get("bm_metadata_folders"),
			1,
		);
		assert.equal(
			batchedEnv.stats.storageSetCounts.get("bm_metadata_bookmarks"),
			1,
		);

		// Verify preset root + all nested folders + all bookmarks exist
		const userFolders = batchedEnv.getAllUserFolders();
		const userBookmarks = batchedEnv.getAllUserBookmarks();
		assert.equal(userFolders.length, folderCount + 1);
		assert.equal(userBookmarks.length, bookmarkCount);

		const presetRoot = userFolders.find((f) => f.title === "Preset: DevPack");
		assert.ok(presetRoot);
		assert.equal(presetRoot.parentId, "1");

		const folderMeta = batchedEnv.storage.bm_metadata_folders as Record<
			string,
			{ promptContext?: string }
		>;
		assert.equal(Object.keys(folderMeta).length, folderCount);

		const bookmarkMeta = batchedEnv.storage.bm_metadata_bookmarks as Record<
			string,
			{ tags?: string[]; summary?: string }
		>;
		assert.equal(Object.keys(bookmarkMeta).length, bookmarkCount);

		assert.ok(
			batchedMs * 5 < serialMs,
			`Expected batched preset injection (${batchedMs.toFixed(1)}ms) to be at least 5x faster than serial (${serialMs.toFixed(1)}ms)`,
		);
	});
});

describe("setStorageItem", () => {
	it("persists bm_settings without reading metadata or calling saveToShadowFolder", async () => {
		const env = createMockChromeEnv(0);
		env.storage.bm_metadata_bookmarks = {
			"10": { tags: ["dev"], summary: "Example" },
		};
		env.storage.bm_metadata_folders = {
			"20": { promptContext: "Work bookmarks" },
		};

		const shadowCalls: Array<{
			bookmarks: Record<string, BookmarkMetaItem>;
			folders: Record<string, FolderMetaItem>;
		}> = [];
		const spySyncShadow = async (
			bmsMeta: Record<string, BookmarkMetaItem>,
			folsMeta: Record<string, FolderMetaItem>,
		): Promise<boolean> => {
			shadowCalls.push({ bookmarks: bmsMeta, folders: folsMeta });
			return true;
		};

		const settingsPayload = {
			darkMode: true,
			temperature: 0.4,
			systemPrompt: "Updated prompt",
		};

		await withMockChrome(env, () =>
			setStorageItem("bm_settings", settingsPayload, spySyncShadow),
		);

		assert.deepEqual(env.storage.bm_settings, settingsPayload);
		assert.equal(env.stats.storageSetCounts.get("bm_settings"), 1);
		assert.equal(
			env.stats.storageGetCounts.get("bm_metadata_bookmarks"),
			undefined,
		);
		assert.equal(
			env.stats.storageGetCounts.get("bm_metadata_folders"),
			undefined,
		);
		assert.equal(shadowCalls.length, 0);
		assert.equal(env.stats.createCalls, 0);
		assert.equal(env.stats.removeCalls, 0);
	});

	it("triggers zero chrome.bookmarks mutations in .ai_bookmark_metadata on bm_settings write with a 2,000-bookmark fixture", async () => {
		// Cancel any leftover debounced shadow-save timer scheduled by earlier tests
		await saveToShadowFolder({}, {}, undefined, true);
		invalidateMetadataFolderCache();
		const env = createMockChromeEnv(0);

		const bookmarksMeta: Record<string, BookmarkMetaItem> = {};
		for (let i = 0; i < 2000; i += 1) {
			bookmarksMeta[`bm-${i}`] = {
				tags: [`tag-${i % 20}`, `category-${i % 10}`],
				summary: `Summary for bookmark ${i} describing engineering docs and architecture notes for testing shadow folder chunking.`,
				manuallyAssigned: i % 2 === 0,
			};
		}
		const foldersMeta: Record<string, FolderMetaItem> = {
			"10": { promptContext: "Engineering resources" },
		};
		env.storage.bm_metadata_bookmarks = bookmarksMeta;
		env.storage.bm_metadata_folders = foldersMeta;

		const shadowFolder = env.seedFolder("2", METADATA_FOLDER_NAME);
		const chunks = chunkPayload({
			version: 1,
			updatedAt: Date.now(),
			bookmarks: bookmarksMeta,
			folders: foldersMeta,
		});
		assert.ok(
			chunks.length >= 100,
			`Expected large chunk count for 2,000 bookmarks, got ${chunks.length}`,
		);
		for (let i = 0; i < chunks.length; i += 1) {
			env.seedBookmark(
				shadowFolder.id,
				`${CHUNK_PREFIX}${i}_${chunks.length}:::${chunks[i]}`,
				`${DUMMY_URL_PREFIX}${i}`,
			);
		}

		await withMockChrome(env, async () => {
			await setStorageItem("bm_settings", { darkMode: true, temperature: 0.5 });
			// Wait past saveToShadowFolder's 800ms debounce window to confirm no deferred sync fires
			await new Promise((resolve) => setTimeout(resolve, 900));
		});

		assert.deepEqual(env.storage.bm_settings, {
			darkMode: true,
			temperature: 0.5,
		});
		assert.equal(env.stats.removeCalls, 0);
		assert.equal(env.stats.createCalls, 0);
		assert.equal(
			env.stats.storageGetCounts.get("bm_metadata_bookmarks"),
			undefined,
		);
		assert.equal(
			env.stats.storageGetCounts.get("bm_metadata_folders"),
			undefined,
		);
	});

	it("calls saveToShadowFolder with both metadata maps on bm_metadata_bookmarks write", async () => {
		const env = createMockChromeEnv(0);
		const existingFoldersMeta: Record<string, FolderMetaItem> = {
			"20": { promptContext: "Reading list" },
		};
		env.storage.bm_metadata_folders = existingFoldersMeta;

		const updatedBookmarksMeta: Record<string, BookmarkMetaItem> = {
			"10": { tags: ["ai", "docs"], summary: "AI reference" },
		};

		const shadowCalls: Array<{
			bookmarks: Record<string, BookmarkMetaItem>;
			folders: Record<string, FolderMetaItem>;
		}> = [];
		const spySyncShadow = async (
			bmsMeta: Record<string, BookmarkMetaItem>,
			folsMeta: Record<string, FolderMetaItem>,
		): Promise<boolean> => {
			shadowCalls.push({ bookmarks: bmsMeta, folders: folsMeta });
			return true;
		};

		await withMockChrome(env, () =>
			setStorageItem(
				"bm_metadata_bookmarks",
				updatedBookmarksMeta,
				spySyncShadow,
			),
		);

		assert.deepEqual(env.storage.bm_metadata_bookmarks, updatedBookmarksMeta);
		assert.equal(shadowCalls.length, 1);
		assert.deepEqual(shadowCalls[0].bookmarks, updatedBookmarksMeta);
		assert.deepEqual(shadowCalls[0].folders, existingFoldersMeta);
	});

	it("calls saveToShadowFolder with both metadata maps on bm_metadata_folders write", async () => {
		const env = createMockChromeEnv(0);
		const existingBookmarksMeta: Record<string, BookmarkMetaItem> = {
			"10": { tags: ["tools"], summary: "Utility site" },
		};
		env.storage.bm_metadata_bookmarks = existingBookmarksMeta;

		const updatedFoldersMeta: Record<string, FolderMetaItem> = {
			"20": { promptContext: "Updated folder prompt" },
		};

		const shadowCalls: Array<{
			bookmarks: Record<string, BookmarkMetaItem>;
			folders: Record<string, FolderMetaItem>;
		}> = [];
		const spySyncShadow = async (
			bmsMeta: Record<string, BookmarkMetaItem>,
			folsMeta: Record<string, FolderMetaItem>,
		): Promise<boolean> => {
			shadowCalls.push({ bookmarks: bmsMeta, folders: folsMeta });
			return true;
		};

		await withMockChrome(env, () =>
			setStorageItem("bm_metadata_folders", updatedFoldersMeta, spySyncShadow),
		);

		assert.deepEqual(env.storage.bm_metadata_folders, updatedFoldersMeta);
		assert.equal(shadowCalls.length, 1);
		assert.deepEqual(shadowCalls[0].bookmarks, existingBookmarksMeta);
		assert.deepEqual(shadowCalls[0].folders, updatedFoldersMeta);
	});
});

function createTestSettings(): Settings {
	return {
		provider: "gemini",
		model: "gemini-3.5-flash",
		customUrl: "",
		apiKey: "",
		systemPrompt: "Test prompt",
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
}

function createTestBookmark(
	id: string,
	overrides: Partial<Bookmark> = {},
): Bookmark {
	return {
		id,
		title: `Bookmark ${id}`,
		url: `https://example.com/${id}`,
		folderId: "1",
		tags: [],
		summary: "",
		dateAdded: 1700000000000,
		...overrides,
	};
}

describe("persistBulkBookmarkMetadata and runBulkSummarize", () => {
	it("writes bm_metadata_bookmarks once, makes zero getTree calls, commits one history entry, and updates state per batch of 3", async () => {
		const env = createMockChromeEnv(0);
		const folders: Folder[] = [
			{ id: "1", parentId: null, name: "Bookmarks Bar", promptContext: "" },
		];
		const initialBookmarks: Bookmark[] = [
			createTestBookmark("bm-1", {
				manuallyAssigned: true,
				ignoredDead: false,
			}),
			createTestBookmark("bm-2"),
			createTestBookmark("bm-3"),
			createTestBookmark("bm-4"),
			createTestBookmark("bm-5"),
			createTestBookmark("bm-6", { summary: "Already summarized" }),
			createTestBookmark("bm-7", { url: "chrome://extensions" }),
		];

		env.storage.bm_metadata_bookmarks = {
			"bm-1": {
				tags: ["existing"],
				summary: "",
				manuallyAssigned: true,
				ignoredDead: true,
				aiFailed: true,
				aiError: "prior error",
			},
			"bm-untouched": {
				tags: ["keep"],
				summary: "Keep me",
				manuallyAssigned: true,
			},
		};
		env.storage.bm_metadata_folders = {
			"1": { promptContext: "Root context" },
		};

		const shadowCalls: Array<{
			bookmarks: Record<string, BookmarkMetaItem>;
			folders: Record<string, FolderMetaItem>;
		}> = [];
		const spySyncShadow = async (
			bmsMeta: Record<string, BookmarkMetaItem>,
			folsMeta: Record<string, FolderMetaItem>,
		): Promise<boolean> => {
			shadowCalls.push({ bookmarks: bmsMeta, folders: folsMeta });
			return true;
		};

		let stateBookmarks = initialBookmarks;
		const batchAppliedCounts: number[] = [];
		const progressUpdates: Array<{ done: number; total: number }> = [];
		const historyCommits: Array<{
			description: string;
			beforeCount: number;
			afterSummarizedCount: number;
		}> = [];

		let inFlight = 0;
		let maxInFlight = 0;

		await withMockChrome(env, async () => {
			await runBulkSummarize({
				mode: "unsummarized",
				bookmarks: stateBookmarks,
				folders,
				settings: createTestSettings(),
				isAborted: () => false,
				getLatestBookmarks: () => stateBookmarks,
				getLatestFolders: () => folders,
				summarize: async (bm) => {
					inFlight += 1;
					maxInFlight = Math.max(maxInFlight, inFlight);
					await new Promise((resolve) => setTimeout(resolve, 5));
					inFlight -= 1;
					return {
						summary: `Summary for ${bm.id}`,
						tags: ["ai", bm.id, "ai"],
					};
				},
				onProgress: (progress) => {
					progressUpdates.push(progress);
				},
				onBatchApplied: (nextBookmarks, batchUpdates) => {
					stateBookmarks = nextBookmarks;
					batchAppliedCounts.push(batchUpdates.size);
				},
				onHistoryCommit: (description, beforeBms, _beforeFols, afterBms) => {
					historyCommits.push({
						description,
						beforeCount: beforeBms.length,
						afterSummarizedCount: afterBms.filter((b) => b.summary !== "")
							.length,
					});
				},
				persistMetadata: (updates) =>
					persistBulkBookmarkMetadata(updates, spySyncShadow),
			});
		});

		// Exactly 1 read + 1 write of bm_metadata_bookmarks, 0 tree reloads, 1 shadow sync
		assert.equal(env.stats.storageGetCounts.get("bm_metadata_bookmarks"), 1);
		assert.equal(env.stats.storageSetCounts.get("bm_metadata_bookmarks"), 1);
		assert.equal(env.stats.getTreeCalls, 0);
		assert.equal(shadowCalls.length, 1);

		// Batch concurrency of 3 across 5 targets (3 + 2)
		assert.equal(maxInFlight, 3);
		assert.deepEqual(batchAppliedCounts, [3, 2]);
		assert.deepEqual(progressUpdates[0], { done: 0, total: 5 });
		assert.deepEqual(progressUpdates.at(-1), { done: 5, total: 5 });

		// Exactly 1 history commit
		assert.equal(historyCommits.length, 1);
		assert.equal(historyCommits[0].description, "Bulk summarized 5 bookmarks");
		assert.equal(historyCommits[0].afterSummarizedCount, 6);

		// Preserves existing metadata fields and untouched entries
		const persistedMeta = env.storage.bm_metadata_bookmarks as Record<
			string,
			BookmarkMetaItem
		>;
		assert.deepEqual(persistedMeta["bm-1"], {
			tags: ["ai", "bm-1"],
			summary: "Summary for bm-1",
			manuallyAssigned: true,
			ignoredDead: true,
			aiFailed: true,
			aiError: "prior error",
		});
		assert.deepEqual(persistedMeta["bm-5"], {
			tags: ["ai", "bm-5"],
			summary: "Summary for bm-5",
		});
		assert.deepEqual(persistedMeta["bm-untouched"], {
			tags: ["keep"],
			summary: "Keep me",
			manuallyAssigned: true,
		});
		// Already summarized and chrome:// bookmarks were not modified
		assert.equal(persistedMeta["bm-6"], undefined);
		assert.equal(persistedMeta["bm-7"], undefined);
	});

	it("records failsafe summary and preserves sibling updates and metadata fields when one bookmark fails", async () => {
		const env = createMockChromeEnv(0);
		const folders: Folder[] = [
			{ id: "1", parentId: null, name: "Bookmarks Bar", promptContext: "" },
		];
		const initialBookmarks: Bookmark[] = [
			createTestBookmark("bm-ok-1"),
			createTestBookmark("bm-fail", {
				manuallyAssigned: true,
				ignoredDead: true,
				aiFailed: true,
				aiError: "previous error",
			}),
			createTestBookmark("bm-ok-2"),
		];
		env.storage.bm_metadata_bookmarks = {
			"bm-fail": {
				tags: ["old"],
				summary: "",
				manuallyAssigned: true,
				ignoredDead: true,
				aiFailed: true,
				aiError: "previous error",
			},
		};

		let stateBookmarks = initialBookmarks;
		const spySyncShadow = async () => true;

		await withMockChrome(env, async () => {
			await runBulkSummarize({
				mode: "unsummarized",
				bookmarks: stateBookmarks,
				folders,
				settings: createTestSettings(),
				isAborted: () => false,
				getLatestBookmarks: () => stateBookmarks,
				summarize: async (bm) => {
					if (bm.id === "bm-fail") {
						throw new Error("API failed with Bearer sk-1234567890abcdefghij");
					}
					return { summary: `Good summary for ${bm.id}`, tags: ["tech"] };
				},
				onBatchApplied: (nextBookmarks) => {
					stateBookmarks = nextBookmarks;
				},
				persistMetadata: (updates) =>
					persistBulkBookmarkMetadata(updates, spySyncShadow),
			});
		});

		assert.equal(env.stats.storageSetCounts.get("bm_metadata_bookmarks"), 1);
		assert.equal(env.stats.getTreeCalls, 0);

		const persistedMeta = env.storage.bm_metadata_bookmarks as Record<
			string,
			BookmarkMetaItem
		>;
		assert.deepEqual(persistedMeta["bm-ok-1"], {
			summary: "Good summary for bm-ok-1",
			tags: ["tech"],
		});
		assert.deepEqual(persistedMeta["bm-ok-2"], {
			summary: "Good summary for bm-ok-2",
			tags: ["tech"],
		});
		assert.ok(
			persistedMeta["bm-fail"].summary?.startsWith(
				"Failsafe Summary for Bookmark bm-fail: expert reference. (Error:",
			),
		);
		assert.ok(
			!persistedMeta["bm-fail"].summary?.includes("sk-1234567890abcdefghij"),
			"Secret token must be redacted from failsafe error summary",
		);
		assert.deepEqual(persistedMeta["bm-fail"].tags, ["failsafe", "ai"]);
		assert.equal(persistedMeta["bm-fail"].manuallyAssigned, true);
		assert.equal(persistedMeta["bm-fail"].ignoredDead, true);
		assert.equal(persistedMeta["bm-fail"].aiFailed, true);
		assert.equal(persistedMeta["bm-fail"].aiError, "previous error");

		// In-memory state also preserves flags
		const failedStateBm = stateBookmarks.find((b) => b.id === "bm-fail");
		assert.equal(failedStateBm?.manuallyAssigned, true);
		assert.equal(failedStateBm?.ignoredDead, true);
		assert.equal(failedStateBm?.aiFailed, true);
		assert.equal(failedStateBm?.aiError, "previous error");
	});

	it("persists partial progress on cancel and skips writes when canceled before any completion", async () => {
		const env = createMockChromeEnv(0);
		const folders: Folder[] = [
			{ id: "1", parentId: null, name: "Bookmarks Bar", promptContext: "" },
		];
		const bookmarks: Bookmark[] = [
			createTestBookmark("bm-1"),
			createTestBookmark("bm-2"),
			createTestBookmark("bm-3"),
			createTestBookmark("bm-4"),
			createTestBookmark("bm-5"),
			createTestBookmark("bm-6"),
		];
		const spySyncShadow = async () => true;

		// Case 1: Cancel after first batch completes (3 of 6)
		let aborted = false;
		let historyCount = 0;
		await withMockChrome(env, async () => {
			const result = await runBulkSummarize({
				mode: "unsummarized",
				bookmarks,
				folders,
				settings: createTestSettings(),
				isAborted: () => aborted,
				summarize: async (bm) => ({
					summary: `Summary ${bm.id}`,
					tags: ["batch"],
				}),
				onBatchApplied: () => {
					// Cancel immediately after first batch completes
					aborted = true;
				},
				onHistoryCommit: () => {
					historyCount += 1;
				},
				persistMetadata: (updates) =>
					persistBulkBookmarkMetadata(updates, spySyncShadow),
			});
			assert.equal(result.updatedCount, 3);
		});

		assert.equal(env.stats.storageSetCounts.get("bm_metadata_bookmarks"), 1);
		assert.equal(env.stats.getTreeCalls, 0);
		assert.equal(historyCount, 1);
		const persisted = env.storage.bm_metadata_bookmarks as Record<
			string,
			BookmarkMetaItem
		>;
		assert.deepEqual(Object.keys(persisted).sort(), ["bm-1", "bm-2", "bm-3"]);

		// Case 2: Already aborted before any bookmark completes -> zero writes, zero history
		const envEmpty = createMockChromeEnv(0);
		let emptyHistoryCount = 0;
		await withMockChrome(envEmpty, async () => {
			const result = await runBulkSummarize({
				mode: "unsummarized",
				bookmarks,
				folders,
				settings: createTestSettings(),
				isAborted: () => true,
				summarize: async () => {
					throw new Error("Should not be called when aborted");
				},
				onHistoryCommit: () => {
					emptyHistoryCount += 1;
				},
				persistMetadata: (updates) =>
					persistBulkBookmarkMetadata(updates, spySyncShadow),
			});
			assert.equal(result.updatedCount, 0);
		});

		assert.equal(
			envEmpty.stats.storageGetCounts.get("bm_metadata_bookmarks"),
			undefined,
		);
		assert.equal(
			envEmpty.stats.storageSetCounts.get("bm_metadata_bookmarks"),
			undefined,
		);
		assert.equal(emptyHistoryCount, 0);
	});

	it("persists completed bookmarks in finally even if an unexpected error interrupts the run", async () => {
		const env = createMockChromeEnv(0);
		const folders: Folder[] = [
			{ id: "1", parentId: null, name: "Bookmarks Bar", promptContext: "" },
		];
		const bookmarks: Bookmark[] = [
			createTestBookmark("bm-1"),
			createTestBookmark("bm-2"),
			createTestBookmark("bm-3"),
			createTestBookmark("bm-4"),
		];
		const spySyncShadow = async () => true;
		let batchNumber = 0;
		let historyCommits = 0;

		await withMockChrome(env, async () => {
			await assert.rejects(
				() =>
					runBulkSummarize({
						mode: "unsummarized",
						bookmarks,
						folders,
						settings: createTestSettings(),
						isAborted: () => false,
						summarize: async (bm) => ({
							summary: `Summary ${bm.id}`,
							tags: ["ok"],
						}),
						onBatchApplied: () => {
							batchNumber += 1;
							if (batchNumber === 1) {
								throw new Error("Unexpected UI state error");
							}
						},
						onHistoryCommit: () => {
							historyCommits += 1;
						},
						persistMetadata: (updates) =>
							persistBulkBookmarkMetadata(updates, spySyncShadow),
					}),
				/Unexpected UI state error/,
			);
		});

		assert.equal(env.stats.storageSetCounts.get("bm_metadata_bookmarks"), 1);
		assert.equal(historyCommits, 1);
		const persisted = env.storage.bm_metadata_bookmarks as Record<
			string,
			BookmarkMetaItem
		>;
		assert.deepEqual(Object.keys(persisted).sort(), ["bm-1", "bm-2", "bm-3"]);
	});

	it("persistBulkBookmarkMetadata is a no-op for an empty update map", async () => {
		const env = createMockChromeEnv(0);
		const emptyUpdates = new Map<string, BulkBookmarkMetadataUpdate>();
		await withMockChrome(env, () =>
			persistBulkBookmarkMetadata(emptyUpdates, async () => true),
		);
		assert.equal(
			env.stats.storageGetCounts.get("bm_metadata_bookmarks"),
			undefined,
		);
		assert.equal(
			env.stats.storageSetCounts.get("bm_metadata_bookmarks"),
			undefined,
		);
	});
});

describe("computeBatchBookmarkUpdates", () => {
	it("produces no Chrome updates or moves for unchanged bookmarks while persisting metadata", () => {
		const prev = [
			makeBookmark("1", {
				title: "Docs",
				url: "https://docs.example.com",
				folderId: "f-1",
				tags: ["docs"],
				summary: "Documentation",
				manuallyAssigned: true,
				ignoredDead: false,
			}),
		];
		const next = [{ ...prev[0] }];

		const result = computeBatchBookmarkUpdates(prev, next, {});

		assert.deepEqual(result.updates, []);
		assert.deepEqual(result.moves, []);
		assert.deepEqual(result.operations, []);
		assert.deepEqual(result.meta, {
			"1": {
				tags: ["docs"],
				summary: "Documentation",
				manuallyAssigned: true,
				ignoredDead: false,
			},
		});
	});

	it("collects title/URL updates and folder moves in exact per-bookmark order with safeParentId normalization", () => {
		const prev = [
			makeBookmark("1", {
				title: "Old Title",
				url: "https://example.com/1",
				folderId: "f-1",
			}),
			makeBookmark("2", {
				title: "Same Title",
				url: "https://example.com/2",
				folderId: "f-1",
			}),
			makeBookmark("3", {
				title: "Move to Bar",
				url: "https://example.com/3",
				folderId: "f-1",
			}),
		];
		const next = [
			{
				...prev[0],
				title: "New Title",
				folderId: "f-2",
			},
			{
				...prev[1],
				url: "https://example.com/2-updated",
			},
			{
				...prev[2],
				folderId: null,
			},
		];

		const result = computeBatchBookmarkUpdates(prev, next, null);

		assert.deepEqual(result.updates, [
			{ id: "1", title: "New Title", url: "https://example.com/1" },
			{ id: "2", title: "Same Title", url: "https://example.com/2-updated" },
		]);
		assert.deepEqual(result.moves, [
			{ id: "1", parentId: "f-2" },
			{ id: "3", parentId: "1" },
		]);
		assert.deepEqual(result.operations, [
			{
				type: "update",
				id: "1",
				title: "New Title",
				url: "https://example.com/1",
			},
			{ type: "move", id: "1", parentId: "f-2" },
			{
				type: "update",
				id: "2",
				title: "Same Title",
				url: "https://example.com/2-updated",
			},
			{ type: "move", id: "3", parentId: "1" },
		]);
	});

	it("skips unknown bookmark IDs that are not present in prevBookmarks", () => {
		const prev = [makeBookmark("1", { folderId: "f-1" })];
		const next = [
			makeBookmark("missing", {
				title: "Ghost",
				url: "https://ghost.example.com",
				folderId: "f-2",
			}),
		];

		const result = computeBatchBookmarkUpdates(prev, next, {
			existing: {
				tags: ["keep"],
				summary: "Keep me",
				manuallyAssigned: true,
				ignoredDead: false,
			},
		});

		assert.deepEqual(result.updates, []);
		assert.deepEqual(result.moves, []);
		assert.deepEqual(result.operations, []);
		assert.equal(result.meta.missing, undefined);
		assert.deepEqual(result.meta.existing, {
			tags: ["keep"],
			summary: "Keep me",
			manuallyAssigned: true,
			ignoredDead: false,
		});
	});

	it("keeps the first entry when prevBookmarks contains duplicate IDs", () => {
		const prev = [
			makeBookmark("dup", {
				title: "First Title",
				url: "https://first.example.com",
				folderId: "f-first",
			}),
			makeBookmark("dup", {
				title: "Second Title",
				url: "https://second.example.com",
				folderId: "f-second",
			}),
		];
		const next = [
			makeBookmark("dup", {
				title: "First Title",
				url: "https://first.example.com",
				folderId: "f-first",
			}),
		];

		const result = computeBatchBookmarkUpdates(prev, next, {});

		// Matches first entry -> no update or move should be emitted
		assert.deepEqual(result.updates, []);
		assert.deepEqual(result.moves, []);
		assert.deepEqual(result.operations, []);
	});

	it("preserves existing manuallyAssigned and ignoredDead metadata when undefined and does not mutate input meta", () => {
		const prev = [
			makeBookmark("1", {
				manuallyAssigned: undefined,
				ignoredDead: undefined,
			}),
			makeBookmark("2", {
				manuallyAssigned: true,
				ignoredDead: true,
			}),
			makeBookmark("3", {
				manuallyAssigned: undefined,
				ignoredDead: undefined,
			}),
		];
		const next = [
			{
				...prev[0],
				tags: ["updated"],
				summary: "Updated summary",
				manuallyAssigned: undefined,
				ignoredDead: undefined,
			},
			{
				...prev[1],
				manuallyAssigned: false,
				ignoredDead: false,
			},
			{
				...prev[2],
				manuallyAssigned: undefined,
				ignoredDead: undefined,
			},
		];
		const inputMeta: Record<string, BookmarkMetaItem> = {
			"1": {
				tags: ["old"],
				summary: "Old",
				manuallyAssigned: true,
				ignoredDead: true,
			},
			"2": {
				tags: ["old-2"],
				summary: "Old 2",
				manuallyAssigned: true,
				ignoredDead: true,
			},
		};
		const inputMetaSnapshot = structuredClone(inputMeta);

		const result = computeBatchBookmarkUpdates(prev, next, inputMeta);

		assert.deepEqual(inputMeta, inputMetaSnapshot);
		assert.deepEqual(result.meta["1"], {
			tags: ["updated"],
			summary: "Updated summary",
			manuallyAssigned: true,
			ignoredDead: true,
		});
		assert.deepEqual(result.meta["2"], {
			tags: ["tag-2"],
			summary: "Summary 2",
			manuallyAssigned: false,
			ignoredDead: false,
		});
		assert.deepEqual(result.meta["3"], {
			tags: ["tag-3"],
			summary: "Summary 3",
			manuallyAssigned: false,
			ignoredDead: false,
		});
	});

	it("scales linearly on 10,000 bookmarks with 10 changes", () => {
		const total = 10_000;
		const changedIndices = new Set([
			0, 1111, 2222, 3333, 4444, 5555, 6666, 7777, 8888, 9999,
		]);
		const prev: Bookmark[] = Array.from({ length: total }, (_, idx) =>
			makeBookmark(`bm-${idx}`, {
				title: `Title ${idx}`,
				url: `https://example.com/${idx}`,
				folderId: `folder-${idx % 20}`,
			}),
		);
		const next: Bookmark[] = prev.map((bm, idx) =>
			changedIndices.has(idx)
				? {
						...bm,
						title: `${bm.title} (edited)`,
						folderId: "folder-target",
					}
				: bm,
		);

		const start = performance.now();
		const result = computeBatchBookmarkUpdates(prev, next, {});
		const elapsedMs = performance.now() - start;

		assert.equal(result.updates.length, changedIndices.size);
		assert.equal(result.moves.length, changedIndices.size);
		assert.equal(result.operations.length, changedIndices.size * 2);
		assert.equal(Object.keys(result.meta).length, total);
		assert.ok(
			elapsedMs < 200,
			`Expected computeBatchBookmarkUpdates on ${total} bookmarks to finish in <200ms, took ${elapsedMs.toFixed(2)}ms`,
		);
	});
});
