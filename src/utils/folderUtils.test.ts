import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { Bookmark, Folder } from "../types";
import {
	buildBlueprintFolderBookmarkCounts,
	buildFolderBookmarkCounts,
	buildFolderChildrenMap,
	type FolderBookmarkCounts,
	getDescendantFolderIds,
	getRealFolderId,
} from "./folderUtils";

function makeFolder(id: string, overrides: Partial<Folder> = {}): Folder {
	return {
		id,
		parentId: null,
		name: `Folder ${id}`,
		promptContext: `Context for ${id}`,
		...overrides,
	};
}

function makeBookmark(id: string, overrides: Partial<Bookmark> = {}): Bookmark {
	return {
		id,
		title: `Bookmark ${id}`,
		url: `https://example.com/${id}`,
		folderId: null,
		tags: [],
		summary: "",
		dateAdded: 1_700_000_000_000,
		...overrides,
	};
}

/** Reference implementation matching the previous recursive OrganizeView/ToolsView logic (acyclic trees). */
function referenceRealFolderCounts(
	folderId: string,
	folders: readonly Folder[],
	bookmarks: readonly Bookmark[],
): FolderBookmarkCounts {
	const getDescendants = (fid: string): string[] => {
		const children = folders.filter((f) => f.parentId === fid);
		return [fid, ...children.flatMap((c) => getDescendants(c.id))];
	};
	const allFolderIds = getDescendants(folderId);
	const direct = bookmarks.filter((b) => b.folderId === folderId).length;
	const total = bookmarks.filter(
		(b) => b.folderId !== null && allFolderIds.includes(b.folderId),
	).length;
	return { direct, total, hasSubfolders: allFolderIds.length > 1 };
}

/** Reference implementation matching the previous recursive CategoriesView logic (acyclic trees). */
function referenceBlueprintFolderCounts(
	aiFolderId: string,
	aiFolders: Folder[],
	folders: Folder[],
	bookmarks: readonly Bookmark[],
): FolderBookmarkCounts {
	const getDescendantAiIds = (fid: string): string[] => {
		const children = aiFolders.filter((f) => f.parentId === fid);
		return [fid, ...children.flatMap((c) => getDescendantAiIds(c.id))];
	};
	const descendantIds = getDescendantAiIds(aiFolderId);
	const realFolderIds = descendantIds
		.map((id) => getRealFolderId(id, aiFolders, folders))
		.filter((id): id is string => id !== null);

	const directRealId = getRealFolderId(aiFolderId, aiFolders, folders);
	const direct = bookmarks.filter(
		(b) =>
			b.folderId === aiFolderId ||
			(directRealId !== null && b.folderId === directRealId),
	).length;
	const total = bookmarks.filter(
		(b) =>
			b.folderId !== null &&
			(descendantIds.includes(b.folderId) ||
				realFolderIds.includes(b.folderId)),
	).length;
	return { direct, total, hasSubfolders: descendantIds.length > 1 };
}

function generateSyntheticLibrary(folderCount: number, bookmarkCount: number) {
	const folders: Folder[] = [];
	for (let i = 0; i < folderCount; i++) {
		const parentId = i < 10 ? null : `f-${Math.floor((i - 1) / 3)}`;
		folders.push(
			makeFolder(`f-${i}`, {
				parentId,
				name: `Category ${i}`,
			}),
		);
	}

	const aiFolders: Folder[] = [];
	for (let i = 0; i < folderCount; i++) {
		const parentId = i < 10 ? null : `ai-${Math.floor((i - 1) / 3)}`;
		aiFolders.push(
			makeFolder(`ai-${i}`, {
				parentId,
				name: i % 5 === 0 ? `category ${i}` : `Category ${i}`,
			}),
		);
	}

	const bookmarks: Bookmark[] = [];
	for (let i = 0; i < bookmarkCount; i++) {
		const folderId = i % 15 === 0 ? null : `f-${i % folderCount}`;
		bookmarks.push(makeBookmark(`b-${i}`, { folderId }));
	}

	return { folders, aiFolders, bookmarks };
}

function measureMedianMs(fn: () => void, runs = 15): number {
	// Warmup JIT
	for (let i = 0; i < 5; i++) {
		fn();
	}
	const samples: number[] = [];
	for (let i = 0; i < runs; i++) {
		const start = performance.now();
		fn();
		samples.push(performance.now() - start);
	}
	samples.sort((a, b) => a - b);
	return samples[Math.floor(samples.length / 2)];
}

describe("folderUtils — real folder aggregation and descendants", () => {
	it("matches recursive reference counts across nested trees, empty folders, and uncategorized bookmarks", () => {
		const folders: Folder[] = [
			makeFolder("root-1", { name: "Work" }),
			makeFolder("child-1a", { parentId: "root-1", name: "Frontend" }),
			makeFolder("grand-1a1", { parentId: "child-1a", name: "React" }),
			makeFolder("child-1b-empty", { parentId: "root-1", name: "Empty Sub" }),
			makeFolder("root-2-empty", { name: "Completely Empty" }),
			makeFolder("child-2a-empty", {
				parentId: "root-2-empty",
				name: "Nested Empty",
			}),
			makeFolder("root-3-leaf", { name: "Leaf With Bookmarks" }),
		];
		const bookmarks: Bookmark[] = [
			makeBookmark("b1", { folderId: "root-1" }),
			makeBookmark("b2", { folderId: "child-1a" }),
			makeBookmark("b3", { folderId: "child-1a" }),
			makeBookmark("b4", { folderId: "grand-1a1" }),
			makeBookmark("b5", { folderId: "grand-1a1" }),
			makeBookmark("b6", { folderId: "grand-1a1" }),
			makeBookmark("b7", { folderId: "root-3-leaf" }),
			makeBookmark("b8", { folderId: null }),
			makeBookmark("b9", { folderId: "orphan-id" }),
		];

		const countsMap = buildFolderBookmarkCounts(folders, bookmarks);

		for (const folder of folders) {
			const actual = countsMap.get(folder.id);
			const expected = referenceRealFolderCounts(folder.id, folders, bookmarks);
			assert.deepEqual(actual, expected, `Mismatch for folder ${folder.id}`);
		}

		// Verify empty-folder detection matches expectations
		assert.equal(countsMap.get("child-1b-empty")?.total, 0);
		assert.equal(countsMap.get("root-2-empty")?.total, 0);
		assert.equal(countsMap.get("root-2-empty")?.hasSubfolders, true);
		assert.equal(countsMap.get("root-1")?.direct, 1);
		assert.equal(countsMap.get("root-1")?.total, 6);
		assert.equal(countsMap.get("root-3-leaf")?.hasSubfolders, false);
	});

	it("returns exact descendant sets and handles cycle-containing parentId graphs safely", () => {
		const graphFolders: Folder[] = [
			makeFolder("self", { parentId: "self" }),
			makeFolder("loop-1", { parentId: "loop-2" }),
			makeFolder("loop-2", { parentId: "loop-1" }),
			makeFolder("healthy-child", { parentId: "loop-2" }),
			makeFolder("normal-root", { parentId: null }),
			makeFolder("normal-leaf", { parentId: "normal-root" }),
		];

		const bookmarks: Bookmark[] = [
			makeBookmark("b-self", { folderId: "self" }),
			makeBookmark("b-l1a", { folderId: "loop-1" }),
			makeBookmark("b-l1b", { folderId: "loop-1" }),
			makeBookmark("b-l2", { folderId: "loop-2" }),
			makeBookmark("b-hc", { folderId: "healthy-child" }),
			makeBookmark("b-nr", { folderId: "normal-root" }),
			makeBookmark("b-nl", { folderId: "normal-leaf" }),
		];

		const childrenMap = buildFolderChildrenMap(graphFolders);

		assert.deepEqual(
			getDescendantFolderIds("self", childrenMap),
			new Set(["self"]),
		);
		assert.deepEqual(
			getDescendantFolderIds("loop-1", childrenMap),
			new Set(["loop-1", "loop-2", "healthy-child"]),
		);
		assert.deepEqual(
			getDescendantFolderIds("loop-2", childrenMap),
			new Set(["loop-2", "loop-1", "healthy-child"]),
		);
		assert.deepEqual(
			getDescendantFolderIds("missing-id", childrenMap),
			new Set(["missing-id"]),
		);

		const countsMap = buildFolderBookmarkCounts(
			graphFolders,
			bookmarks,
			childrenMap,
		);
		assert.deepEqual(countsMap.get("self"), {
			direct: 1,
			total: 1,
			hasSubfolders: false,
		});
		assert.deepEqual(countsMap.get("loop-1"), {
			direct: 2,
			total: 4,
			hasSubfolders: true,
		});
		assert.deepEqual(countsMap.get("loop-2"), {
			direct: 1,
			total: 4,
			hasSubfolders: true,
		});
		assert.deepEqual(countsMap.get("healthy-child"), {
			direct: 1,
			total: 1,
			hasSubfolders: false,
		});
		assert.deepEqual(countsMap.get("normal-root"), {
			direct: 1,
			total: 2,
			hasSubfolders: true,
		});
		assert.deepEqual(countsMap.get("normal-leaf"), {
			direct: 1,
			total: 1,
			hasSubfolders: false,
		});
	});
});

describe("folderUtils — blueprint folder aggregation and precedence", () => {
	it("preserves exact Array.find precedence and prevents double counting on overlaps and duplicate names", () => {
		// Real folders where index 0 matches by name ("Engineering") and index 1 matches by ID ("ai-eng")
		const folders: Folder[] = [
			makeFolder("real-eng-by-name", { name: "Engineering" }),
			makeFolder("ai-eng", { name: "Different Real Name" }),
			makeFolder("shared-id", { name: "Shared Direct ID" }),
			makeFolder("real-dup-target", { name: "Docs" }),
			makeFolder("real-child-only", { name: "Guides" }),
		];

		const aiFolders: Folder[] = [
			// Matches real-eng-by-name (index 0) before ai-eng (index 1) per Array.find precedence
			makeFolder("ai-eng", { name: "engineering" }),
			// aiFolderId === realFolderId overlap ("shared-id")
			makeFolder("shared-id", { parentId: "ai-eng", name: "Shared Direct ID" }),
			// Duplicate blueprint names in the same subtree (parent and two children all resolve to real-dup-target)
			makeFolder("ai-docs-root", { name: "Docs" }),
			makeFolder("ai-docs-child-1", {
				parentId: "ai-docs-root",
				name: "DOCS",
			}),
			makeFolder("ai-docs-child-2", {
				parentId: "ai-docs-root",
				name: "docs",
			}),
			// Child with distinct real folder
			makeFolder("ai-guides", { parentId: "ai-docs-root", name: "Guides" }),
			// Blueprint folder with no matching real folder
			makeFolder("ai-unmatched", { name: "Unmatched Category" }),
		];

		const bookmarks: Bookmark[] = [
			makeBookmark("b1", { folderId: "real-eng-by-name" }),
			makeBookmark("b2", { folderId: "ai-eng" }),
			makeBookmark("b3", { folderId: "shared-id" }),
			makeBookmark("b4", { folderId: "shared-id" }),
			makeBookmark("b5", { folderId: "real-dup-target" }),
			makeBookmark("b6", { folderId: "real-dup-target" }),
			makeBookmark("b7", { folderId: "real-dup-target" }),
			makeBookmark("b8", { folderId: "ai-docs-child-1" }),
			makeBookmark("b9", { folderId: "real-child-only" }),
			makeBookmark("b10", { folderId: "ai-unmatched" }),
		];

		// Verify getRealFolderId export still works with exact Array.find precedence
		assert.equal(
			getRealFolderId("ai-eng", aiFolders, folders),
			"real-eng-by-name",
		);
		assert.equal(getRealFolderId("shared-id", aiFolders, folders), "shared-id");
		assert.equal(getRealFolderId("ai-unmatched", aiFolders, folders), null);
		assert.equal(getRealFolderId(null, aiFolders, folders), null);

		const blueprintCounts = buildBlueprintFolderBookmarkCounts(
			aiFolders,
			folders,
			bookmarks,
		);

		for (const aiFolder of aiFolders) {
			const actual = blueprintCounts.get(aiFolder.id);
			const expected = referenceBlueprintFolderCounts(
				aiFolder.id,
				aiFolders,
				folders,
				bookmarks,
			);
			assert.deepEqual(
				actual,
				expected,
				`Blueprint mismatch for ${aiFolder.id}`,
			);
		}

		// Explicit assertions on critical deduplication cases:
		// 1. aiFolderId === realFolderId ("shared-id") has 2 bookmarks, NOT 4
		assert.deepEqual(blueprintCounts.get("shared-id"), {
			direct: 2,
			total: 2,
			hasSubfolders: false,
		});
		// 2. Duplicate blueprint names ("Docs"/"DOCS"/"docs") count real-dup-target (3 bookmarks) only ONCE
		//    plus 1 bookmark in ai-docs-child-1 + 1 bookmark in real-child-only = 5 total
		assert.deepEqual(blueprintCounts.get("ai-docs-root"), {
			direct: 3,
			total: 5,
			hasSubfolders: true,
		});
		// 3. Array.find precedence: ai-eng matches real-eng-by-name (1) + ai-eng itself (1) = 2 direct, plus shared-id (2) = 4 total
		assert.deepEqual(blueprintCounts.get("ai-eng"), {
			direct: 2,
			total: 4,
			hasSubfolders: true,
		});
	});

	it("handles cycles in aiFolders parentId references without infinite recursion or double counting", () => {
		const folders: Folder[] = [
			makeFolder("real-a", { name: "Alpha" }),
			makeFolder("real-b", { name: "Beta" }),
		];
		const aiFolders: Folder[] = [
			makeFolder("ai-a", { parentId: "ai-b", name: "Alpha" }),
			makeFolder("ai-b", { parentId: "ai-a", name: "Beta" }),
		];
		const bookmarks: Bookmark[] = [
			makeBookmark("b1", { folderId: "real-a" }),
			makeBookmark("b2", { folderId: "real-b" }),
			makeBookmark("b3", { folderId: "ai-a" }),
		];

		const counts = buildBlueprintFolderBookmarkCounts(
			aiFolders,
			folders,
			bookmarks,
		);
		assert.deepEqual(counts.get("ai-a"), {
			direct: 2,
			total: 3,
			hasSubfolders: true,
		});
		assert.deepEqual(counts.get("ai-b"), {
			direct: 1,
			total: 3,
			hasSubfolders: true,
		});
	});
});

describe("folderUtils — performance and scaling regressions", () => {
	it("computes real and blueprint counts for 200 folders and 2,000 bookmarks in under 1 ms", () => {
		const { folders, aiFolders, bookmarks } = generateSyntheticLibrary(
			200,
			2000,
		);

		const realMedianMs = measureMedianMs(() => {
			const counts = buildFolderBookmarkCounts(folders, bookmarks);
			assert.equal(counts.size, 200);
		});

		const blueprintMedianMs = measureMedianMs(() => {
			const counts = buildBlueprintFolderBookmarkCounts(
				aiFolders,
				folders,
				bookmarks,
			);
			assert.equal(counts.size, 200);
		});

		assert.ok(
			realMedianMs < 1.0,
			`Expected buildFolderBookmarkCounts(200 folders, 2,000 bookmarks) < 1 ms, got ${realMedianMs.toFixed(3)} ms`,
		);
		assert.ok(
			blueprintMedianMs < 1.0,
			`Expected buildBlueprintFolderBookmarkCounts(200 folders, 2,000 bookmarks) < 1 ms, got ${blueprintMedianMs.toFixed(3)} ms`,
		);
	});

	it("scales near-linearly (not O(F^2 * B)) when library size grows 4x", () => {
		const small = generateSyntheticLibrary(100, 1000);
		const large = generateSyntheticLibrary(400, 4000);

		const smallRealMs = measureMedianMs(() => {
			buildFolderBookmarkCounts(small.folders, small.bookmarks);
		});
		const largeRealMs = measureMedianMs(() => {
			buildFolderBookmarkCounts(large.folders, large.bookmarks);
		});

		// A 4x increase in both F and B causes ~64x slowdown for O(F^2 * B),
		// whereas linear O(F + B) stays well below 15x and under 5 ms total.
		assert.ok(
			largeRealMs < 5.0,
			`Expected 400 folders / 4,000 bookmarks to run in < 5 ms, got ${largeRealMs.toFixed(3)} ms`,
		);
		const ratio = largeRealMs / Math.max(smallRealMs, 0.05);
		assert.ok(
			ratio < 15,
			`Expected near-linear scaling ratio < 15x (got ${ratio.toFixed(2)}x: ${smallRealMs.toFixed(3)} ms -> ${largeRealMs.toFixed(3)} ms)`,
		);
	});

	it("ensures views do not reintroduce unindexed recursive parentId scans", () => {
		const viewFiles = [
			new URL("../components/OrganizeView.tsx", import.meta.url),
			new URL("../components/CategoriesView.tsx", import.meta.url),
			new URL("../components/ToolsView.tsx", import.meta.url),
		];
		const forbiddenRecursiveScan =
			/(?:aiFolders|folders)\.filter\(\(f\)\s*=>\s*f\.parentId\s*===/u;

		for (const fileUrl of viewFiles) {
			const source = readFileSync(fileUrl, "utf8");
			assert.equal(
				forbiddenRecursiveScan.test(source),
				false,
				`Found unindexed recursive parentId scan in ${fileUrl.pathname}`,
			);
		}
	});
});
