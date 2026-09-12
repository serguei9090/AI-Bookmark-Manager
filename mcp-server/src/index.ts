#!/usr/bin/env node
/**
 * Model Context Protocol (MCP) Server
 *
 * Exposes three primary tools for AI Assistants:
 * 1. search_bookmarks (multi-term keyword search over title/url/tags/summary)
 * 2. list_folders (returns taxonomy and promptContexts)
 * 3. get_bookmark (retrieves tags, summary, and metadata by ID or URL)
 *
 * Reads Chrome's native Bookmarks file directly (auto-detected per OS) —
 * tags and summaries ride along via the extension's shadow-folder sync, so
 * this needs zero setup. Embeddings are extension-only (local search box,
 * chrome.storage.local) and never leave the browser — an LLM agent calling
 * this server can already rephrase/retry queries itself, so vector search
 * here would duplicate reasoning the caller already does.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

interface Bookmark {
	id: string;
	title: string;
	url: string;
	folderId: string | null;
	tags: string[];
	summary: string;
	dateAdded: number;
}

interface Folder {
	id: string;
	parentId: string | null;
	name: string;
	promptContext: string;
}

interface BookmarkData {
	bookmarks: Bookmark[];
	folders: Folder[];
}

const CHUNK_PREFIX = "bm_meta_v1_";
const METADATA_FOLDER_NAME = ".ai_bookmark_metadata";

type ChromeNode = {
	id: string;
	name: string;
	type: "url" | "folder";
	url?: string;
	children?: ChromeNode[];
	date_added?: string;
};

type ChromeBookmarksFile = {
	roots: Record<string, ChromeNode>;
	version: number;
};

function getDefaultChromeBookmarksPath(): string | null {
	const home = process.env.HOME || process.env.USERPROFILE || "";
	const localAppData = process.env.LOCALAPPDATA || "";

	const candidates = [
		path.join(
			localAppData,
			"Google",
			"Chrome",
			"User Data",
			"Default",
			"Bookmarks",
		),
		path.join(
			home,
			"Library",
			"Application Support",
			"Google",
			"Chrome",
			"Default",
			"Bookmarks",
		),
		path.join(home, ".config", "google-chrome", "Default", "Bookmarks"),
		path.join(
			localAppData,
			"Microsoft",
			"Edge",
			"User Data",
			"Default",
			"Bookmarks",
		),
		path.join(
			localAppData,
			"BraveSoftware",
			"Brave-Browser",
			"User Data",
			"Default",
			"Bookmarks",
		),
	];

	for (const p of candidates) {
		if (p && fs.existsSync(p)) return p;
	}
	return null;
}

function parseChromeBookmarksFile(filePath: string): BookmarkData {
	const raw = fs.readFileSync(filePath, "utf-8");
	const data = JSON.parse(raw) as ChromeBookmarksFile;

	let metadataFolder: ChromeNode | null = null;
	const findMetaFolder = (node: ChromeNode) => {
		if (node.type === "folder" && node.name === METADATA_FOLDER_NAME) {
			metadataFolder = node;
			return;
		}
		if (node.children) {
			for (const child of node.children) findMetaFolder(child);
		}
	};

	for (const root of Object.values(data.roots || {})) {
		findMetaFolder(root);
	}

	type SyncBookmarkMeta = {
		tags?: string[];
		summary?: string;
	};

	type SyncFolderMeta = {
		promptContext?: string;
	};

	let syncedMeta: {
		bookmarks: Record<string, SyncBookmarkMeta>;
		folders: Record<string, SyncFolderMeta>;
	} = { bookmarks: {}, folders: {} };

	if (metadataFolder && (metadataFolder as ChromeNode).children) {
		const chunks: Array<{ index: number; total: number; data: string }> = [];
		for (const child of (metadataFolder as ChromeNode).children || []) {
			if (child.name?.startsWith(CHUNK_PREFIX)) {
				const headerEnd = child.name.indexOf(":::");
				if (headerEnd !== -1) {
					const header = child.name.slice(0, headerEnd);
					const content = child.name.slice(headerEnd + 3);
					const parts = header.replace(CHUNK_PREFIX, "").split("_");
					const index = Number.parseInt(parts[0], 10);
					const total = Number.parseInt(parts[1], 10);
					if (!Number.isNaN(index) && !Number.isNaN(total)) {
						chunks.push({ index, total, data: content });
					}
				}
			}
		}

		// Guard against a torn read: the extension deletes and recreates chunk
		// nodes one Chrome API call at a time with no locking, so reading mid
		// -write (or racing another device's sync) can see a mix of two
		// different writes' chunks. Only reconstruct from a complete,
		// self-consistent set — same validation as the extension's own
		// reassembleChunks() in src/services/syncStorage.ts.
		const isConsistent =
			chunks.length > 0 &&
			chunks.every((c) => c.total === chunks[0].total) &&
			new Set(chunks.map((c) => c.index)).size === chunks[0].total;

		if (isConsistent) {
			chunks.sort((a, b) => a.index - b.index);
			const fullJson = chunks.map((c) => c.data).join("");
			try {
				syncedMeta = JSON.parse(fullJson);
			} catch (e) {
				console.error("[MCP] Error parsing shadow metadata:", e);
			}
		} else if (chunks.length > 0) {
			console.error(
				"[MCP] Shadow metadata chunk set is inconsistent (torn read) — ignoring until the next sync.",
			);
		}
	}

	const bookmarksList: Bookmark[] = [];
	const foldersList: Folder[] = [];

	const traverse = (node: ChromeNode, parentId: string | null) => {
		if (node.name === METADATA_FOLDER_NAME) return;

		if (node.type === "folder") {
			if (node.id !== "0") {
				const meta = syncedMeta.folders[node.id] || {};
				foldersList.push({
					id: node.id,
					parentId,
					name: node.name,
					promptContext: meta.promptContext || "",
				});
			}
			if (node.children) {
				for (const child of node.children) traverse(child, node.id);
			}
		} else if (node.type === "url") {
			const meta = syncedMeta.bookmarks[node.id] || {};
			bookmarksList.push({
				id: node.id,
				title: node.name,
				url: node.url || "",
				folderId: parentId,
				tags: meta.tags || [],
				summary: meta.summary || "",
				dateAdded: Number(node.date_added) || Date.now(),
			});
		}
	};

	for (const root of Object.values(data.roots || {})) {
		traverse(root, null);
	}

	return {
		bookmarks: bookmarksList,
		folders: foldersList,
	};
}

function loadBookmarkData(): BookmarkData {
	// Optional override, e.g. a non-default Chrome profile path.
	const explicitPath = process.env.BOOKMARKS_DATA_PATH;
	if (explicitPath && fs.existsSync(explicitPath)) {
		try {
			return parseChromeBookmarksFile(explicitPath);
		} catch (e) {
			console.error("[MCP] Error reading explicit bookmarks data path:", e);
		}
	}

	// Auto-detect native Chrome Bookmarks file (zero configuration).
	const chromePath = getDefaultChromeBookmarksPath();
	if (chromePath && fs.existsSync(chromePath)) {
		try {
			return parseChromeBookmarksFile(chromePath);
		} catch (e) {
			console.error("[MCP] Error auto-parsing Chrome Bookmarks:", e);
		}
	}

	return { bookmarks: [], folders: [] };
}

const server = new Server(
	{
		name: "ai-bookmarks",
		version: "1.2.0",
	},
	{
		capabilities: {
			tools: {},
		},
	},
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
	return {
		tools: [
			{
				name: "search_bookmarks",
				description:
					"Search bookmarks by keywords, tags, or summaries. Matches are " +
					"scored by how many of the query's individual words appear across " +
					"title/url/tags/summary, so try specific, literal terms — rephrase " +
					"or retry with synonyms if the first query comes back empty.",
				inputSchema: {
					type: "object",
					properties: {
						query: { type: "string", description: "Search query or topic" },
						limit: {
							type: "number",
							description: "Maximum results (default: 10)",
						},
					},
					required: ["query"],
				},
			},
			{
				name: "get_all_bookmarks",
				description:
					"Returns every bookmark (id, title, url, tags, summary, folderId) " +
					"in one call, with no search filtering. Use this to read the whole " +
					"library at once — e.g. to reason over it yourself, or to answer " +
					"something search_bookmarks' word-matching would miss.",
				inputSchema: {
					type: "object",
					properties: {
						folderId: {
							type: "string",
							description: "Optional: only bookmarks directly in this folder",
						},
					},
				},
			},
			{
				name: "list_folders",
				description:
					"Lists all bookmark folders and their AI-organization prompt contexts.",
				inputSchema: {
					type: "object",
					properties: {},
				},
			},
			{
				name: "get_bookmark",
				description: "Gets full details of a specific bookmark by ID or URL.",
				inputSchema: {
					type: "object",
					properties: {
						id: { type: "string", description: "Bookmark ID or URL" },
					},
					required: ["id"],
				},
			},
		],
	};
});

server.setRequestHandler(
	CallToolRequestSchema,
	async (req: {
		params: { name: string; arguments?: Record<string, unknown> };
	}) => {
		const data = loadBookmarkData();

		if (req.params.name === "get_all_bookmarks") {
			const folderId = req.params.arguments?.folderId
				? String(req.params.arguments.folderId)
				: null;
			const bookmarks = folderId
				? data.bookmarks.filter((b) => b.folderId === folderId)
				: data.bookmarks;

			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(bookmarks, null, 2),
					},
				],
			};
		}

		if (req.params.name === "list_folders") {
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(data.folders, null, 2),
					},
				],
			};
		}

		if (req.params.name === "get_bookmark") {
			const id = String(req.params.arguments?.id || "");
			const found = data.bookmarks.find((b) => b.id === id || b.url === id);

			if (!found) {
				return {
					content: [
						{
							type: "text",
							text: `No bookmark found matching '${id}'`,
						},
					],
				};
			}

			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(found, null, 2),
					},
				],
			};
		}

		if (req.params.name === "search_bookmarks") {
			const rawQuery = String(req.params.arguments?.query || "");
			const terms = rawQuery
				.toLowerCase()
				.split(/\s+/)
				.filter((t) => t.length > 0);
			const limit = Number(req.params.arguments?.limit || 10);

			// Score by how many distinct query terms appear anywhere in the
			// bookmark's searchable text, rather than requiring the whole query
			// as one literal substring — "manage sql database" then matches a
			// summary that says "administering a SQL database" even though the
			// phrasing differs.
			const scoreBookmark = (bm: Bookmark): number => {
				const haystack = [bm.title, bm.url, bm.summary, ...bm.tags]
					.join(" ")
					.toLowerCase();
				return terms.reduce(
					(score, term) => score + (haystack.includes(term) ? 1 : 0),
					0,
				);
			};

			const matches = data.bookmarks
				.map((bm) => ({ bm, score: scoreBookmark(bm) }))
				.filter((item) => item.score > 0)
				.sort((a, b) => b.score - a.score)
				.map((item) => item.bm);

			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(matches.slice(0, limit), null, 2),
					},
				],
			};
		}

		return {
			content: [
				{
					type: "text",
					text: `Unknown tool: ${req.params.name}`,
				},
			],
		};
	},
);

async function main() {
	const transport = new StdioServerTransport();
	await server.connect(transport);
	console.error("AI Bookmarks MCP server running via stdio");
}

main().catch((err) => {
	console.error("Fatal error in MCP server:", err);
	process.exit(1);
});
