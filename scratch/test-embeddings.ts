/**
 * Test Embeddings and Cosine Similarity
 */

import { cosineSimilarity } from "../src/services/embeddingService";

function runCosineTests() {
	console.log("--- Test: Cosine Similarity ---");

	// 1. Identical vectors should yield similarity 1.0
	const vecA = [0.5, 0.5, 0.5, 0.5];
	const sameSim = cosineSimilarity(vecA, vecA);
	if (Math.abs(sameSim - 1.0) > 1e-6) {
		throw new Error(`Failed identical vector similarity: expected 1.0, got ${sameSim}`);
	}
	console.log("PASSED: Identical vectors => 1.0");

	// 2. Orthogonal vectors should yield 0.0
	const vecOrtho1 = [1, 0, 0, 0];
	const vecOrtho2 = [0, 1, 0, 0];
	const orthoSim = cosineSimilarity(vecOrtho1, vecOrtho2);
	if (Math.abs(orthoSim - 0.0) > 1e-6) {
		throw new Error(`Failed orthogonal vector similarity: expected 0.0, got ${orthoSim}`);
	}
	console.log("PASSED: Orthogonal vectors => 0.0");

	// 3. Ranking test
	const query = [0.9, 0.8, 0.1, 0.1];
	const docA = [0.85, 0.75, 0.2, 0.1]; // Highly related
	const docB = [0.1, 0.2, 0.9, 0.8]; // Unrelated

	const simA = cosineSimilarity(query, docA);
	const simB = cosineSimilarity(query, docB);

	console.log(`Similarity Doc A (related): ${simA.toFixed(4)}`);
	console.log(`Similarity Doc B (unrelated): ${simB.toFixed(4)}`);

	if (simA <= simB) {
		throw new Error("Failed semantic ranking assertion");
	}
	console.log("PASSED: Related document ranked higher than unrelated.");
}
	try {
	runCosineTests();
	console.log("\nALL EMBEDDING TESTS PASSED!");
	process.exit(0);
} catch (err) {
	console.error("Test failed:", err);
	process.exit(1);
}
