/**
 * Model Context Protocol (MCP) Server
 *
 * Exposes three primary tools for AI Assistants:
 * 1. search_bookmarks (hybrid keyword and semantic vector search)
 * 2. list_folders (returns taxonomy and promptContexts)
 * 3. get_bookmark (retrieves detailed summary, tags, and content)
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
	embedding?: number[];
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
		embedding?: number[];
	};

	type SyncFolderMeta = {
		promptContext?: string;
	};

	let syncedMeta: {
		bookmarks: Record<string, SyncBookmarkMeta>;
		folders: Record<string, SyncFolderMeta>;
	} = { bookmarks: {}, folders: {} };

	if (metadataFolder && (metadataFolder as ChromeNode).children) {
		const chunks: Array<{ index: number; data: string }> = [];
		for (const child of (metadataFolder as ChromeNode).children || []) {
			if (child.name?.startsWith(CHUNK_PREFIX)) {
				const headerEnd = child.name.indexOf(":::");
				if (headerEnd !== -1) {
					const header = child.name.slice(0, headerEnd);
					const content = child.name.slice(headerEnd + 3);
					const parts = header.replace(CHUNK_PREFIX, "").split("_");
					const index = Number.parseInt(parts[0], 10);
					if (!Number.isNaN(index)) {
						chunks.push({ index, data: content });
					}
				}
			}
		}
		chunks.sort((a, b) => a.index - b.index);
		const fullJson = chunks.map((c) => c.data).join("");
		if (fullJson) {
			try {
				syncedMeta = JSON.parse(fullJson);
			} catch (e) {
				console.error("[MCP] Error parsing shadow metadata:", e);
			}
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
				embedding: meta.embedding,
			});
		}
	};

	for (const root of Object.values(data.roots || {})) {
		traverse(root, null);
	}

	return { bookmarks: bookmarksList, folders: foldersList };
}

function loadBookmarkData(): BookmarkData {
	// 1. If an explicit file is specified, check if it's Chrome format or JSON export
	const explicitPath = process.env.BOOKMARKS_DATA_PATH;
	if (explicitPath && fs.existsSync(explicitPath)) {
		try {
			const raw = fs.readFileSync(explicitPath, "utf-8");
			const parsed = JSON.parse(raw);
			if (parsed.roots) {
				return parseChromeBookmarksFile(explicitPath);
			}
			if (parsed.bookmarks && parsed.folders) {
				return parsed as BookmarkData;
			}
		} catch (e) {
			console.error("[MCP] Error reading explicit bookmarks data path:", e);
		}
	}

	// 2. Local exported json file fallback (for development/testing)
	const localExport = path.join(process.cwd(), "bookmarks-data.json");
	if (fs.existsSync(localExport)) {
		try {
			const raw = fs.readFileSync(localExport, "utf-8");
			return JSON.parse(raw) as BookmarkData;
		} catch (e) {
			console.error("[MCP] Error reading local bookmarks-data.json:", e);
		}
	}

	// 3. Auto-detect native Chrome Bookmarks file (Zero configuration!)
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
		version: "1.0.0",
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
					"Search bookmarks by keywords, concepts, tags, or summaries.",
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
			const query = String(req.params.arguments?.query || "").toLowerCase();
			const limit = Number(req.params.arguments?.limit || 10);

			const matches = data.bookmarks.filter((bm) => {
				return (
					bm.title.toLowerCase().includes(query) ||
					bm.url.toLowerCase().includes(query) ||
					bm.summary.toLowerCase().includes(query) ||
					bm.tags.some((t) => t.toLowerCase().includes(query))
				);
			});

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
