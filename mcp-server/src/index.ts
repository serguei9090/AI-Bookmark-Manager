#!/usr/bin/env node
/**
 * Model Context Protocol (MCP) Server
 *
 * Exposes three primary tools for AI Assistants:
 * 1. search_bookmarks (hybrid keyword and semantic vector search, when the
 *    extension's semantic search toggle is on and bookmarks are indexed)
 * 2. list_folders (returns taxonomy and promptContexts)
 * 3. get_bookmark (retrieves tags, summary, and metadata by ID or URL)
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

/** Mirrors the extension's semantic-search toggle, synced via the shadow folder. */
interface SearchSettingsMeta {
	semanticSearchEnabled?: boolean;
	embeddingProvider?: "gemini" | "local";
}

interface BookmarkData {
	bookmarks: Bookmark[];
	folders: Folder[];
	searchSettings?: SearchSettingsMeta;
}

const CHUNK_PREFIX = "bm_meta_v1_";
const METADATA_FOLDER_NAME = ".ai_bookmark_metadata";
/** Must match LOCAL_MODEL_ID in src/services/embeddingService.ts so query
 * vectors and synced bookmark vectors live in the same embedding space. */
const LOCAL_MODEL_ID = "Xenova/all-MiniLM-L6-v2";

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
		searchSettings?: SearchSettingsMeta;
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
				embedding: meta.embedding,
			});
		}
	};

	for (const root of Object.values(data.roots || {})) {
		traverse(root, null);
	}

	return {
		bookmarks: bookmarksList,
		folders: foldersList,
		searchSettings: syncedMeta.searchSettings,
	};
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

/** Cosine similarity between two equal-length float vectors. */
function cosineSimilarity(a: number[], b: number[]): number {
	if (!a || !b || a.length !== b.length || a.length === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		normA += a[i] * a[i];
		normB += b[i] * b[i];
	}
	if (normA === 0 || normB === 0) return 0;
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

type FeatureExtractor = (
	text: string,
	options: { pooling: "mean"; normalize: boolean },
) => Promise<{ data: Float32Array | number[] }>;

let localExtractorPromise: Promise<FeatureExtractor> | null = null;

/**
 * Lazily loads the local MiniLM model. MCP is called by external agents
 * (Claude Desktop, Antigravity, Cursor, ...) that need a self-contained
 * search tool — it deliberately never depends on the bookmark extension's
 * own AI provider/API keys (those are for a separate concern: auto-sort and
 * tagging). The query is always embedded locally, at no cost and no
 * network dependency once this model is cached.
 */
function getLocalExtractor(): Promise<FeatureExtractor> {
	if (!localExtractorPromise) {
		localExtractorPromise = import("@huggingface/transformers").then(
			async ({ pipeline, env }) => {
				env.allowLocalModels = false;
				const extractor = await pipeline("feature-extraction", LOCAL_MODEL_ID);
				return extractor as unknown as FeatureExtractor;
			},
		);
	}
	return localExtractorPromise;
}

/**
 * Embeds the search query locally so results can be scored against the
 * bookmark vectors synced from the shadow folder. Returns null (never a
 * fabricated vector) when semantic search is off or embedding fails, so
 * callers fall back to plain keyword matching.
 *
 * Note: this only produces matches against bookmarks that were themselves
 * indexed with the Local ONNX provider (384-dim, same model). Bookmarks
 * indexed via the extension's Gemini provider (768-dim) won't line up with
 * this query vector — they're excluded by the dimension check in the caller
 * and fall back to keyword matching for those specific bookmarks.
 */
async function embedQueryIfEnabled(
	query: string,
	searchSettings: SearchSettingsMeta | undefined,
): Promise<number[] | null> {
	if (!searchSettings?.semanticSearchEnabled) return null;

	try {
		const extractor = await getLocalExtractor();
		const output = await extractor(query, { pooling: "mean", normalize: true });
		return Array.from(output.data);
	} catch (e) {
		console.error("[MCP] Local query embedding failed:", e);
		return null;
	}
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
					"Search bookmarks by keywords, concepts, tags, or summaries. Uses " +
					"semantic vector search (matching the embedding provider configured " +
					"in the extension) when semantic search is enabled there and " +
					"bookmarks have been indexed; otherwise falls back to keyword matching.",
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
			const rawQuery = String(req.params.arguments?.query || "");
			const query = rawQuery.toLowerCase();
			const limit = Number(req.params.arguments?.limit || 10);

			const keywordMatch = (bm: Bookmark) =>
				bm.title.toLowerCase().includes(query) ||
				bm.url.toLowerCase().includes(query) ||
				bm.summary.toLowerCase().includes(query) ||
				bm.tags.some((t) => t.toLowerCase().includes(query));

			const queryEmbedding = await embedQueryIfEnabled(
				rawQuery,
				data.searchSettings,
			);

			let matches: Bookmark[];
			if (queryEmbedding && queryEmbedding.length > 0) {
				matches = data.bookmarks
					.map((bm) => {
						const keywordScore = keywordMatch(bm) ? 0.5 : 0;
						const vectorScore =
							bm.embedding && bm.embedding.length === queryEmbedding.length
								? Math.max(0, cosineSimilarity(queryEmbedding, bm.embedding))
								: 0;
						return { bm, score: Math.max(keywordScore, vectorScore) };
					})
					.filter((item) => item.score > 0.15)
					.sort((a, b) => b.score - a.score)
					.map((item) => item.bm);
			} else {
				matches = data.bookmarks.filter(keywordMatch);
			}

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
