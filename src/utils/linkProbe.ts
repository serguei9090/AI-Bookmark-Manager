import { validatePublicHttpUrl } from "./urlUtils";

export const DEFAULT_LINK_PROBE_TIMEOUT_MS = 8000;
export const MAX_REDIRECT_HOPS = 5;

export const HEAD_FALLBACK_STATUSES: ReadonlySet<number> = new Set([
	400, 403, 405, 501,
]);

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
	301, 302, 303, 307, 308,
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

type RedirectFetchResult =
	| { kind: "ok"; response: Response; finalUrl: string }
	| { kind: "blocked"; result: LinkCheckResult }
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

async function fetchFollowingSafeRedirects(
	startUrl: string,
	method: "HEAD" | "GET",
	timeoutMs: number,
	signal: AbortSignal | undefined,
	fetchFn: typeof globalThis.fetch,
): Promise<RedirectFetchResult> {
	let currentUrl = startUrl;

	for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
		const attempt = await fetchWithTimeout(
			currentUrl,
			{
				method,
				cache: "no-store",
				redirect: "manual",
				credentials: "omit",
			},
			timeoutMs,
			signal,
			fetchFn,
		);

		if (attempt.kind !== "ok") {
			return attempt;
		}

		const response = attempt.response;

		if (response.type === "opaqueredirect") {
			await cancelResponseBody(response);
			return {
				kind: "blocked",
				result: {
					alive: false,
					status: 403,
					message: "Blocked: Unverifiable redirect",
				},
			};
		}

		if (REDIRECT_STATUSES.has(response.status)) {
			const location = response.headers.get("location");
			await cancelResponseBody(response);

			if (!location) {
				return {
					kind: "blocked",
					result: {
						alive: false,
						status: response.status,
						message: "Redirect missing Location header",
					},
				};
			}

			if (hop === MAX_REDIRECT_HOPS) {
				return {
					kind: "blocked",
					result: {
						alive: false,
						status: 310,
						message: "Too many redirects",
					},
				};
			}

			let resolvedUrl: string;
			try {
				resolvedUrl = new URL(location, currentUrl).href;
			} catch {
				return {
					kind: "blocked",
					result: {
						alive: false,
						status: 403,
						message: "Blocked: Invalid redirect URL",
					},
				};
			}

			const nextValidation = validatePublicHttpUrl(resolvedUrl);
			if (!nextValidation.valid || !nextValidation.url) {
				return {
					kind: "blocked",
					result: {
						alive: false,
						status: 403,
						message: `Blocked redirect: ${nextValidation.reason ?? "Restricted URL"}`,
					},
				};
			}

			currentUrl = nextValidation.url;
			continue;
		}

		return { kind: "ok", response, finalUrl: currentUrl };
	}

	return {
		kind: "blocked",
		result: {
			alive: false,
			status: 310,
			message: "Too many redirects",
		},
	};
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
			redirect: "manual",
			credentials: "omit",
		},
		timeoutMs,
		signal,
		fetchFn,
	);

	if (attempt.kind === "ok") {
		const responseType = attempt.response.type;
		await cancelResponseBody(attempt.response);
		if (responseType === "opaqueredirect") {
			return {
				alive: false,
				status: 403,
				message: "Blocked: Unverifiable redirect",
			};
		}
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
 * Probes a public HTTP(S) URL for connectivity using a HEAD-first strategy.
 *
 * 1. Validates that the URL targets a public http: or https: destination.
 * 2. Sends a CORS-safelisted `HEAD` request with `cache: "no-store"`,
 *    `redirect: "manual"`, and `credentials: "omit"`, validating each redirect
 *    `Location` target up to `MAX_REDIRECT_HOPS`.
 * 3. If `HEAD` returns 400, 403, 405, or 501, falls back to `GET` with the
 *    same manual redirect and credential safeguards, reads `res.status`, and
 *    immediately cancels the response body stream.
 * 4. If the primary probe throws a non-abort network or CORS error, falls
 *    back to a `no-cors` `HEAD` request with `redirect: "manual"` and
 *    `credentials: "omit"`.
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

	const validation = validatePublicHttpUrl(url);
	if (!validation.valid || !validation.url) {
		return {
			alive: false,
			status: 403,
			message: validation.reason ?? "Blocked: Restricted URL",
		};
	}

	const safeUrl = validation.url;

	const headAttempt = await fetchFollowingSafeRedirects(
		safeUrl,
		"HEAD",
		timeoutMs,
		signal,
		fetchFn,
	);

	if (headAttempt.kind === "blocked") {
		return headAttempt.result;
	}

	if (headAttempt.kind === "ok") {
		const headStatus = headAttempt.response.status;
		await cancelResponseBody(headAttempt.response);

		if (!HEAD_FALLBACK_STATUSES.has(headStatus)) {
			return formatStatusResult(headStatus);
		}

		const getAttempt = await fetchFollowingSafeRedirects(
			headAttempt.finalUrl,
			"GET",
			timeoutMs,
			signal,
			fetchFn,
		);

		if (getAttempt.kind === "blocked") {
			return getAttempt.result;
		}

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

		return probeWithNoCorsHead(
			headAttempt.finalUrl,
			timeoutMs,
			signal,
			fetchFn,
		);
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

	return probeWithNoCorsHead(safeUrl, timeoutMs, signal, fetchFn);
}
