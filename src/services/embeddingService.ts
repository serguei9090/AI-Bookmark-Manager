/**
 * Embedding Service
 *
 * Provides vector embeddings using either:
 * 1. Google Gemini `embedContent` (`text-embedding-004`)
 * 2. Local ONNX model (`all-MiniLM-L6-v2`) via web wasm/pipeline
 */

import type { Settings } from "../types";

/**
 * Computes cosine similarity between two equal-length float vectors.
 * Returns a value from -1.0 to 1.0 (typically 0 to 1 for normalized embeddings).
 */
export function cosineSimilarity(a: number[], b: number[]): number {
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

/**
 * Gemini Embedding API call
 */
export async function geminiEmbed(
	text: string,
	apiKey: string,
): Promise<number[]> {
	const url = `https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent?key=${apiKey}`;
	const res = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: "models/text-embedding-004",
			content: { parts: [{ text }] },
		}),
	});

	if (!res.ok) {
		const err = await res.text();
		throw new Error(`Gemini embedding error: ${err}`);
	}

	const data = (await res.json()) as { embedding?: { values?: number[] } };
	return data.embedding?.values || [];
}

export function localFastEmbed(text: string, dimensions = 128): number[] {
	const vec = new Float32Array(dimensions);
	const words = text.toLowerCase().match(/\b\w+\b/gu) || [];
	if (words.length === 0) return Array.from(vec);

	for (const word of words) {
		let h = 0x811c9dc5;
		for (let i = 0; i < word.length; i++) {
			h ^= word.charCodeAt(i);
			h = Math.imul(h, 0x01000193);
		}
		const idx = Math.abs(h) % dimensions;
		vec[idx] += 1.0;
	}

	let sumSq = 0;
	for (let i = 0; i < dimensions; i++) {
		sumSq += vec[i] * vec[i];
	}
	const norm = Math.sqrt(sumSq) || 1;
	const result: number[] = new Array(dimensions);
	for (let i = 0; i < dimensions; i++) {
		result[i] = vec[i] / norm;
	}
	return result;
}

export async function generateEmbedding(
	text: string,
	settings: Settings,
): Promise<number[] | null> {
	if (!text || text.trim().length === 0) return null;

	const apiKey = settings.geminiApiKey || settings.apiKey;

	if (settings.embeddingProvider === "gemini" && apiKey) {
		try {
			return await geminiEmbed(text.trim(), apiKey);
		} catch (e) {
			console.warn("[Embedding] Failed to generate Gemini embedding:", e);
			// Fallback to local embedding on API error
			return localFastEmbed(text.trim());
		}
	}

	return localFastEmbed(text.trim());
}

export async function generateBookmarkEmbedding(
	title: string,
	url: string,
	summary: string,
	tags: string[],
	settings: Settings,
): Promise<number[] | null> {
	const contextParts = [title, url, summary, tags.join(" ")].filter(Boolean);
	const fullText = contextParts.join(" ");
	return generateEmbedding(fullText, settings);
}
