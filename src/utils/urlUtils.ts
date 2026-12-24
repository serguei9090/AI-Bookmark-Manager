// Check if running inside a Chrome Extension with Bookmarks API
export const isExtension =
	typeof chrome !== "undefined" && chrome.bookmarks !== undefined;

/** Validate a URL string and return its normalized href only for http: or https: schemes */
export const getSafeHttpUrl = (urlStr: string): string | null => {
	try {
		const parsed = new URL(urlStr);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null;
		}
		return parsed.href;
	} catch {
		return null;
	}
};

/** Resolve a favicon image URL for a given web link */
export const getFaviconUrl = (urlStr: string): string => {
	const safeUrl = getSafeHttpUrl(urlStr);
	if (!safeUrl) return "";
	try {
		const url = new URL(safeUrl);
		if (!url.hostname) return "";
		return `https://www.google.com/s2/favicons?domain=${url.hostname}&sz=64`;
	} catch {
		return "";
	}
};

/** Trim host prefixes like www. to return a user-friendly domain label */
export const parseDomainName = (urlStr: string): string => {
	try {
		const url = new URL(urlStr);
		return url.hostname.replace("www.", "");
	} catch {
		return "Web Link";
	}
};

export type UrlDisplayInfo = Readonly<{
	safeUrl: string | null;
	faviconUrl: string;
	domainName: string;
}>;

/** Parse a URL once to derive its validated href, favicon URL, and display domain label */
export const parseUrlDisplayInfo = (urlStr: string): UrlDisplayInfo => {
	try {
		const url = new URL(urlStr);
		if (
			(url.protocol !== "http:" && url.protocol !== "https:") ||
			!url.hostname
		) {
			return { safeUrl: null, faviconUrl: "", domainName: "Web Link" };
		}
		return {
			safeUrl: url.href,
			faviconUrl: `https://www.google.com/s2/favicons?domain=${url.hostname}&sz=64`,
			domainName: url.hostname.replace("www.", ""),
		};
	} catch {
		return { safeUrl: null, faviconUrl: "", domainName: "Web Link" };
	}
};

/** Check if a domain or its parent domain is present in the ignored domains list */
export const isUrlIgnored = (url: string, ignoredSites: string[]): boolean => {
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.toLowerCase();
		return ignoredSites.some((site) => {
			const cleanSite = site.trim().toLowerCase();
			if (!cleanSite) return false;
			return host === cleanSite || host.endsWith(`.${cleanSite}`);
		});
	} catch {
		return false;
	}
};

/** Get the root domain name for a URL */
export const getUrlDomain = (url: string): string => {
	try {
		const parsed = new URL(url);
		return parsed.hostname.toLowerCase();
	} catch {
		return "";
	}
};

export interface PublicHttpUrlValidationResult {
	readonly valid: boolean;
	readonly url?: string;
	readonly reason?: string;
}

function parseIpv4Octets(
	host: string,
): [number, number, number, number] | null {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!match) return null;
	const a = Number(match[1]);
	const b = Number(match[2]);
	const c = Number(match[3]);
	const d = Number(match[4]);
	if (a > 255 || b > 255 || c > 255 || d > 255) return null;
	return [a, b, c, d];
}

function isBlockedIpv4Octets(
	a: number,
	b: number,
	_c: number,
	_d: number,
): boolean {
	// 0.0.0.0/8 (unspecified / "this host")
	if (a === 0) return true;
	// 10.0.0.0/8 (RFC 1918 private)
	if (a === 10) return true;
	// 100.64.0.0/10 (RFC 6598 shared address space / CGNAT)
	if (a === 100 && b >= 64 && b <= 127) return true;
	// 127.0.0.0/8 (loopback)
	if (a === 127) return true;
	// 169.254.0.0/16 (link-local & cloud metadata)
	if (a === 169 && b === 254) return true;
	// 172.16.0.0/12 (RFC 1918 private)
	if (a === 172 && b >= 16 && b <= 31) return true;
	// 192.168.0.0/16 (RFC 1918 private)
	if (a === 192 && b === 168) return true;
	// 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
	if (a >= 224) return true;
	return false;
}

function parseIpv6TokenGroup(tokens: string[]): number[] | null {
	const groups: number[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (!token) return null;
		if (token.includes(".")) {
			// Embedded IPv4 dotted-quad is only valid in the final position
			if (i !== tokens.length - 1) return null;
			const octets = parseIpv4Octets(token);
			if (!octets) return null;
			groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
		} else {
			if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
			groups.push(Number.parseInt(token, 16));
		}
	}
	return groups;
}

function parseIpv6Groups(ip: string): number[] | null {
	if (!ip || ip.includes("%")) return null;
	const parts = ip.split("::");
	if (parts.length > 2) return null;

	if (parts.length === 1) {
		const groups = parseIpv6TokenGroup(parts[0].split(":"));
		if (!groups || groups.length !== 8) return null;
		return groups;
	}

	const leftTokens = parts[0] ? parts[0].split(":") : [];
	const rightTokens = parts[1] ? parts[1].split(":") : [];

	// Embedded IPv4 cannot appear before "::"
	if (leftTokens.some((tok) => tok.includes("."))) return null;

	const leftGroups =
		leftTokens.length > 0 ? parseIpv6TokenGroup(leftTokens) : [];
	const rightGroups =
		rightTokens.length > 0 ? parseIpv6TokenGroup(rightTokens) : [];
	if (!leftGroups || !rightGroups) return null;

	const missing = 8 - (leftGroups.length + rightGroups.length);
	if (missing < 1) return null;

	return [...leftGroups, ...new Array<number>(missing).fill(0), ...rightGroups];
}

function isBlockedIpv6(ip: string): boolean {
	const groups = parseIpv6Groups(ip);
	// Fail closed on malformed IPv6 literals
	if (!groups) return true;

	const isAllZeroPrefix5 =
		groups[0] === 0 &&
		groups[1] === 0 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0;
	const isAllZeroPrefix6 = isAllZeroPrefix5 && groups[5] === 0;

	// :: (unspecified) and ::1 (loopback)
	if (
		isAllZeroPrefix6 &&
		groups[6] === 0 &&
		(groups[7] === 0 || groups[7] === 1)
	) {
		return true;
	}

	// fe80::/10 (link-local)
	if ((groups[0] & 0xffc0) === 0xfe80) return true;

	// fc00::/7 (unique local address)
	if ((groups[0] & 0xfe00) === 0xfc00) return true;

	// ff00::/8 (multicast)
	if ((groups[0] & 0xff00) === 0xff00) return true;

	// IPv4-mapped (::ffff:0:0/96) and deprecated IPv4-compatible (::0.0.0.0/96)
	if ((isAllZeroPrefix5 && groups[5] === 0xffff) || isAllZeroPrefix6) {
		const a = groups[6] >> 8;
		const b = groups[6] & 0xff;
		const c = groups[7] >> 8;
		const d = groups[7] & 0xff;
		if (isBlockedIpv4Octets(a, b, c, d)) {
			return true;
		}
	}

	return false;
}

/**
 * Validate that a URL is a public http: or https: destination safe to probe.
 * Rejects non-HTTP(S) schemes, loopback hostnames, RFC1918 private networks,
 * link-local / cloud metadata ranges, and IPv4-mapped IPv6 equivalents.
 */
export const validatePublicHttpUrl = (
	urlStr: string,
): PublicHttpUrlValidationResult => {
	if (typeof urlStr !== "string") {
		return { valid: false, reason: "Blocked: Invalid URL" };
	}

	let parsed: URL;
	try {
		parsed = new URL(urlStr.trim());
	} catch {
		return { valid: false, reason: "Blocked: Invalid URL" };
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { valid: false, reason: "Blocked: Unsupported URL scheme" };
	}

	const rawHost = parsed.hostname.toLowerCase();
	if (!rawHost) {
		return { valid: false, reason: "Blocked: Invalid URL" };
	}

	const isBracketedIpv6 = rawHost.startsWith("[") && rawHost.endsWith("]");
	const unbracketed = isBracketedIpv6 ? rawHost.slice(1, -1) : rawHost;
	const host = unbracketed.replace(/\.+$/, "");

	if (!host) {
		return { valid: false, reason: "Blocked: Invalid URL" };
	}

	if (host === "localhost" || host.endsWith(".localhost")) {
		return { valid: false, reason: "Blocked: Local or private network URL" };
	}

	if (isBracketedIpv6 || host.includes(":")) {
		if (isBlockedIpv6(host)) {
			return { valid: false, reason: "Blocked: Local or private network URL" };
		}
		return { valid: true, url: parsed.href };
	}

	const ipv4 = parseIpv4Octets(host);
	if (ipv4 && isBlockedIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3])) {
		return { valid: false, reason: "Blocked: Local or private network URL" };
	}

	return { valid: true, url: parsed.href };
};

/** Return true if a URL is a valid public http: or https: target */
export const isPublicHttpUrl = (urlStr: string): boolean =>
	validatePublicHttpUrl(urlStr).valid;
