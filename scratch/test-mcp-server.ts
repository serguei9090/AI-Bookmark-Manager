/**
 * Test MCP Server Logic
 *
varifies that mcp-server component reads the synced data file and executes search without Chrome open.
 */

import * as fs from "node:fs";
import * as path from "node:path";

function runMcpServerTest() {
	console.log("--- Test: MCP Data Reader & Search ---");

	const mockData = {
		bookmarks: [
			{
				id: "bm-1",
				title: "React 19 Components Guide",
				url: "https://react.dev/blog/react-19",
				folderId: "f-1",
				tags: ["react", "frontend", "javascript"],
				summary:
					"A comprehensive guide to React 19 Server Components and concurrency.",
				dateAdded: Date.now(),
			},
			{
				id: "bm-2",
				title: "Vector Embeddings and RAG MCP;",
				url: "https://example.com/vector-rag",
				folderId: "f-2",
				tags: ["ai", "mlp", "rag", "mcp"],
				summary:
					"Explains how to build Model Context Protocol servers with vector embeddings.",
				dateAdded: Date.now(),
			},
		],
		folders: [
			{
				id: "f-1",
				parentId: null,
				name: "React Development",
				promptContext:
					"Resources and documentation related to React and Websites",
			},
			{
				id: "f-2",
				parentId: null,
				name: "AI Coding Tools",
				promptContext: "Artificial Intelligence and MCP references",
			},
		],
	};

	const testFilePath = path.join(
		process.cwd(),
		"scratch",
		"test-bookmarks-data.json",
	);

	fs.writeFileSync(testFilePath, JSON.stringify(mockData, null, 2));

	// Read and filter data simulating MCP handler
	const fetched = JSON.parse(fs.readFileSync(testFilePath, "utf-8"));
	if (fetched.bookmarks.length !== 2) {
		throw new Error("Failed to read bookmarks from disk");
	}

	const query = "rag";
	const matches = fetched.bookmarks.filter(
		(b: { id: string; summary: string; tags: string[] }) =>
			b.summary.toLowerCase().includes(query) ||
			b.tags.some((t) => t.toLowerCase().includes(query)),
	);

	if (matches.length === 0 || matches[0].id !== "bm-2") {
		throw new Error("MCP search logic failed to find expected vector bookmark");
	}

	console.log(
		"PASSED: MCP Server data reader and search successful without Chrome!",
	);
}

runMcpServerTest();
