const REDACTED = "[REDACTED]";

// Matches query-string or standalone key/api_key/apikey assignments (e.g. ?key=..., &api_key=...)
const QUERY_KEY_REGEX = /(^|[?&\s])((?:api_?key|key)=)([^&\s"'`<>)\]}]+)/giu;

// Matches x-goog-api-key or x-api-key headers in plain text or JSON (e.g. x-goog-api-key: ..., "x-goog-api-key": "...")
const API_KEY_HEADER_REGEX =
	/(\b(?:x-goog-api-key|x-api-key)["']?\s*[:=]\s*["']?)([^\s"',;}\])]+)/giu;

// Matches Authorization header values (e.g. Authorization: Bearer ..., Authorization: Basic ..., "Authorization": "...")
const AUTHORIZATION_HEADER_REGEX =
	/(\bauthorization["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token)\s+)?([^\s"',;}\])]+)/giu;

// Matches standalone Bearer tokens (e.g. Bearer sk-...)
const BEARER_TOKEN_REGEX = /(\bbearer\s+)([A-Za-z0-9._~+/=-]+)/giu;

/**
 * Redacts API keys in query strings, Authorization / x-goog-api-key headers,
 * and Bearer tokens before error strings are thrown or persisted.
 */
export function redactSecrets(text: string): string {
	if (!text) return text;

	return text
		.replace(QUERY_KEY_REGEX, `$1$2${REDACTED}`)
		.replace(API_KEY_HEADER_REGEX, `$1${REDACTED}`)
		.replace(AUTHORIZATION_HEADER_REGEX, `$1${REDACTED}`)
		.replace(BEARER_TOKEN_REGEX, `$1${REDACTED}`);
}
