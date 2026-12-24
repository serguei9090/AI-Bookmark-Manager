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
