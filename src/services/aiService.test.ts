import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Bookmark, Settings } from "../types";
import { fetchModels, summarizeBookmark, testConnection } from "./aiService";

type CapturedRequest = {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
};

const INERT_KEY = "INERT_TEST_GEMINI_API_KEY_12345";

function makeGeminiSettings(
	geminiUrl: string,
	overrides: Partial<Settings> = {},
): Settings {
	return {
		provider: "gemini",
		model: "gemini-2.0-flash",
		customUrl: "",
		apiKey: "",
		geminiUrl,
		geminiApiKey: INERT_KEY,
		systemPrompt: "You are a helpful assistant.",
		darkMode: false,
		temperature: 0.2,
		maxTokens: 256,
		viewMode: "dashboard",
		apiRequestsPerMinute: 0,
		...overrides,
	};
}

function makeBookmark(overrides: Partial<Bookmark> = {}): Bookmark {
	return {
		id: "bm-1",
		title: "Example Docs",
		url: "https://example.com/docs",
		folderId: null,
		tags: [],
		summary: "",
		dateAdded: 1_700_000_000_000,
		...overrides,
	};
}

describe("Gemini API key header authentication and error redaction", () => {
	let server: http.Server;
	let baseUrl = "";
	const captured: CapturedRequest[] = [];
	let failNextGenerate = false;

	before(async () => {
		server = http.createServer((req, res) => {
			captured.push({
				method: req.method ?? "GET",
				url: req.url ?? "",
				headers: req.headers,
			});

			const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

			if (reqUrl.pathname.endsWith("/models")) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						models: [
							{
								name: "models/gemini-2.0-flash",
								supportedGenerationMethods: ["generateContent"],
								outputTokenLimit: 8192,
							},
						],
					}),
				);
				return;
			}

			if (reqUrl.pathname.includes(":generateContent")) {
				if (failNextGenerate) {
					res.writeHead(403, { "Content-Type": "text/plain" });
					res.end(
						`Forbidden for https://api.example.com/v1beta/models/gemini-2.0-flash:generateContent?key=${INERT_KEY} with header x-goog-api-key: ${INERT_KEY} and Authorization: Bearer sk-secret-token`,
					);
					return;
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						candidates: [
							{
								content: {
									parts: [
										{
											text: JSON.stringify({
												summary: "Concise example summary.",
												tags: ["docs", "example"],
											}),
										},
									],
								},
							},
						],
					}),
				);
				return;
			}

			res.writeHead(404);
			res.end("Not Found");
		});

		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", () => resolve());
		});
		const addr = server.address() as AddressInfo;
		baseUrl = `http://127.0.0.1:${addr.port}`;
	});

	after(async () => {
		await new Promise<void>((resolve, reject) => {
			server.close((err) => (err ? reject(err) : resolve()));
		});
	});

	it("sends x-goog-api-key header with no query key for testConnection, fetchModels, and summarizeBookmark", async () => {
		captured.length = 0;
		failNextGenerate = false;

		const settings = makeGeminiSettings(baseUrl);

		await testConnection(settings);
		const fetched = await fetchModels(settings);
		assert.deepEqual(fetched.models, ["gemini-2.0-flash"]);

		const summary = await summarizeBookmark(makeBookmark(), settings);
		assert.equal(summary.summary, "Concise example summary.");
		assert.deepEqual(summary.tags, ["docs", "example"]);

		assert.equal(captured.length, 3);
		for (const req of captured) {
			const u = new URL(req.url, baseUrl);
			const keyInQuery =
				u.searchParams.get("key") === INERT_KEY || u.search.includes(INERT_KEY);
			const keyInHeader = req.headers["x-goog-api-key"] === INERT_KEY;

			assert.equal(keyInQuery, false, `Key leaked in query for ${req.url}`);
			assert.equal(u.search, "", `Unexpected query string on ${req.url}`);
			assert.equal(
				keyInHeader,
				true,
				`Missing x-goog-api-key header for ${req.url}`,
			);
		}
	});

	it("handles custom geminiUrl with trailing slashes and /v1 paths without stray query characters", async () => {
		captured.length = 0;
		failNextGenerate = false;

		const customSettings = makeGeminiSettings(`${baseUrl}/v1///`);

		await testConnection(customSettings);
		await fetchModels(customSettings);
		await summarizeBookmark(makeBookmark(), customSettings);

		assert.equal(captured.length, 3);
		assert.equal(captured[0].url, "/v1/models");
		assert.equal(captured[1].url, "/v1/models");
		assert.equal(
			captured[2].url,
			"/v1/models/gemini-2.0-flash:generateContent",
		);

		for (const req of captured) {
			assert.equal(req.url.includes("?"), false);
			assert.equal(req.headers["x-goog-api-key"], INERT_KEY);
		}
	});

	it("redacts secrets from Gemini API error responses before throwing", async () => {
		failNextGenerate = true;
		const settings = makeGeminiSettings(baseUrl);

		await assert.rejects(
			() => summarizeBookmark(makeBookmark(), settings),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				assert.equal(err.message.includes(INERT_KEY), false);
				assert.equal(err.message.includes("sk-secret-token"), false);
				assert.equal(err.message.includes("?key=[REDACTED]"), true);
				assert.equal(err.message.includes("x-goog-api-key: [REDACTED]"), true);
				assert.equal(err.message.includes("Authorization: [REDACTED]"), true);
				return true;
			},
		);
		failNextGenerate = false;
	});
});
