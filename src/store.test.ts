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
	CHROME_API_BATCH_SIZE,
	injectPresetDataIntoChrome,
	revertChromeBookmarksTree,
	runInBatches,
	setStorageItem,
} from "./store";
import type { Bookmark, Folder } from "./types";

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
