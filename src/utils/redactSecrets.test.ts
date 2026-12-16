import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	clearDebugLog,
	debugLog,
	formatDebugLog,
	readDebugLog,
} from "./debugLog";
import { redactSecrets } from "./redactSecrets";

describe("redactSecrets", () => {
	it("redacts key and api_key query parameters", () => {
		const input =
			"Request failed for https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSySecretKey123&alt=json";
		const output = redactSecrets(input);
		assert.equal(
			output,
			"Request failed for https://generativelanguage.googleapis.com/v1beta/models?key=[REDACTED]&alt=json",
		);
		assert.equal(output.includes("AIzaSySecretKey123"), false);

		const apiKeyQuery =
			"https://proxy.example.com/v1/models?foo=bar&api_key=secret-token-456";
		assert.equal(
			redactSecrets(apiKeyQuery),
			"https://proxy.example.com/v1/models?foo=bar&api_key=[REDACTED]",
		);
	});

	it("redacts x-goog-api-key and x-api-key header values", () => {
		const plain = "Upstream rejected x-goog-api-key: AIzaSyHeaderSecret999";
		assert.equal(
			redactSecrets(plain),
			"Upstream rejected x-goog-api-key: [REDACTED]",
		);

		const json = '{"headers":{"x-goog-api-key":"AIzaSyJsonSecret888"}}';
		assert.equal(
			redactSecrets(json),
			'{"headers":{"x-goog-api-key":"[REDACTED]"}}',
		);

		const xApiKey = "x-api-key=sk-test-777";
		assert.equal(redactSecrets(xApiKey), "x-api-key=[REDACTED]");
	});

	it("redacts Authorization headers and standalone Bearer tokens", () => {
		const authBearer = "Authorization: Bearer sk-proj-secret12345";
		assert.equal(redactSecrets(authBearer), "Authorization: [REDACTED]");

		const authJson = '{"Authorization": "Bearer sk-proj-secret12345"}';
		assert.equal(redactSecrets(authJson), '{"Authorization": "[REDACTED]"}');

		const authBasic = "Authorization: Basic dXNlcjpwYXNz";
		assert.equal(redactSecrets(authBasic), "Authorization: [REDACTED]");

		const standaloneBearer =
			"Invalid token Bearer eyJhbGciOiJIUzI1NiJ9.abc.def";
		assert.equal(
			redactSecrets(standaloneBearer),
			"Invalid token Bearer [REDACTED]",
		);
	});

	it("preserves normal error text without secrets", () => {
		const msg =
			"Gemini API Error (429): Quota exceeded for model gemini-2.0-flash.";
		assert.equal(redactSecrets(msg), msg);
		assert.equal(redactSecrets(""), "");
	});
});

describe("debugLog secret redaction", () => {
	it("redacts secrets before persisting and formatting entries", async () => {
		const store = new Map<string, string>();
		const mockStorage: Storage = {
			get length() {
				return store.size;
			},
			clear() {
				store.clear();
			},
			getItem(key: string) {
				return store.get(key) ?? null;
			},
			key(index: number) {
				return Array.from(store.keys())[index] ?? null;
			},
			removeItem(key: string) {
				store.delete(key);
			},
			setItem(key: string, value: string) {
				store.set(key, value);
			},
		};

		const originalLocalStorage = globalThis.localStorage;
		Object.defineProperty(globalThis, "localStorage", {
			value: mockStorage,
			configurable: true,
			writable: true,
		});

		try {
			await clearDebugLog();
			await debugLog({
				level: "error",
				stage: "failed",
				message:
					"Failed GET https://example.com/v1beta/models?key=AIzaSyLeak123 with Authorization: Bearer sk-leak-999 and x-goog-api-key: AIzaSyLeak456",
			});

			const entries = await readDebugLog();
			assert.equal(entries.length, 1);
			assert.equal(entries[0].message.includes("AIzaSyLeak123"), false);
			assert.equal(entries[0].message.includes("sk-leak-999"), false);
			assert.equal(entries[0].message.includes("AIzaSyLeak456"), false);

			const formatted = formatDebugLog([
				{
					ts: 1_700_000_000_000,
					level: "error",
					source: "app",
					stage: "failed",
					message: "Legacy log ?key=AIzaSyLegacy789",
				},
			]);
			assert.equal(formatted.includes("AIzaSyLegacy789"), false);
			assert.equal(formatted.includes("?key=[REDACTED]"), true);
		} finally {
			Object.defineProperty(globalThis, "localStorage", {
				value: originalLocalStorage,
				configurable: true,
				writable: true,
			});
		}
	});
});
