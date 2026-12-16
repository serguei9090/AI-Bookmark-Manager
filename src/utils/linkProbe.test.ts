import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { HEAD_FALLBACK_STATUSES, probeLink } from "./linkProbe";

interface RecordedCall {
	url: string;
	init: RequestInit | undefined;
}

function createResponseWithCancelSpy(status: number): {
	response: Response;
	getCancelCount: () => number;
} {
	let cancelCount = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(new Uint8Array(1024));
		},
		cancel() {
			cancelCount += 1;
		},
	});
	const response = new Response(stream, { status });
	return {
		response,
		getCancelCount: () => cancelCount,
	};
}

describe("probeLink", () => {
	it("sends HEAD with cache: no-store and no custom headers by default", async () => {
		const calls: RecordedCall[] = [];
		const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return new Response(null, { status: 200 });
		}) as typeof globalThis.fetch;

		const result = await probeLink("https://example.com/page", {
			fetchImpl: mockFetch,
		});

		assert.deepEqual(result, { alive: true, status: 200, message: "OK" });
		assert.equal(calls.length, 1);
		assert.equal(
			calls[0]?.init?.method,
			"HEAD",
			"Primary probe must use HEAD, not GET",
		);
		assert.equal(calls[0]?.init?.cache, "no-store");
		assert.equal(calls[0]?.init?.headers, undefined);
	});

	it("returns non-fallback 4xx/5xx HEAD statuses directly without issuing GET", async () => {
		for (const status of [404, 410, 500, 503]) {
			const calls: RecordedCall[] = [];
			const mockFetch = (async (
				input: RequestInfo | URL,
				init?: RequestInit,
			) => {
				calls.push({ url: String(input), init });
				return new Response(null, { status });
			}) as typeof globalThis.fetch;

			const result = await probeLink(`https://example.com/status-${status}`, {
				fetchImpl: mockFetch,
			});

			assert.deepEqual(result, {
				alive: false,
				status,
				message: `Status ${status}`,
			});
			assert.equal(calls.length, 1);
			assert.equal(calls[0]?.init?.method, "HEAD");
		}
	});

	it("falls back to GET and cancels body stream when HEAD returns 400, 403, 405, or 501", async () => {
		for (const rejectedStatus of HEAD_FALLBACK_STATUSES) {
			const calls: RecordedCall[] = [];
			const { response: getResponse, getCancelCount } =
				createResponseWithCancelSpy(200);

			const mockFetch = (async (
				input: RequestInfo | URL,
				init?: RequestInit,
			) => {
				calls.push({ url: String(input), init });
				if (init?.method === "HEAD") {
					return new Response(null, { status: rejectedStatus });
				}
				return getResponse;
			}) as typeof globalThis.fetch;

			const result = await probeLink(
				`https://example.com/strict-${rejectedStatus}`,
				{ fetchImpl: mockFetch },
			);

			assert.deepEqual(result, { alive: true, status: 200, message: "OK" });
			assert.equal(calls.length, 2);
			assert.equal(calls[0]?.init?.method, "HEAD");
			assert.equal(calls[0]?.init?.cache, "no-store");
			assert.equal(calls[1]?.init?.method, "GET");
			assert.equal(calls[1]?.init?.cache, "no-store");
			assert.equal(calls[1]?.init?.headers, undefined);
			assert.equal(
				getCancelCount(),
				1,
				`Expected res.body.cancel() to be called for HEAD ${rejectedStatus} -> GET fallback`,
			);
		}
	});

	it("reports accurate failure status from fallback GET and still cancels body", async () => {
		const { response: getResponse, getCancelCount } =
			createResponseWithCancelSpy(404);

		const mockFetch = (async (
			_input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			if (init?.method === "HEAD") {
				return new Response(null, { status: 405 });
			}
			return getResponse;
		}) as typeof globalThis.fetch;

		const result = await probeLink("https://example.com/missing", {
			fetchImpl: mockFetch,
		});

		assert.deepEqual(result, {
			alive: false,
			status: 404,
			message: "Status 404",
		});
		assert.equal(getCancelCount(), 1);
	});

	it("falls back to no-cors HEAD on network or CORS errors", async () => {
		const calls: RecordedCall[] = [];
		const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			if (init?.mode === "no-cors") {
				return new Response(null, { status: 200 });
			}
			throw new TypeError("Failed to fetch");
		}) as typeof globalThis.fetch;

		const result = await probeLink("https://cors-blocked.example.com/", {
			fetchImpl: mockFetch,
		});

		assert.deepEqual(result, {
			alive: true,
			status: 0,
			message: "Reachable (CORS Opaque)",
		});
		assert.equal(calls.length, 2);
		assert.equal(calls[0]?.init?.method, "HEAD");
		assert.equal(calls[0]?.init?.mode, undefined);
		assert.equal(calls[1]?.init?.method, "HEAD");
		assert.equal(calls[1]?.init?.mode, "no-cors");
		assert.equal(calls[1]?.init?.cache, "no-store");
		assert.equal(calls[1]?.init?.headers, undefined);
	});

	it("returns Unreachable / DNS Error when both primary HEAD and no-cors HEAD fail", async () => {
		const calls: RecordedCall[] = [];
		const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			throw new TypeError("getaddrinfo ENOTFOUND");
		}) as typeof globalThis.fetch;

		const result = await probeLink("https://nonexistent.invalid/", {
			fetchImpl: mockFetch,
		});

		assert.deepEqual(result, {
			alive: false,
			status: 0,
			message: "Unreachable / DNS Error",
		});
		assert.equal(calls.length, 2);
		assert.equal(calls[0]?.init?.method, "HEAD");
		assert.equal(calls[1]?.init?.method, "HEAD");
		assert.equal(calls[1]?.init?.mode, "no-cors");
	});

	it("returns 408 Timeout (8s) when primary HEAD times out without falling back", async () => {
		const calls: RecordedCall[] = [];
		const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					reject(new DOMException("The operation was aborted.", "AbortError"));
				});
			});
		}) as typeof globalThis.fetch;

		const result = await probeLink("https://slow.example.com/", {
			timeoutMs: 30,
			fetchImpl: mockFetch,
		});

		assert.deepEqual(result, {
			alive: false,
			status: 408,
			message: "Timeout (8s)",
		});
		assert.equal(calls.length, 1);
	});

	it("throws Aborted immediately if external AbortSignal is already aborted", async () => {
		let fetchCalled = false;
		const mockFetch = (async () => {
			fetchCalled = true;
			return new Response(null, { status: 200 });
		}) as typeof globalThis.fetch;

		const externalController = new AbortController();
		externalController.abort();

		await assert.rejects(
			() =>
				probeLink("https://example.com/", {
					signal: externalController.signal,
					fetchImpl: mockFetch,
				}),
			/Aborted/u,
		);
		assert.equal(fetchCalled, false);
	});

	it("throws Aborted when external AbortSignal aborts an in-flight probe", async () => {
		const externalController = new AbortController();
		const mockFetch = (async (
			_input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					reject(new DOMException("The operation was aborted.", "AbortError"));
				});
			});
		}) as typeof globalThis.fetch;

		const promise = probeLink("https://example.com/slow", {
			signal: externalController.signal,
			timeoutMs: 5000,
			fetchImpl: mockFetch,
		});

		setTimeout(() => externalController.abort(), 20);

		await assert.rejects(promise, /Aborted/u);
	});
});

describe("probeLink against local HTTP server", () => {
	let server: http.Server;
	let baseUrl: string;
	let headRequests = 0;
	let getRequests = 0;
	let bodyBytesWritten = 0;
	const LARGE_HTML_PAYLOAD = `<html><body>${"x".repeat(512 * 1024)}</body></html>`;

	before(async () => {
		server = http.createServer((req, res) => {
			if (req.method === "HEAD") {
				headRequests += 1;
				if (req.url === "/head-rejected") {
					res.writeHead(405, { "Content-Type": "text/html" });
					res.end();
					return;
				}
				res.writeHead(200, {
					"Content-Type": "text/html",
					"Content-Length": String(Buffer.byteLength(LARGE_HTML_PAYLOAD)),
				});
				res.end();
				return;
			}

			if (req.method === "GET") {
				getRequests += 1;
				res.writeHead(200, { "Content-Type": "text/html" });
				bodyBytesWritten += Buffer.byteLength(LARGE_HTML_PAYLOAD);
				res.end(LARGE_HTML_PAYLOAD);
				return;
			}

			res.writeHead(404);
			res.end();
		});

		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", () => {
				const addr = server.address() as AddressInfo;
				baseUrl = `http://127.0.0.1:${addr.port}`;
				resolve();
			});
		});
	});

	after(async () => {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	});

	it("downloads zero response body bytes for reachable HEAD URLs", async () => {
		headRequests = 0;
		getRequests = 0;
		bodyBytesWritten = 0;

		const result = await probeLink(`${baseUrl}/large-page`);

		assert.deepEqual(result, { alive: true, status: 200, message: "OK" });
		assert.equal(headRequests, 1);
		assert.equal(getRequests, 0);
		assert.equal(bodyBytesWritten, 0);
	});

	it("falls back to GET when server returns 405 on HEAD", async () => {
		headRequests = 0;
		getRequests = 0;

		const result = await probeLink(`${baseUrl}/head-rejected`);

		assert.deepEqual(result, { alive: true, status: 200, message: "OK" });
		assert.equal(headRequests, 1);
		assert.equal(getRequests, 1);
	});
});
