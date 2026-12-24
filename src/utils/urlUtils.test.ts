import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	getFaviconUrl,
	getSafeHttpUrl,
	isPublicHttpUrl,
	parseUrlDisplayInfo,
	validatePublicHttpUrl,
} from "./urlUtils";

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

describe("validatePublicHttpUrl", () => {
	it("accepts public http and https domains and public IP literals", () => {
		const publicUrls = [
			"https://example.com/path?a=1",
			"http://example.org:8080/page",
			"https://93.184.216.34/",
			"http://172.15.255.255/",
			"http://172.32.0.1/",
			"http://192.167.1.1/",
			"http://100.63.255.255/",
			"http://100.128.0.1/",
			"https://[2606:2800:220:1:248:1893:25c8:1946]/",
			"https://[::ffff:93.184.216.34]/",
		];

		for (const url of publicUrls) {
			const result = validatePublicHttpUrl(url);
			assert.equal(result.valid, true, `Expected valid for: ${url}`);
			assert.equal(isPublicHttpUrl(url), true);
		}
	});

	it("rejects non-HTTP(S) schemes and malformed URLs", () => {
		const invalidUrls = [
			"",
			"   ",
			"not-a-url",
			"ftp://example.com/file.txt",
			"file:///etc/passwd",
			"javascript:alert(1)",
			"data:text/html,hi",
			"chrome://settings",
			"about:blank",
		];

		for (const url of invalidUrls) {
			const result = validatePublicHttpUrl(url);
			assert.equal(result.valid, false, `Expected invalid for: ${url}`);
			assert.equal(isPublicHttpUrl(url), false);
		}
	});

	it("rejects loopback hostnames, trailing dots, and loopback IPv4/IPv6 ranges", () => {
		const loopbackUrls = [
			"http://localhost/",
			"http://localhost:3000/api",
			"http://LOCALHOST./",
			"http://localhost../",
			"http://sub.localhost:8080/",
			"http://127.0.0.1/",
			"http://127.0.0.1:8080/inert-ssrf-check",
			"http://127.255.255.254/",
			"http://127.1/",
			"http://2130706433/", // decimal 127.0.0.1
			"http://0x7f000001/", // hex 127.0.0.1
			"http://0177.0.0.1/", // octal 127.0.0.1
			"http://0.0.0.0/",
			"http://0.1.2.3/",
			"http://[::1]/",
			"http://[::1]:8080/",
			"http://[0:0:0:0:0:0:0:1]/",
			"http://[::]/",
		];

		for (const url of loopbackUrls) {
			const result = validatePublicHttpUrl(url);
			assert.equal(result.valid, false, `Expected blocked for: ${url}`);
		}
	});

	it("rejects RFC1918 private, link-local, cloud metadata, and ULA ranges", () => {
		const privateUrls = [
			"http://10.0.0.1/",
			"http://10.255.255.255/internal",
			"http://172.16.0.1/",
			"http://172.31.255.255/",
			"http://192.168.0.1/",
			"http://192.168.1.100:8000/",
			"http://169.254.169.254/latest/meta-data/",
			"http://169.254.0.1/",
			"http://100.64.0.1/",
			"http://224.0.0.1/",
			"http://255.255.255.255/",
			"http://[fe80::1]/",
			"http://[febf::1]/",
			"http://[fc00::1]/",
			"http://[fd12:3456:789a::1]/",
			"http://[ff02::1]/",
		];

		for (const url of privateUrls) {
			const result = validatePublicHttpUrl(url);
			assert.equal(result.valid, false, `Expected blocked for: ${url}`);
		}
	});

	it("rejects IPv4-mapped and IPv4-compatible IPv6 equivalents of blocked ranges", () => {
		const mappedUrls = [
			"http://[::ffff:127.0.0.1]/",
			"http://[::ffff:7f00:1]:8080/",
			"http://[0:0:0:0:0:ffff:127.0.0.1]/",
			"http://[::ffff:169.254.169.254]/latest/meta-data/",
			"http://[::ffff:10.0.0.1]/",
			"http://[::ffff:172.16.0.1]/",
			"http://[::ffff:192.168.1.1]/",
			"http://[::ffff:0.0.0.0]/",
			"http://[::127.0.0.1]/",
		];

		for (const url of mappedUrls) {
			const result = validatePublicHttpUrl(url);
			assert.equal(result.valid, false, `Expected blocked for: ${url}`);
		}
	});
});

describe("parseUrlDisplayInfo", () => {
	it("returns safeUrl, faviconUrl, and domainName for valid http and https URLs", () => {
		assert.deepEqual(
			parseUrlDisplayInfo("https://www.example.com/path?a=1#hash"),
			{
				safeUrl: "https://www.example.com/path?a=1#hash",
				faviconUrl:
					"https://www.google.com/s2/favicons?domain=www.example.com&sz=64",
				domainName: "example.com",
			},
		);

		assert.deepEqual(parseUrlDisplayInfo("http://docs.example.org"), {
			safeUrl: "http://docs.example.org/",
			faviconUrl:
				"https://www.google.com/s2/favicons?domain=docs.example.org&sz=64",
			domainName: "docs.example.org",
		});

		assert.deepEqual(parseUrlDisplayInfo("  HTTPS://Example.COM/guide  "), {
			safeUrl: "https://example.com/guide",
			faviconUrl: "https://www.google.com/s2/favicons?domain=example.com&sz=64",
			domainName: "example.com",
		});
	});

	it("returns safe fallback values for non-HTTP(S) schemes without throwing", () => {
		const nonHttpUrls = [
			"chrome://settings",
			'javascript:void("INERT_URL_SCHEME_MARKER")',
			"data:text/plain,INERT_URL_SCHEME_MARKER",
			"file:///etc/passwd",
			"mailto:user@example.com",
			"about:blank",
		];

		for (const url of nonHttpUrls) {
			assert.deepEqual(
				parseUrlDisplayInfo(url),
				{ safeUrl: null, faviconUrl: "", domainName: "Web Link" },
				`Expected fallback display info for: ${url}`,
			);
		}
	});

	it("returns safe fallback values for empty and malformed URLs without throwing", () => {
		for (const invalid of ["", "   ", "not-a-url", "http://", "https://"]) {
			assert.deepEqual(
				parseUrlDisplayInfo(invalid),
				{ safeUrl: null, faviconUrl: "", domainName: "Web Link" },
				`Expected fallback display info for: ${invalid}`,
			);
		}
	});
});
