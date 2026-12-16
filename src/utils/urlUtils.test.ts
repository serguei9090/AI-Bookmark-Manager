import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getFaviconUrl, getSafeHttpUrl } from "./urlUtils";

describe("getSafeHttpUrl", () => {
	it("accepts valid http and https URLs", () => {
		assert.equal(
			getSafeHttpUrl("https://example.com/path?a=1#hash"),
			"https://example.com/path?a=1#hash",
		);
		assert.equal(getSafeHttpUrl("http://example.org"), "http://example.org/");
	});

	it("normalizes mixed-case schemes and trims surrounding whitespace", () => {
		assert.equal(
			getSafeHttpUrl("  HTTPS://Example.COM/docs  "),
			"https://example.com/docs",
		);
	});

	it("rejects unsafe and non-HTTP(S) schemes", () => {
		const unsafeUrls = [
			'javascript:void("INERT_URL_SCHEME_MARKER")',
			"JAVASCRIPT:alert(1)",
			"  \tjavascript:alert(1)",
			"java\tscript:alert(1)",
			"data:text/plain,INERT_URL_SCHEME_MARKER",
			"data:text/html,<script>alert(1)</script>",
			"file:///etc/passwd",
			"vbscript:msgbox(1)",
			"blob:https://example.com/1234",
			"about:blank",
			"chrome://settings",
			"mailto:user@example.com",
		];

		for (const url of unsafeUrls) {
			assert.equal(getSafeHttpUrl(url), null, `Expected null for: ${url}`);
		}
	});

	it("rejects empty and malformed strings", () => {
		for (const invalid of ["", "   ", "not-a-url", "http://", "https://"]) {
			assert.equal(
				getSafeHttpUrl(invalid),
				null,
				`Expected null for: ${invalid}`,
			);
		}
	});
});

describe("getFaviconUrl", () => {
	it("returns Google favicon URL for valid HTTP(S) URLs", () => {
		assert.equal(
			getFaviconUrl("https://example.com/page"),
			"https://www.google.com/s2/favicons?domain=example.com&sz=64",
		);
	});

	it("returns empty string for non-HTTP(S) or malformed URLs", () => {
		assert.equal(
			getFaviconUrl('javascript:void("INERT_URL_SCHEME_MARKER")'),
			"",
		);
		assert.equal(getFaviconUrl("data:text/plain,INERT_URL_SCHEME_MARKER"), "");
		assert.equal(getFaviconUrl("file:///etc/passwd"), "");
		assert.equal(getFaviconUrl("not-a-url"), "");
	});
});
