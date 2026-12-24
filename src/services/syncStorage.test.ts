import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { triggerBackgroundAutoOrganize } from "../background";
import {
	type BookmarkMetaItem,
	CHUNK_PREFIX,
	chunkPayload,
	DUMMY_URL_PREFIX,
	type FolderMetaItem,
	invalidateMetadataFolderCache,
	loadFromShadowFolder,
	METADATA_FOLDER_NAME,
	saveToShadowFolder,
} from "./syncStorage";

interface MockNode {
	id: string;
	parentId?: string;
	title: string;
	url?: string;
	children?: MockNode[];
}

interface MockStats {
	shadowGetChildrenCalls: number;
	shadowRemoveCalls: number;
	shadowCreateCalls: number;
	moveCalls: number;
	moveTimestamps: number[];
	firstShadowMutationAt: number | null;
}

interface MockChromeEnv {
	chrome: typeof chrome;
	stats: MockStats;
	storage: Record<string, unknown>;
	getNode: (id: string) => MockNode | undefined;
	seedFolder: (parentId: string, title: string, customId?: string) => MockNode;
	seedBookmark: (
		parentId: string,
		title: string,
		url: string,
		customId?: string,
	) => MockNode;
}

function createMockChromeEnv(): MockChromeEnv {
	let nextId = 500;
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
	for (const node of [root, bar, other, mobile]) {
		nodes.set(node.id, node);
	}

	const storage: Record<string, unknown> = {};
	const stats: MockStats = {
		shadowGetChildrenCalls: 0,
		shadowRemoveCalls: 0,
		shadowCreateCalls: 0,
		moveCalls: 0,
		moveTimestamps: [],
		firstShadowMutationAt: null,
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

	const isShadowChunkTitle = (title?: string): boolean =>
		Boolean(title?.startsWith(CHUNK_PREFIX));

	const recordShadowMutation = () => {
		if (stats.firstShadowMutationAt === null) {
			stats.firstShadowMutationAt = Date.now();
		}
	};

	const mockChrome = {
		runtime: {
			lastError: undefined,
		},
		bookmarks: {
			get(
				id: string,
				cb: (results: chrome.bookmarks.BookmarkTreeNode[]) => void,
			) {
				queueMicrotask(() => {
					const node = nodes.get(id);
					cb(node ? [cloneSubtree(node)] : []);
				});
			},
			getTree(cb: (tree: chrome.bookmarks.BookmarkTreeNode[]) => void) {
				queueMicrotask(() => {
					cb([cloneSubtree(root)]);
				});
			},
			getChildren(
				id: string,
				cb: (children: chrome.bookmarks.BookmarkTreeNode[]) => void,
			) {
				queueMicrotask(() => {
					const node = nodes.get(id);
					if (node?.title === METADATA_FOLDER_NAME) {
						stats.shadowGetChildrenCalls += 1;
					}
					cb((node?.children ?? []).map(cloneSubtree));
				});
			},
			create(
				details: chrome.bookmarks.CreateDetails,
				cb?: (result: chrome.bookmarks.BookmarkTreeNode) => void,
			) {
				queueMicrotask(() => {
					const parentId = details.parentId ?? "1";
					const parent = nodes.get(parentId);
					if (!parent?.children) {
						throw new Error(`Parent ${parentId} not found`);
					}
					const id = String(nextId++);
					const node: MockNode = {
						id,
						parentId,
						title: details.title ?? "",
						url: details.url,
						children: details.url ? undefined : [],
					};
					parent.children.push(node);
					nodes.set(id, node);
					if (isShadowChunkTitle(details.title)) {
						stats.shadowCreateCalls += 1;
						recordShadowMutation();
					}
					cb?.(cloneSubtree(node));
				});
			},
			remove(id: string, cb?: () => void) {
				queueMicrotask(() => {
					const node = nodes.get(id);
					if (node) {
						if (isShadowChunkTitle(node.title)) {
							stats.shadowRemoveCalls += 1;
							recordShadowMutation();
						}
						detachFromParent(node);
						nodes.delete(id);
					}
					cb?.();
				});
			},
			move(
				id: string,
				destination: { parentId?: string },
				cb?: (result: chrome.bookmarks.BookmarkTreeNode) => void,
			) {
				queueMicrotask(() => {
					const node = nodes.get(id);
					if (!node) {
						throw new Error(`Node ${id} not found`);
					}
					if (destination.parentId) {
						const newParent = nodes.get(destination.parentId);
						if (!newParent?.children) {
							throw new Error(
								`Destination parent ${destination.parentId} not found`,
							);
						}
						detachFromParent(node);
						node.parentId = destination.parentId;
						newParent.children.push(node);
					}
					stats.moveCalls += 1;
					stats.moveTimestamps.push(Date.now());
					cb?.(cloneSubtree(node));
				});
			},
		},
		storage: {
			local: {
				get(
					keys: string | string[],
					cb?: (result: Record<string, unknown>) => void,
				) {
					const keyList = Array.isArray(keys) ? keys : [keys];
					const result: Record<string, unknown> = {};
					for (const key of keyList) {
						if (key in storage) {
							result[key] = storage[key];
						}
					}
					if (cb) {
						queueMicrotask(() => cb(result));
						return;
					}
					return Promise.resolve(result);
				},
				set(items: Record<string, unknown>, cb?: () => void) {
					Object.assign(storage, items);
					if (cb) {
						queueMicrotask(() => cb());
						return;
					}
					return Promise.resolve();
				},
			},
		},
		action: {
			setBadgeText() {},
			setBadgeBackgroundColor() {},
			setTitle() {},
		},
	} as unknown as typeof chrome;

	return {
		chrome: mockChrome,
		stats,
		storage,
		getNode: (id: string) => nodes.get(id),
		seedFolder,
		seedBookmark,
	};
}

async function withMockChrome<T>(
	env: MockChromeEnv,
	fn: () => Promise<T>,
): Promise<T> {
	const g = globalThis as typeof globalThis & { chrome?: typeof chrome };
	const prevChrome = g.chrome;
	g.chrome = env.chrome;
	invalidateMetadataFolderCache();
	try {
		return await fn();
	} finally {
		invalidateMetadataFolderCache();
		if (prevChrome === undefined) {
			delete g.chrome;
		} else {
			g.chrome = prevChrome;
		}
	}
}

async function withMockFetch<T>(
	mockFetch: typeof fetch,
	fn: () => Promise<T>,
): Promise<T> {
	const prevFetch = globalThis.fetch;
	globalThis.fetch = mockFetch;
	try {
		return await fn();
	} finally {
		globalThis.fetch = prevFetch;
	}
}

function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	label: string,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
		}, timeoutMs);
		promise.then(
			(val) => {
				clearTimeout(timer);
				resolve(val);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

function buildLargeMetadataFixture(count = 2000): {
	bookmarksMeta: Record<string, BookmarkMetaItem>;
	foldersMeta: Record<string, FolderMetaItem>;
} {
	const bookmarksMeta: Record<string, BookmarkMetaItem> = {};
	for (let i = 0; i < count; i += 1) {
		bookmarksMeta[`seed-${i}`] = {
			tags: [`tag-${i % 20}`, `category-${i % 10}`],
			summary: `Summary for seeded bookmark ${i} describing engineering documentation, systems architecture, and performance tuning notes for shadow folder chunking.`,
			manuallyAssigned: i % 2 === 0,
		};
	}
	const foldersMeta: Record<string, FolderMetaItem> = {
		"20": { promptContext: "Engineering docs and technical references" },
	};
	return { bookmarksMeta, foldersMeta };
}

function seedShadowFolderChunks(
	env: MockChromeEnv,
	bookmarksMeta: Record<string, BookmarkMetaItem>,
	foldersMeta: Record<string, FolderMetaItem>,
): number {
	const shadowFolder = env.seedFolder("2", METADATA_FOLDER_NAME);
	const chunks = chunkPayload({
		version: 1,
		updatedAt: Date.now(),
		bookmarks: bookmarksMeta,
		folders: foldersMeta,
	});
	for (let i = 0; i < chunks.length; i += 1) {
		env.seedBookmark(
			shadowFolder.id,
			`${CHUNK_PREFIX}${i}_${chunks.length}:::${chunks[i]}`,
			`${DUMMY_URL_PREFIX}${i}`,
		);
	}
	return chunks.length;
}

function createAutoOrganizeMockFetch(
	destFolderId: string,
	staggerMs = 0,
): typeof fetch {
	let summarizeCallCount = 0;
	return (async (_input: string | URL | Request, init?: RequestInit) => {
		const rawBody = typeof init?.body === "string" ? init.body : "";
		const parsedBody = JSON.parse(rawBody) as {
			contents?: Array<{ parts?: Array<{ text?: string }> }>;
		};
		const promptText = parsedBody.contents?.[0]?.parts?.[0]?.text ?? "";

		if (promptText.includes("</UNTRUSTED_BOOKMARKS_DATA>")) {
			// autoSortBookmarks call: extract bookmark ID from the final bookmarks block
			const openTag = "<UNTRUSTED_BOOKMARKS_DATA>";
			const startIdx = promptText.lastIndexOf(openTag);
			const endIdx = promptText.lastIndexOf("</UNTRUSTED_BOOKMARKS_DATA>");
			const bmBlock =
				startIdx !== -1 && endIdx > startIdx
					? promptText.slice(startIdx + openTag.length, endIdx)
					: "";
			const idMatch = bmBlock.match(/"id"\s*:\s*"([^"]+)"/u);
			const bookmarkId = idMatch?.[1] ?? "unknown";
			const payload = JSON.stringify({
				mappings: [{ bookmarkId, folderId: destFolderId }],
			});
			return new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: payload }] } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}

		// summarizeBookmark call
		const callIndex = summarizeCallCount++;
		if (staggerMs > 0) {
			await new Promise((resolve) =>
				setTimeout(resolve, callIndex * staggerMs),
			);
		}
		const summaryPayload = JSON.stringify({
			summary: `Generated summary #${callIndex}`,
			tags: ["engineering", `batch-${callIndex}`],
		});
		return new Response(
			JSON.stringify({
				candidates: [{ content: { parts: [{ text: summaryPayload }] } }],
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		);
	}) as typeof fetch;
}

describe("saveToShadowFolder debouncing and resolver coalescing", () => {
	it("coalesces 20 burst calls into one O(N) shadow write and resolves every caller promise", async () => {
		const env = createMockChromeEnv();
		const { bookmarksMeta, foldersMeta } = buildLargeMetadataFixture(2000);
		const initialChunks = seedShadowFolderChunks(
			env,
			bookmarksMeta,
			foldersMeta,
		);
		assert.ok(
			initialChunks >= 100,
			`Expected >= 100 chunks for 2,000-bookmark fixture, got ${initialChunks}`,
		);

		const BURST_SIZE = 20;

		await withMockChrome(env, async () => {
			const promises: Array<Promise<boolean>> = [];
			let latestSnapshot = { ...bookmarksMeta };

			for (let k = 0; k < BURST_SIZE; k += 1) {
				latestSnapshot = {
					...latestSnapshot,
					[`burst-${k}`]: {
						tags: ["burst", `item-${k}`],
						summary: `Burst bookmark ${k}`,
						manuallyAssigned: false,
					},
				};
				promises.push(saveToShadowFolder(latestSnapshot, foldersMeta));
			}

			// All 20 caller promises must resolve (superseded callers must not hang)
			const results = await withTimeout(
				Promise.all(promises),
				3000,
				"20 coalesced saveToShadowFolder promises",
			);
			assert.equal(results.length, BURST_SIZE);
			assert.ok(
				results.every((res) => res === true),
				"Expected every coalesced caller promise to resolve to true",
			);

			const expectedFinalChunks = chunkPayload({
				version: 1,
				updatedAt: Date.now(),
				bookmarks: latestSnapshot,
				folders: foldersMeta,
			}).length;

			// Exactly one shadow rewrite (O(N) IPC calls, not O(K * N))
			assert.equal(env.stats.shadowGetChildrenCalls, 1);
			assert.equal(env.stats.shadowRemoveCalls, initialChunks);
			assert.equal(env.stats.shadowCreateCalls, expectedFinalChunks);

			const loaded = await loadFromShadowFolder();
			assert.ok(loaded, "Expected shadow folder payload to load cleanly");
			assert.equal(
				loaded.bookmarks[`burst-${BURST_SIZE - 1}`]?.summary,
				`Burst bookmark ${BURST_SIZE - 1}`,
			);
			assert.equal(loaded.bookmarks["burst-0"]?.summary, "Burst bookmark 0");
		});
	});

	it("resolves superseded debounced callers when an immediate flush runs", async () => {
		const env = createMockChromeEnv();
		const foldersMeta: Record<string, FolderMetaItem> = {
			"10": { promptContext: "Docs" },
		};
		seedShadowFolderChunks(env, {}, foldersMeta);

		await withMockChrome(env, async () => {
			const p1 = saveToShadowFolder(
				{ a: { summary: "A", tags: ["a"] } },
				foldersMeta,
			);
			const p2 = saveToShadowFolder(
				{ a: { summary: "A", tags: ["a"] }, b: { summary: "B", tags: ["b"] } },
				foldersMeta,
			);

			const start = Date.now();
			const pImmediate = saveToShadowFolder(
				{
					a: { summary: "A", tags: ["a"] },
					b: { summary: "B", tags: ["b"] },
					c: { summary: "C", tags: ["c"] },
				},
				foldersMeta,
				undefined,
				true,
			);

			const [r1, r2, rImmediate] = await withTimeout(
				Promise.all([p1, p2, pImmediate]),
				1000,
				"debounced + immediate saveToShadowFolder promises",
			);
			const elapsedMs = Date.now() - start;

			assert.equal(r1, true);
			assert.equal(r2, true);
			assert.equal(rImmediate, true);
			assert.ok(
				elapsedMs < 500,
				`Expected immediate flush to complete well before 800ms debounce, took ${elapsedMs}ms`,
			);
			assert.equal(env.stats.shadowGetChildrenCalls, 1);

			const loaded = await loadFromShadowFolder();
			assert.equal(loaded?.bookmarks.c?.summary, "C");
		});
	});
});

describe("triggerBackgroundAutoOrganize decoupled shadow sync", () => {
	it("completes moveNode before the 800ms shadow debounce fires", async () => {
		const env = createMockChromeEnv();
		const toSortFolder = env.seedFolder("1", "ToSort", "10");
		const destFolder = env.seedFolder("1", "Engineering", "20");
		const { bookmarksMeta, foldersMeta } = buildLargeMetadataFixture(2000);
		const initialChunks = seedShadowFolderChunks(
			env,
			bookmarksMeta,
			foldersMeta,
		);

		const bookmark = env.seedBookmark(
			toSortFolder.id,
			"Systems Guide",
			"https://example.com/systems-guide",
			"bm-single",
		);

		env.storage.bm_settings = {
			provider: "gemini",
			model: "gemini-2.0-flash",
			geminiApiKey: "test-key",
			geminiUrl: "https://mock-gemini.local",
			autoOrganizeEnabled: true,
			monitoredFolderId: toSortFolder.id,
			apiRequestsPerMinute: 0,
			temperature: 0.2,
			maxTokens: 256,
		};
		env.storage.bm_blueprint_folders = [
			{
				id: destFolder.id,
				parentId: null,
				name: destFolder.title,
				promptContext: "Engineering docs",
			},
		];
		env.storage.bm_metadata_bookmarks = { ...bookmarksMeta };
		env.storage.bm_metadata_folders = { ...foldersMeta };

		await withMockChrome(env, async () => {
			await withMockFetch(
				createAutoOrganizeMockFetch(destFolder.id),
				async () => {
					const startedAt = Date.now();
					await triggerBackgroundAutoOrganize(
						bookmark.id,
						bookmark.title,
						bookmark.url as string,
						toSortFolder.id,
					);
					const finishedAt = Date.now();

					// Bookmark must be moved right after chrome.storage.local.set,
					// well before the 800ms shadow debounce fires.
					assert.equal(env.stats.moveCalls, 1);
					assert.equal(env.getNode(bookmark.id)?.parentId, destFolder.id);
					assert.ok(
						finishedAt - startedAt < 500,
						`Expected triggerBackgroundAutoOrganize to finish before 800ms debounce, took ${finishedAt - startedAt}ms`,
					);

					// Fails immediately if immediate = true or blocking saveToShadowFolder returns
					assert.equal(
						env.stats.shadowRemoveCalls,
						0,
						"Shadow sync must not run synchronously before moveNode completes",
					);
					assert.equal(
						env.stats.shadowCreateCalls,
						0,
						"Shadow sync must not recreate chunks before the 800ms debounce fires",
					);

					// Wait past the 800ms debounce window and verify the coalesced write runs
					await new Promise((resolve) => setTimeout(resolve, 950));

					assert.equal(env.stats.shadowGetChildrenCalls, 1);
					assert.equal(env.stats.shadowRemoveCalls, initialChunks);
					assert.ok(env.stats.shadowCreateCalls >= initialChunks);
					assert.ok(
						env.stats.firstShadowMutationAt !== null &&
							env.stats.firstShadowMutationAt >= env.stats.moveTimestamps[0],
						"Shadow mutations must occur after moveNode completes",
					);

					const loaded = await loadFromShadowFolder();
					assert.equal(
						loaded?.bookmarks[bookmark.id]?.summary,
						"Generated summary #0",
					);
				},
			);
		});
	});

	it("moves all 20 burst bookmarks immediately and coalesces shadow sync into one O(N) rewrite", async () => {
		const env = createMockChromeEnv();
		const toSortFolder = env.seedFolder("1", "ToSort", "10");
		const destFolder = env.seedFolder("1", "Engineering", "20");
		const { bookmarksMeta, foldersMeta } = buildLargeMetadataFixture(2000);
		const initialChunks = seedShadowFolderChunks(
			env,
			bookmarksMeta,
			foldersMeta,
		);

		const BURST_SIZE = 20;
		const burstBookmarks: MockNode[] = [];
		for (let i = 0; i < BURST_SIZE; i += 1) {
			burstBookmarks.push(
				env.seedBookmark(
					toSortFolder.id,
					`Article ${i}`,
					`https://example.com/article-${i}`,
					`bm-burst-${i}`,
				),
			);
		}

		env.storage.bm_settings = {
			provider: "gemini",
			model: "gemini-2.0-flash",
			geminiApiKey: "test-key",
			geminiUrl: "https://mock-gemini.local",
			autoOrganizeEnabled: true,
			monitoredFolderId: toSortFolder.id,
			apiRequestsPerMinute: 0,
			temperature: 0.2,
			maxTokens: 256,
		};
		env.storage.bm_blueprint_folders = [
			{
				id: destFolder.id,
				parentId: null,
				name: destFolder.title,
				promptContext: "Engineering docs",
			},
		];
		env.storage.bm_metadata_bookmarks = { ...bookmarksMeta };
		env.storage.bm_metadata_folders = { ...foldersMeta };

		await withMockChrome(env, async () => {
			await withMockFetch(
				createAutoOrganizeMockFetch(destFolder.id, 3),
				async () => {
					const startedAt = Date.now();
					await Promise.all(
						burstBookmarks.map((bm) =>
							triggerBackgroundAutoOrganize(
								bm.id,
								bm.title,
								bm.url as string,
								toSortFolder.id,
							),
						),
					);
					const allMovedAt = Date.now();

					// All 20 bookmarks moved well before the 800ms shadow debounce fires
					assert.equal(env.stats.moveCalls, BURST_SIZE);
					for (const bm of burstBookmarks) {
						assert.equal(env.getNode(bm.id)?.parentId, destFolder.id);
					}
					assert.ok(
						allMovedAt - startedAt < 600,
						`Expected all 20 moves to finish before 800ms debounce, took ${allMovedAt - startedAt}ms`,
					);
					assert.equal(
						env.stats.shadowRemoveCalls,
						0,
						"No shadow rewrite should execute before all 20 burst moves complete",
					);
					assert.equal(env.stats.shadowCreateCalls, 0);

					// Wait for the single debounced shadow sync to fire
					await new Promise((resolve) => setTimeout(resolve, 950));

					const expectedFinalChunks = chunkPayload({
						version: 1,
						updatedAt: Date.now(),
						bookmarks: env.storage.bm_metadata_bookmarks as Record<
							string,
							BookmarkMetaItem
						>,
						folders: foldersMeta,
					}).length;

					// One coalesced O(N) shadow rewrite instead of 20 * O(N)
					assert.equal(env.stats.shadowGetChildrenCalls, 1);
					assert.equal(env.stats.shadowRemoveCalls, initialChunks);
					assert.equal(env.stats.shadowCreateCalls, expectedFinalChunks);
					const lastMoveAt = Math.max(...env.stats.moveTimestamps);
					assert.ok(
						env.stats.firstShadowMutationAt !== null &&
							env.stats.firstShadowMutationAt >= lastMoveAt,
						"Shadow rewrite must fire after all 20 moveNode calls completed",
					);

					const loaded = await loadFromShadowFolder();
					assert.ok(loaded);
					for (const bm of burstBookmarks) {
						assert.ok(
							loaded.bookmarks[bm.id]?.summary,
							`Expected shadow payload to preserve metadata for ${bm.id}`,
						);
					}
				},
			);
		});
	});
});
