export const DEFAULT_LINK_PROBE_TIMEOUT_MS = 8000;

export const HEAD_FALLBACK_STATUSES: ReadonlySet<number> = new Set([
	400, 403, 405, 501,
]);

export interface LinkCheckResult {
	alive: boolean;
	status: number;
	message: string;
}

export interface ProbeLinkOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	fetchImpl?: typeof globalThis.fetch;
}

type FetchAttemptResult =
	| { kind: "ok"; response: Response }
	| { kind: "external_abort" }
	| { kind: "timeout" }
	| { kind: "network_error"; error: unknown };

function formatStatusResult(status: number): LinkCheckResult {
	if (status >= 400) {
		return {
			alive: false,
			status,
			message: `Status ${status}`,
		};
	}
	return {
		alive: true,
		status,
		message: "OK",
	};
}

async function cancelResponseBody(res: Response): Promise<void> {
	try {
		await res.body?.cancel();
	} catch (error) {
		console.debug("[linkProbe] Failed to cancel response body:", error);
	}
}

async function fetchWithTimeout(
	url: string,
	init: RequestInit,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	fetchFn: typeof globalThis.fetch,
): Promise<FetchAttemptResult> {
	if (signal?.aborted) {
		return { kind: "external_abort" };
	}

	const controller = new AbortController();
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort);

	const timeoutId = globalThis.setTimeout(() => {
		controller.abort();
	}, timeoutMs);

	try {
		const response = await fetchFn(url, {
			...init,
			signal: controller.signal,
		});
		return { kind: "ok", response };
	} catch (error) {
		if (signal?.aborted) {
			return { kind: "external_abort" };
		}
		if (controller.signal.aborted) {
			return { kind: "timeout" };
		}
		return { kind: "network_error", error };
	} finally {
		globalThis.clearTimeout(timeoutId);
		signal?.removeEventListener("abort", onAbort);
	}
}

async function probeWithNoCorsHead(
	url: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	fetchFn: typeof globalThis.fetch,
): Promise<LinkCheckResult> {
	const attempt = await fetchWithTimeout(
		url,
		{
			method: "HEAD",
			mode: "no-cors",
			cache: "no-store",
		},
		timeoutMs,
		signal,
		fetchFn,
	);

	if (attempt.kind === "ok") {
		await cancelResponseBody(attempt.response);
		return {
			alive: true,
			status: 0,
			message: "Reachable (CORS Opaque)",
		};
	}

	if (attempt.kind === "external_abort") {
		throw new Error("Aborted");
	}

	if (attempt.kind === "timeout") {
		return {
			alive: false,
			status: 408,
			message: "Timeout (8s)",
		};
	}

	return {
		alive: false,
		status: 0,
		message: "Unreachable / DNS Error",
	};
}

/**
 * Probes a URL for connectivity using a HEAD-first strategy.
 *
 * 1. Sends a CORS-safelisted `HEAD` request with `cache: "no-store"`.
 * 2. If `HEAD` returns 400, 403, 405, or 501, falls back to `GET` with
 *    `cache: "no-store"`, reads `res.status`, and immediately cancels the
 *    response body stream.
 * 3. If the primary probe throws a non-abort network or CORS error, falls
 *    back to a `no-cors` `HEAD` request with `cache: "no-store"`.
 */
export async function probeLink(
	url: string,
	options: ProbeLinkOptions = {},
): Promise<LinkCheckResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_LINK_PROBE_TIMEOUT_MS;
	const signal = options.signal;
	const fetchFn = options.fetchImpl ?? globalThis.fetch;

	if (signal?.aborted) {
		throw new Error("Aborted");
	}

	const headAttempt = await fetchWithTimeout(
		url,
		{
			method: "HEAD",
			cache: "no-store",
		},
		timeoutMs,
		signal,
		fetchFn,
	);

	if (headAttempt.kind === "ok") {
		const headStatus = headAttempt.response.status;
		await cancelResponseBody(headAttempt.response);

		if (!HEAD_FALLBACK_STATUSES.has(headStatus)) {
			return formatStatusResult(headStatus);
		}

		const getAttempt = await fetchWithTimeout(
			url,
			{
				method: "GET",
				cache: "no-store",
			},
			timeoutMs,
			signal,
			fetchFn,
		);

		if (getAttempt.kind === "ok") {
			const getStatus = getAttempt.response.status;
			await cancelResponseBody(getAttempt.response);
			return formatStatusResult(getStatus);
		}

		if (getAttempt.kind === "external_abort") {
			throw new Error("Aborted");
		}

		if (getAttempt.kind === "timeout") {
			return {
				alive: false,
				status: 408,
				message: "Timeout (8s)",
			};
		}

		return probeWithNoCorsHead(url, timeoutMs, signal, fetchFn);
	}

	if (headAttempt.kind === "external_abort") {
		throw new Error("Aborted");
	}

	if (headAttempt.kind === "timeout") {
		return {
			alive: false,
			status: 408,
			message: "Timeout (8s)",
		};
	}

	return probeWithNoCorsHead(url, timeoutMs, signal, fetchFn);
}
