import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createBookmarkLoader } from "../dist/bookmarkCache.js";

function buildChromeBookmarksJson({
	bookmarks = [],
	folders = [],
	metadataChunks = [],
} = {}) {
	const folderChildren = folders.map((folder) => ({
		id: folder.id,
		name: folder.name,
		type: "folder",
		children: bookmarks
			.filter((b) => b.folderId === folder.id)
			.map((b) => ({
				id: b.id,
				name: b.title,
				type: "url",
				url: b.url,
				date_added: String(b.dateAdded ?? 1700000000000),
			})),
	}));

	const rootBookmarks = bookmarks
		.filter((b) => !b.folderId)
		.map((b) => ({
			id: b.id,
			name: b.title,
			type: "url",
			url: b.url,
			date_added: String(b.dateAdded ?? 1700000000000),
		}));

	const otherChildren =
		metadataChunks.length > 0
			? [
					{
						id: "9000",
						name: ".ai_bookmark_metadata",
						type: "folder",
						children: metadataChunks.map((chunkName, idx) => ({
							id: String(9001 + idx),
							name: chunkName,
							type: "url",
							url: "https://example.com/meta",
						})),
					},
				]
			: [];

	return JSON.stringify({
		version: 1,
		roots: {
			bookmark_bar: {
				id: "1",
				name: "Bookmarks bar",
				type: "folder",
				children: [...folderChildren, ...rootBookmarks],
			},
			other: {
				id: "2",
				name: "Other bookmarks",
				type: "folder",
				children: otherChildren,
			},
		},
	});
}

function makeConsistentChunks(metaObj, chunkSize = 40) {
	const json = JSON.stringify(metaObj);
	const total = Math.max(1, Math.ceil(json.length / chunkSize));
	const chunks = [];
	for (let i = 0; i < total; i++) {
		chunks.push(
			`bm_meta_v1_${i}_${total}:::${json.slice(i * chunkSize, (i + 1) * chunkSize)}`,
		);
	}
	return chunks;
}

describe("bookmarkCache", () => {
	it("triggers exactly 1 readFile across 10 consecutive calls on an unchanged file", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-cache-hit-"));
		const filePath = path.join(tmpDir, "Bookmarks");
		const content = buildChromeBookmarksJson({
			folders: [{ id: "10", name: "Engineering" }],
			bookmarks: [
				{
					id: "100",
					title: "Node.js Docs",
					url: "https://nodejs.org",
					folderId: "10",
				},
			],
			metadataChunks: makeConsistentChunks({
				bookmarks: {
					100: { tags: ["node", "runtime"], summary: "Official Node docs" },
				},
				folders: {
					10: { promptContext: "Software engineering docs" },
				},
			}),
		});
		await fs.writeFile(filePath, content, "utf-8");

		let statCalls = 0;
		let readCalls = 0;
		const loader = createBookmarkLoader({
			env: { BOOKMARKS_DATA_PATH: filePath },
			stat: async (p) => {
				statCalls += 1;
				return fs.stat(p);
			},
			readFile: async (p, encoding) => {
				readCalls += 1;
				return fs.readFile(p, encoding);
			},
		});

		try {
			const results = [];
			for (let i = 0; i < 10; i++) {
				results.push(await loader.loadBookmarkData());
			}

			assert.equal(readCalls, 1);
			assert.equal(statCalls, 10);
			assert.equal(results[0].bookmarks.length, 1);
			assert.deepEqual(results[0].bookmarks[0].tags, ["node", "runtime"]);
			assert.equal(results[0].bookmarks[0].summary, "Official Node docs");
			for (let i = 1; i < 10; i++) {
				assert.deepEqual(results[i], results[0]);
			}
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("reloads immediately when the file is modified or atomically replaced", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-cache-mod-"));
		const filePath = path.join(tmpDir, "Bookmarks");

		await fs.writeFile(
			filePath,
			buildChromeBookmarksJson({
				bookmarks: [
					{ id: "1", title: "Initial Bookmark", url: "https://initial.test" },
				],
			}),
			"utf-8",
		);

		let readCalls = 0;
		const loader = createBookmarkLoader({
			env: { BOOKMARKS_DATA_PATH: filePath },
			readFile: async (p, encoding) => {
				readCalls += 1;
				return fs.readFile(p, encoding);
			},
		});

		try {
			const first = await loader.loadBookmarkData();
			assert.equal(readCalls, 1);
			assert.equal(first.bookmarks.length, 1);
			assert.equal(first.bookmarks[0].title, "Initial Bookmark");

			// Simulate Chrome atomic temp-file rename write with a new bookmark
			const tempPath = path.join(tmpDir, "Bookmarks.tmp");
			await fs.writeFile(
				tempPath,
				buildChromeBookmarksJson({
					bookmarks: [
						{ id: "1", title: "Initial Bookmark", url: "https://initial.test" },
						{ id: "2", title: "Updated Bookmark", url: "https://updated.test" },
					],
				}),
				"utf-8",
			);
			await fs.rename(tempPath, filePath);

			const second = await loader.loadBookmarkData();
			assert.equal(readCalls, 2);
			assert.equal(second.bookmarks.length, 2);
			assert.equal(second.bookmarks[1].title, "Updated Bookmark");

			// Subsequent unchanged call hits cache
			const third = await loader.loadBookmarkData();
			assert.equal(readCalls, 2);
			assert.deepEqual(third, second);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("deduplicates concurrent cache misses with a single in-flight readFile", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-cache-conc-"));
		const filePath = path.join(tmpDir, "Bookmarks");
		await fs.writeFile(
			filePath,
			buildChromeBookmarksJson({
				bookmarks: [
					{ id: "42", title: "Concurrent Target", url: "https://conc.test" },
				],
			}),
			"utf-8",
		);

		let readCalls = 0;
		let releaseRead;
		const readStarted = new Promise((resolve) => {
			releaseRead = resolve;
		});
		let readGateResolve;
		const readGate = new Promise((resolve) => {
			readGateResolve = resolve;
		});

		const loader = createBookmarkLoader({
			env: { BOOKMARKS_DATA_PATH: filePath },
			readFile: async (p, encoding) => {
				readCalls += 1;
				releaseRead();
				await readGate;
				return fs.readFile(p, encoding);
			},
		});

		try {
			const p1 = loader.loadBookmarkData();
			const p2 = loader.loadBookmarkData();
			const p3 = loader.loadBookmarkData();

			await readStarted;
			readGateResolve();

			const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
			assert.equal(readCalls, 1);
			assert.equal(r1.bookmarks[0].id, "42");
			assert.deepEqual(r2, r1);
			assert.deepEqual(r3, r1);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("does not permanently cache torn shadow metadata and recovers on next consistent write", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-cache-torn-"));
		const filePath = path.join(tmpDir, "Bookmarks");

		const consistentChunks = makeConsistentChunks(
			{
				bookmarks: {
					10: { tags: ["consistent"], summary: "Good metadata" },
				},
				folders: {},
			},
			25,
		);
		assert.ok(consistentChunks.length >= 2);

		// Write torn snapshot (missing second chunk)
		await fs.writeFile(
			filePath,
			buildChromeBookmarksJson({
				bookmarks: [{ id: "10", title: "Torn Test", url: "https://torn.test" }],
				metadataChunks: [consistentChunks[0]],
			}),
			"utf-8",
		);

		let readCalls = 0;
		const loader = createBookmarkLoader({
			env: { BOOKMARKS_DATA_PATH: filePath },
			readFile: async (p, encoding) => {
				readCalls += 1;
				return fs.readFile(p, encoding);
			},
		});

		try {
			const tornResult1 = await loader.loadBookmarkData();
			assert.equal(readCalls, 1);
			assert.equal(tornResult1.bookmarks.length, 1);
			assert.deepEqual(tornResult1.bookmarks[0].tags, []);

			// Because torn snapshot was not cached, a second call retries readFile
			const tornResult2 = await loader.loadBookmarkData();
			assert.equal(readCalls, 2);
			assert.deepEqual(tornResult2.bookmarks[0].tags, []);

			// Now write consistent chunks
			await fs.writeFile(
				filePath,
				buildChromeBookmarksJson({
					bookmarks: [
						{ id: "10", title: "Torn Test", url: "https://torn.test" },
					],
					metadataChunks: consistentChunks,
				}),
				"utf-8",
			);

			const recovered = await loader.loadBookmarkData();
			assert.equal(readCalls, 3);
			assert.deepEqual(recovered.bookmarks[0].tags, ["consistent"]);
			assert.equal(recovered.bookmarks[0].summary, "Good metadata");

			// Now it IS cached
			const cached = await loader.loadBookmarkData();
			assert.equal(readCalls, 3);
			assert.deepEqual(cached, recovered);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("clears cached auto-detected path on ENOENT, re-runs auto-detection, and returns empty when missing", async () => {
		const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "bm-cache-home-"));
		const chromeDir = path.join(
			fakeHome,
			".config",
			"google-chrome",
			"Default",
		);
		await fs.mkdir(chromeDir, { recursive: true });
		const chromeBookmarksPath = path.join(chromeDir, "Bookmarks");

		await fs.writeFile(
			chromeBookmarksPath,
			buildChromeBookmarksJson({
				bookmarks: [
					{ id: "7", title: "Auto Detected", url: "https://auto.test" },
				],
			}),
			"utf-8",
		);

		let readCalls = 0;
		const loader = createBookmarkLoader({
			env: { HOME: fakeHome, LOCALAPPDATA: "" },
			readFile: async (p, encoding) => {
				readCalls += 1;
				return fs.readFile(p, encoding);
			},
		});

		try {
			const first = await loader.loadBookmarkData();
			assert.equal(readCalls, 1);
			assert.equal(first.bookmarks.length, 1);
			assert.equal(first.bookmarks[0].title, "Auto Detected");

			// Cached hit
			const second = await loader.loadBookmarkData();
			assert.equal(readCalls, 1);
			assert.deepEqual(second, first);

			// Delete the auto-detected file
			await fs.unlink(chromeBookmarksPath);

			const afterDelete = await loader.loadBookmarkData();
			assert.deepEqual(afterDelete, { bookmarks: [], folders: [] });

			// Recreate the file — re-running auto-detection should find it again
			await fs.writeFile(
				chromeBookmarksPath,
				buildChromeBookmarksJson({
					bookmarks: [
						{ id: "8", title: "Recreated", url: "https://recreated.test" },
					],
				}),
				"utf-8",
			);

			const recreated = await loader.loadBookmarkData();
			assert.equal(readCalls, 2);
			assert.equal(recreated.bookmarks.length, 1);
			assert.equal(recreated.bookmarks[0].title, "Recreated");
		} finally {
			await fs.rm(fakeHome, { recursive: true, force: true });
		}
	});

	it("serves all four MCP tools over stdio and reflects live file updates", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-mcp-stdio-"));
		const filePath = path.join(tmpDir, "Bookmarks");
		await fs.writeFile(
			filePath,
			buildChromeBookmarksJson({
				folders: [{ id: "10", name: "Databases" }],
				bookmarks: [
					{
						id: "101",
						title: "Postgres Guide",
						url: "https://postgres.test",
						folderId: "10",
					},
				],
				metadataChunks: makeConsistentChunks({
					bookmarks: {
						101: {
							tags: ["sql", "postgres"],
							summary: "Administering a SQL database",
						},
					},
					folders: {
						10: { promptContext: "Database administration guides" },
					},
				}),
			}),
			"utf-8",
		);

		const serverPath = path.resolve(
			path.dirname(new URL(import.meta.url).pathname),
			"../dist/index.js",
		);
		const child = spawn(process.execPath, [serverPath], {
			env: { ...process.env, BOOKMARKS_DATA_PATH: filePath },
			stdio: ["pipe", "pipe", "pipe"],
		});

		let buffer = "";
		const pending = new Map();
		child.stdout.on("data", (chunk) => {
			buffer += chunk.toString("utf-8");
			let nl = buffer.indexOf("\n");
			while (nl !== -1) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (line) {
					const msg = JSON.parse(line);
					const resolve = pending.get(msg.id);
					if (resolve) {
						pending.delete(msg.id);
						resolve(msg);
					}
				}
				nl = buffer.indexOf("\n");
			}
		});

		let nextId = 1;
		const rpc = (method, params) => {
			const id = nextId++;
			return new Promise((resolve) => {
				pending.set(id, resolve);
				child.stdin.write(
					`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
				);
			});
		};

		try {
			await rpc("initialize", {
				protocolVersion: "2024-11-05",
				capabilities: {},
				clientInfo: { name: "test", version: "1.0.0" },
			});

			const searchRes = await rpc("tools/call", {
				name: "search_bookmarks",
				arguments: { query: "sql database" },
			});
			const searchItems = JSON.parse(searchRes.result.content[0].text);
			assert.equal(searchItems.length, 1);
			assert.equal(searchItems[0].id, "101");

			const foldersRes = await rpc("tools/call", {
				name: "list_folders",
				arguments: {},
			});
			const folders = JSON.parse(foldersRes.result.content[0].text);
			assert.ok(
				folders.some(
					(f) =>
						f.id === "10" &&
						f.promptContext === "Database administration guides",
				),
			);

			const getRes = await rpc("tools/call", {
				name: "get_bookmark",
				arguments: { id: "https://postgres.test" },
			});
			const bm = JSON.parse(getRes.result.content[0].text);
			assert.equal(bm.title, "Postgres Guide");

			const allRes = await rpc("tools/call", {
				name: "get_all_bookmarks",
				arguments: { folderId: "10" },
			});
			const allItems = JSON.parse(allRes.result.content[0].text);
			assert.equal(allItems.length, 1);

			// Update file on disk and verify next tool call sees it immediately
			const tempPath = path.join(tmpDir, "Bookmarks.next");
			await fs.writeFile(
				tempPath,
				buildChromeBookmarksJson({
					folders: [{ id: "10", name: "Databases" }],
					bookmarks: [
						{
							id: "101",
							title: "Postgres Guide",
							url: "https://postgres.test",
							folderId: "10",
						},
						{
							id: "102",
							title: "SQLite Internals",
							url: "https://sqlite.test",
							folderId: "10",
						},
					],
				}),
				"utf-8",
			);
			await fs.rename(tempPath, filePath);

			const updatedRes = await rpc("tools/call", {
				name: "search_bookmarks",
				arguments: { query: "sqlite" },
			});
			const updatedItems = JSON.parse(updatedRes.result.content[0].text);
			assert.equal(updatedItems.length, 1);
			assert.equal(updatedItems[0].id, "102");

			// Clean exit on stdin EOF
			child.stdin.end();
			const exitCode = await new Promise((resolve) =>
				child.on("exit", resolve),
			);
			assert.equal(exitCode, 0);
		} finally {
			child.kill();
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
