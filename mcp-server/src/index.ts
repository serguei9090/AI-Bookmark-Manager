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
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
	type Bookmark,
	type BookmarkData,
	getSearchHaystacks,
	loadBookmarkData,
} from "./bookmarkCache.js";

function countMatchingTerms(
	haystack: string,
	terms: readonly string[],
): number {
	let score = 0;
	for (let i = 0; i < terms.length; i++) {
		if (haystack.includes(terms[i])) {
			score += 1;
		}
	}
	return score;
}

/**
 * Score bookmarks by how many query terms appear anywhere in their
 * pre-normalized searchable text, returning up to `limit` top matches
 * while preserving original order on score ties.
 */
export function searchBookmarks(
	data: BookmarkData,
	rawQuery: string,
	limit: number,
): Bookmark[] {
	if (Number.isNaN(limit) || limit <= 0 || data.bookmarks.length === 0) {
		return [];
	}

	const effectiveLimit = Number.isFinite(limit)
		? Math.floor(limit)
		: data.bookmarks.length;
	if (effectiveLimit <= 0) {
		return [];
	}

	const terms = rawQuery
		.toLowerCase()
		.split(/\s+/u)
		.filter((t) => t.length > 0);
	if (terms.length === 0) {
		return [];
	}

	const maxScore = terms.length;
	const buckets: Bookmark[][] = Array.from({ length: maxScore + 1 }, () => []);
	const haystacks = getSearchHaystacks(data);
	const { bookmarks } = data;
	const maxBucket = buckets[maxScore];

	for (let i = 0; i < bookmarks.length; i++) {
		const score = countMatchingTerms(haystacks[i], terms);
		if (score === 0) continue;

		const bucket = buckets[score];
		if (bucket.length < effectiveLimit) {
			bucket.push(bookmarks[i]);
			if (score === maxScore && maxBucket.length === effectiveLimit) {
				break;
			}
		}
	}

	const results: Bookmark[] = [];
	for (
		let score = maxScore;
		score >= 1 && results.length < effectiveLimit;
		score--
	) {
		const bucket = buckets[score];
		for (let i = 0; i < bucket.length && results.length < effectiveLimit; i++) {
			results.push(bucket[i]);
		}
	}

	return results;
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
		const data = await loadBookmarkData();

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
			const limit = Number(req.params.arguments?.limit || 10);
			const matches = searchBookmarks(data, rawQuery, limit);

			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(matches, null, 2),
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

function isDirectExecution(): boolean {
	const entry = process.argv[1];
	if (!entry || !fs.existsSync(entry)) return false;
	try {
		return (
			fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
		);
	} catch (error) {
		console.error("[MCP] Failed to resolve entrypoint path:", error);
		return false;
	}
}

if (isDirectExecution()) {
	main().catch((err) => {
		console.error("Fatal error in MCP server:", err);
		process.exit(1);
	});
}
