/**
 * Test Sync Storage and Legacy Migration
 */
import {
	chunkPayload,
	reassembleChunks,
	type SyncPayload,
} from "../src/services/syncStorage";

function runChunkTest() {
	console.log("--- Test 1: Chunking and Reassembly ---");
	const mockPayload: SyncPayload = {
		version: 1,
		updatedAt: Date.now(),
		bookmarks: {},
		folders: {
			"f-1": { promptContext: "Engineering and TypeScript resources" },
			"f-2": { promptContext: "Machine learning papers and guides" },
		},
	};

	for (let i = 0; i < 150; i++) {
		mockPayload.bookmarks[`bm-${i}`] = {
			tags: ["dev", "ai", `topic-${i % 10}`],
			summary: `This is a detailed AI-generated summary for bookmark ${i} covering state management, synchronization, and embeddings across distributed systems.`,
			manuallyAssigned: i % 2 === 0,
			ignoredDead: false,
			aiFailed: false,
		};
	}

	const rawJson = JSON.stringify(mockPayload);
	console.log(`Generated payload size: ${rawJson.length} characters`);

	const chunks = chunkPayload(mockPayload, 1000);
	console.log(`Chunked into: ${chunks.length} pieces (max 1000 chars each)`);

	const formattedChunks = chunks.map((data, index) => ({
		index,
		total: chunks.length,
		data,
	}));

	formattedChunks.sort(() => Math.random() - 0.5);

	const reassembled = reassembleChunks(formattedChunks);
	if (!reassembled) {
		throw new Error("FAILED: Reassembly returned null");
	}

	if (JSON.stringify(reassembled) !== rawJson) {
		throw new Error("FAILED: Reassembled JSON does not match original");
	}

	console.log("SUCCESS: Chunking and Reassembly is 100% loss-less.");
}

runChunkTest();
