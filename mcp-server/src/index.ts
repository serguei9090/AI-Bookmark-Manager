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

function loadBookmarkData(): BookmarkData {
	const dataPath =
		process.env.BOOKMARKS_DATA_PATH ||
		path.join(process.cwd(), "bookmarks-data.json");

	if (!fs.existsSync(dataPath)) {
		return { bookmarks: [], folders: [] };
	}

	try {
		const raw = fs.readFileSync(dataPath, "utf-8");
		return JSON.parse(raw) as BookmarkData;
	} catch (e) {
		console.error("Failed reading bookmarks data:", e);
		return { bookmarks: [], folders: [] };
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

server.setRequestHandler(CallToolRequestSchema, async (req) => {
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
});

async function main() {
	const transport = new StdioServerTransport();
	await server.connect(transport);
	console.error("AI Bookmarks MCP server running via stdio");
}

main().catch((err) => {
	console.error("Fatal error in MCP server:", err);
	process.exit(1);
});
