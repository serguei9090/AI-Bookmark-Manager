import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
	Bookmark,
	DeltaHistoryEntry,
	Folder,
	HistoryEntry,
	LegacyHistoryEntry,
} from "../types";
import {
	applyReverseDelta,
	computeStateHash,
	createDebouncedPersister,
	createDeltaHistoryEntry,
	createDivergenceFallbackEntry,
	createInitialHistoryEntry,
	getHistoryEntryCounts,
	isDeltaHistoryEntry,
	isLegacyHistoryEntry,
	reconstructStateAtEntry,
} from "./historyDelta";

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
		tags: ["tech", `tag-${id}`],
		summary: `Summary for bookmark ${id} describing its content in detail.`,
		dateAdded: 1_700_000_000_000,
		manuallyAssigned: false,
		ignoredDead: false,
		aiFailed: false,
		aiError: "",
		...overrides,
	};
}

function sortById<T extends { id: string }>(items: readonly T[]): T[] {
	return [...items].sort((a, b) => a.id.localeCompare(b.id));
}

describe("reverse-delta history entries", () => {
	it("records only changed items and never embeds full bookmark/folder arrays", () => {
		const folders = [makeFolder("f1"), makeFolder("f2"), makeFolder("f3")];
		const bookmarks = Array.from({ length: 50 }, (_, idx) =>
			makeBookmark(`b${idx}`, { folderId: idx % 2 === 0 ? "f1" : "f2" }),
		);

		const afterBookmarks = bookmarks.map((b) =>
			b.id === "b12"
				? {
						...b,
						title: "Updated Title",
						tags: ["updated", "ai"],
						summary: "New AI summary",
						folderId: "f3",
					}
				: b,
		);

		const entry = createDeltaHistoryEntry(
			"Updated bookmark: Bookmark b12",
			bookmarks,
			folders,
			afterBookmarks,
			folders,
		);

		assert.equal(entry.version, 2);
		assert.equal(entry.bookmarkCount, 50);
		assert.equal(entry.folderCount, 3);
		assert.equal(entry.delta.bookmarks.removedIds.length, 0);
		assert.equal(entry.delta.bookmarks.restored.length, 1);
		assert.equal(entry.delta.bookmarks.restored[0].id, "b12");
		assert.equal(entry.delta.bookmarks.restored[0].title, "Bookmark b12");
		assert.equal(entry.delta.folders.removedIds.length, 0);
		assert.equal(entry.delta.folders.restored.length, 0);

		// Guard: fail if full-array snapshots are ever reintroduced on v2 entries
		assert.equal("bookmarks" in entry, false);
		assert.equal("folders" in entry, false);
		assert.equal(entry.fallbackSnapshot, undefined);

		const serialized = JSON.stringify(entry);
		assert.ok(
			!serialized.includes("Bookmark b0"),
			"Unchanged bookmarks must not appear in serialized delta entry",
		);
		assert.ok(
			!serialized.includes("Folder f1"),
			"Unchanged folders must not appear in serialized delta entry",
		);
	});

	it("handles add, update, delete, bulk delete, folder delete, and clearDatabase with exact multi-step reconstruction", () => {
		const f1 = makeFolder("f1", { name: "Work" });
		const f2 = makeFolder("f2", { name: "SubWork", parentId: "f1" });
		const f3 = makeFolder("f3", { name: "Personal" });
		const b1 = makeBookmark("b1", {
			folderId: "f1",
			tags: ["docs"],
			summary: "Original summary 1",
		});
		const b2 = makeBookmark("b2", {
			folderId: "f2",
			tags: ["reading"],
			summary: "Original summary 2",
		});
		const b3 = makeBookmark("b3", {
			folderId: "f3",
			tags: ["news"],
			summary: "Original summary 3",
		});

		const s0 = { bookmarks: [b1, b2, b3], folders: [f1, f2, f3] };
		const e0 = createInitialHistoryEntry(
			s0.bookmarks,
			s0.folders,
			"Startup",
			"e0",
		);

		// Step 1: Add bookmark b4
		const b4 = makeBookmark("b4", { folderId: "f3", tags: ["new"] });
		const s1 = { bookmarks: [b4, b1, b2, b3], folders: s0.folders };
		const e1 = createDeltaHistoryEntry(
			"Added bookmark: b4",
			s0.bookmarks,
			s0.folders,
			s1.bookmarks,
			s1.folders,
			"e1",
		);
		assert.deepEqual(e1.delta.bookmarks.removedIds, ["b4"]);
		assert.equal(e1.delta.bookmarks.restored.length, 0);

		// Step 2: Update b1 title, tags, summary, and folderId
		const s2 = {
			bookmarks: s1.bookmarks.map((b) =>
				b.id === "b1"
					? {
							...b,
							title: "Renamed b1",
							tags: ["renamed", "priority"],
							summary: "Updated summary 1",
							folderId: "f3",
						}
					: b,
			),
			folders: s1.folders,
		};
		const e2 = createDeltaHistoryEntry(
			"Updated bookmark: b1",
			s1.bookmarks,
			s1.folders,
			s2.bookmarks,
			s2.folders,
			"e2",
		);

		// Step 3: Delete folder f1 (promoting f2 to root and unassigning any b in f1)
		const s3 = {
			bookmarks: s2.bookmarks.map((b) =>
				b.folderId === "f1" ? { ...b, folderId: null } : b,
			),
			folders: s2.folders
				.filter((f) => f.id !== "f1")
				.map((f) => (f.parentId === "f1" ? { ...f, parentId: null } : f)),
		};
		const e3 = createDeltaHistoryEntry(
			"Deleted folder: Work",
			s2.bookmarks,
			s2.folders,
			s3.bookmarks,
			s3.folders,
			"e3",
		);

		// Step 4: Bulk delete b2 and b3
		const s4 = {
			bookmarks: s3.bookmarks.filter((b) => b.id !== "b2" && b.id !== "b3"),
			folders: s3.folders,
		};
		const e4 = createDeltaHistoryEntry(
			"Bulk deleted 2 bookmarks",
			s3.bookmarks,
			s3.folders,
			s4.bookmarks,
			s4.folders,
			"e4",
		);

		// Step 5: Clear database
		const s5 = { bookmarks: [] as Bookmark[], folders: [] as Folder[] };
		const e5 = createDeltaHistoryEntry(
			"Cleared bookmarks and folders database",
			s4.bookmarks,
			s4.folders,
			s5.bookmarks,
			s5.folders,
			"e5",
		);

		const history: HistoryEntry[] = [e5, e4, e3, e2, e1, e0];

		const checks: Array<
			[string, { bookmarks: Bookmark[]; folders: Folder[] }]
		> = [
			["e4", s4],
			["e3", s3],
			["e2", s2],
			["e1", s1],
			["e0", s0],
		];

		for (const [entryId, expected] of checks) {
			const restored = reconstructStateAtEntry(
				history,
				entryId,
				s5.bookmarks,
				s5.folders,
			);
			assert.ok(restored, `Expected reconstruction for ${entryId}`);
			assert.deepEqual(
				sortById(restored.bookmarks),
				sortById(expected.bookmarks),
				`Bookmarks mismatch at ${entryId}`,
			);
			assert.deepEqual(
				sortById(restored.folders),
				sortById(expected.folders),
				`Folders mismatch at ${entryId}`,
			);
		}

		// Step 6: Revert to e0 and then revert back to e5 (revert-of-revert)
		const revertedToS0 = reconstructStateAtEntry(
			history,
			"e0",
			s5.bookmarks,
			s5.folders,
		);
		assert.ok(revertedToS0);
		const e6 = createDeltaHistoryEntry(
			"Reverted to: Startup",
			s5.bookmarks,
			s5.folders,
			revertedToS0.bookmarks,
			revertedToS0.folders,
			"e6",
		);
		const historyAfterRevert: HistoryEntry[] = [e6, ...history];

		const backToCleared = reconstructStateAtEntry(
			historyAfterRevert,
			"e5",
			revertedToS0.bookmarks,
			revertedToS0.folders,
		);
		assert.ok(backToCleared);
		assert.deepEqual(backToCleared.bookmarks, []);
		assert.deepEqual(backToCleared.folders, []);
	});

	it("reads and reverts legacy v1 full-snapshot entries alongside newer v2 delta entries", () => {
		const f1 = makeFolder("f1");
		const b1 = makeBookmark("b1", { title: "Legacy Original", folderId: "f1" });
		const b2 = makeBookmark("b2", { title: "Legacy Second", folderId: "f1" });

		const legacyEntry: LegacyHistoryEntry = {
			id: "legacy-1",
			bookmarks: [b1, b2],
			folders: [f1],
			timestamp: 1_700_000_000_000,
			description: "Legacy full snapshot",
		};

		assert.equal(isLegacyHistoryEntry(legacyEntry), true);
		assert.equal(isDeltaHistoryEntry(legacyEntry), false);
		assert.deepEqual(getHistoryEntryCounts(legacyEntry), {
			bookmarkCount: 2,
			folderCount: 1,
		});

		// New v2 delta edit on top of legacy entry
		const b1Updated = { ...b1, title: "Updated After Upgrade" };
		const v2Entry = createDeltaHistoryEntry(
			"Updated bookmark: Legacy Original",
			[b1, b2],
			[f1],
			[b1Updated, b2],
			[f1],
			"v2-1",
		);

		const history: HistoryEntry[] = [v2Entry, legacyEntry];
		assert.deepEqual(getHistoryEntryCounts(v2Entry), {
			bookmarkCount: 2,
			folderCount: 1,
		});

		const restoredLegacy = reconstructStateAtEntry(
			history,
			"legacy-1",
			[b1Updated, b2],
			[f1],
		);
		assert.ok(restoredLegacy);
		assert.deepEqual(sortById(restoredLegacy.bookmarks), sortById([b1, b2]));
		assert.deepEqual(sortById(restoredLegacy.folders), sortById([f1]));
	});

	it("handles external Chrome divergence via state hash and fallback snapshot", () => {
		const f1 = makeFolder("f1");
		const b1 = makeBookmark("b1", { folderId: "f1" });
		const bExternal = makeBookmark("b-ext", { title: "Added in Chrome Bar" });

		const e0 = createInitialHistoryEntry([b1], [f1], "Startup", "e0");
		const hashBefore = computeStateHash([b1], [f1]);
		const hashAfterExternal = computeStateHash([b1, bExternal], [f1]);
		assert.equal(e0.stateHash, hashBefore);
		assert.notEqual(hashBefore, hashAfterExternal);

		// Offline divergence fallback entry recorded when live state diverged while closed
		const fallback = createDivergenceFallbackEntry(
			"External Chrome bookmark sync",
			[b1, bExternal],
			[f1],
			"e-sync",
		);

		// Subsequent mutation after sync
		const bExternalEdited = { ...bExternal, title: "Edited External" };
		const e1 = createDeltaHistoryEntry(
			"Updated bookmark: Added in Chrome Bar",
			[b1, bExternal],
			[f1],
			[b1, bExternalEdited],
			[f1],
			"e1",
		);

		const history: HistoryEntry[] = [e1, fallback, e0];
		const restoredSync = reconstructStateAtEntry(
			history,
			"e-sync",
			[b1, bExternalEdited],
			[f1],
		);
		assert.ok(restoredSync);
		assert.deepEqual(
			sortById(restoredSync.bookmarks),
			sortById([b1, bExternal]),
		);
	});

	it("coalesces rapid bursts in createDebouncedPersister and flushes on demand", async () => {
		const writes: number[] = [];
		const persister = createDebouncedPersister<number>((val) => {
			writes.push(val);
		}, 40);

		for (let i = 1; i <= 10; i++) {
			persister.schedule(i);
		}
		assert.equal(persister.hasPending(), true);
		assert.equal(writes.length, 0);

		await new Promise<void>((resolve) => {
			globalThis.setTimeout(resolve, 70);
		});
		assert.deepEqual(writes, [10]);
		assert.equal(persister.hasPending(), false);

		// Flush before timer expires (simulating visibilitychange / beforeunload)
		persister.schedule(11);
		persister.schedule(12);
		persister.flush();
		assert.deepEqual(writes, [10, 12]);
		assert.equal(persister.hasPending(), false);

		// flushImmediate cancels pending write and persists immediately (e.g. clearHistory)
		persister.schedule(13);
		persister.flushImmediate(0);
		assert.deepEqual(writes, [10, 12, 0]);
		assert.equal(persister.hasPending(), false);
	});

	it("meets performance and storage budgets on 2,000 bookmarks and 100 folders for 50 single-item edits", () => {
		const folders: Folder[] = Array.from({ length: 100 }, (_, i) =>
			makeFolder(`f-${i}`, {
				parentId: i > 0 && i % 5 === 0 ? `f-${i - 1}` : null,
				name: `Category Folder ${i}`,
				promptContext: `AI sorting guidelines for category folder ${i}`,
			}),
		);

		let currentBookmarks: Bookmark[] = Array.from({ length: 2000 }, (_, i) =>
			makeBookmark(`bm-${i}`, {
				folderId: `f-${i % 100}`,
				title: `Bookmark Title Number ${i} - Engineering Reference`,
				url: `https://docs.example.com/articles/category-${i % 100}/item-${i}`,
				tags: ["engineering", `topic-${i % 20}`, "reference"],
				summary: `Detailed AI-generated summary for bookmark ${i} covering architecture, trade-offs, and practical usage notes.`,
			}),
		);

		const history: DeltaHistoryEntry[] = [
			createInitialHistoryEntry(currentBookmarks, folders, "Startup"),
		];

		for (let editIdx = 0; editIdx < 50; editIdx++) {
			const targetId = `bm-${editIdx * 10}`;
			const nextBookmarks = currentBookmarks.map((b) =>
				b.id === targetId
					? {
							...b,
							title: `Edited Title ${editIdx}`,
							summary: `Updated summary after edit #${editIdx}.`,
							tags: [...b.tags, `edit-${editIdx}`],
						}
					: b,
			);

			const entry = createDeltaHistoryEntry(
				`Updated bookmark: ${targetId}`,
				currentBookmarks,
				folders,
				nextBookmarks,
				folders,
			);
			const singleEntryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
			assert.ok(
				singleEntryBytes < 50 * 1024,
				`Single edit entry (${singleEntryBytes} bytes) exceeded 50 KB budget`,
			);

			history.unshift(entry);
			if (history.length > 50) {
				history.length = 50;
			}
			currentBookmarks = nextBookmarks;
		}

		// Warm up JIT and measure JSON.stringify of the full 50-entry history
		JSON.stringify(history);
		const startMs = performance.now();
		const serialized = JSON.stringify(history);
		const elapsedMs = performance.now() - startMs;
		const totalBytes = Buffer.byteLength(serialized, "utf8");

		assert.ok(
			totalBytes < 1024 * 1024,
			`50-entry bm_history size (${totalBytes} bytes) exceeded 1 MB budget`,
		);
		assert.ok(
			elapsedMs < 2,
			`50-entry bm_history serialization (${elapsedMs.toFixed(3)} ms) exceeded 2 ms budget`,
		);

		// Verify oldest entry in the 50-entry window still reconstructs cleanly
		const oldestEntry = history[history.length - 1];
		const deltaCheck = applyReverseDelta(
			{ bookmarks: currentBookmarks, folders },
			history[0].delta,
		);
		assert.equal(deltaCheck.bookmarks.length, 2000);

		const reconstructed = reconstructStateAtEntry(
			history,
			oldestEntry.id,
			currentBookmarks,
			folders,
		);
		assert.ok(reconstructed);
		assert.equal(reconstructed.bookmarks.length, 2000);
		assert.equal(reconstructed.folders.length, 100);
		const restoredBm0 = reconstructed.bookmarks.find((b) => b.id === "bm-10");
		assert.ok(restoredBm0);
		assert.equal(
			restoredBm0.title,
			"Bookmark Title Number 10 - Engineering Reference",
		);
	});
});
