/**
 * Embedding Service
 *
 * Provides vector embeddings using either:
 * 1. Google Gemini `embedContent` (`text-embedding-004`, 768-dim, cloud)
 * 2. Local ONNX model (`Xenova/all-MiniLM-L6-v2`, 384-dim) via transformers.js,
 *    running fully offline in-browser through onnxruntime-web/wasm.
 */

import type { Settings } from "../types";
import { isExtension } from "../utils/urlUtils";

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

export const LOCAL_MODEL_ID = "Xenova/all-MiniLM-L6-v2";
export const LOCAL_MODEL_DIMENSIONS = 384;

export type ModelLoadProgress = {
	status: string;
	file?: string;
	progress?: number;
	loaded?: number;
	total?: number;
};

type FeatureExtractor = (
	text: string,
	options: { pooling: "mean"; normalize: boolean },
) => Promise<{ data: Float32Array | number[] }>;

let extractorPromise: Promise<FeatureExtractor> | null = null;

/**
 * Lazily loads (and caches, via the browser's Cache Storage) the local
 * feature-extraction pipeline. Only actually downloads model weights the
 * first time it runs in a given browser profile — subsequent calls reuse
 * the in-memory singleton or the on-disk cache.
 */
export function getLocalModelExtractor(
	onProgress?: (info: ModelLoadProgress) => void,
): Promise<FeatureExtractor> {
	if (!extractorPromise) {
		extractorPromise = import("@huggingface/transformers")
			.then(async ({ pipeline, env }) => {
				// We only ever fetch the (public, non-executable) model weights from
				// the HF hub, never resolve models from the local filesystem.
				env.allowLocalModels = false;

				// transformers.js defaults to loading its onnxruntime-web wasm
				// runtime (the actual inference engine, not model weights) from
				// jsdelivr. MV3's script-src 'self' CSP blocks that outright — the
				// extension can't relax it to allow an external script host.
				// public/ort/ ships the exact same file this would otherwise fetch,
				// so we just point the loader at our own bundled copy instead.
				if (isExtension) {
					env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL("ort/");
				}

				const extractor = await pipeline("feature-extraction", LOCAL_MODEL_ID, {
					progress_callback: onProgress,
				});
				return extractor as unknown as FeatureExtractor;
			})
			.catch((err) => {
				// Don't cache a failed load forever — a transient failure (or one
				// we've since fixed, like the CSP issue above) would otherwise
				// permanently poison every retry for the rest of the page's life.
				extractorPromise = null;
				throw err;
			});
	}
	return extractorPromise;
}

async function localOnnxEmbed(text: string): Promise<number[]> {
	const extractor = await getLocalModelExtractor();
	const output = await extractor(text, { pooling: "mean", normalize: true });
	return Array.from(output.data);
}

/**
 * Generates an embedding using whichever provider is active in settings.
 * Returns null (rather than a fabricated vector) whenever a real embedding
 * can't be produced, so callers fall back to plain keyword search instead of
 * scoring against meaningless data.
 */
export async function generateEmbedding(
	text: string,
	settings: Settings,
): Promise<number[] | null> {
	if (!text || text.trim().length === 0) return null;
	const trimmed = text.trim();

	if (settings.embeddingProvider === "local") {
		// Gate on the explicit download step so a debounced search keystroke
		// never silently kicks off a ~23MB model fetch in the background.
		if (!settings.localModelDownloaded) return null;
		try {
			return await localOnnxEmbed(trimmed);
		} catch (e) {
			console.warn("[Embedding] Local ONNX inference failed:", e);
			return null;
		}
	}

	const apiKey = settings.geminiApiKey || settings.apiKey;
	if (apiKey) {
		try {
			return await geminiEmbed(trimmed, apiKey);
		} catch (e) {
			console.warn("[Embedding] Failed to generate Gemini embedding:", e);
			return null;
		}
	}

	return null;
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
