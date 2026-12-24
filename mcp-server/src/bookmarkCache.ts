import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface Bookmark {
	id: string;
	title: string;
	url: string;
	folderId: string | null;
	tags: string[];
	summary: string;
	dateAdded: number;
}

export interface Folder {
	id: string;
	parentId: string | null;
	name: string;
	promptContext: string;
}

export interface BookmarkData {
	bookmarks: Bookmark[];
	folders: Folder[];
}

export interface FileStatSignature {
	mtimeMs: number;
	size: number;
	ino: number;
}

export interface BookmarkLoaderDeps {
	stat: (filePath: string) => Promise<FileStatSignature>;
	readFile: (filePath: string, encoding: BufferEncoding) => Promise<string>;
	env: NodeJS.ProcessEnv;
}

interface CacheEntry {
	filePath: string;
	stat: FileStatSignature;
	data: BookmarkData;
}

interface ParseResult {
	data: BookmarkData;
	hasTornMetadata: boolean;
}

interface DetectedPath {
	filePath: string;
	stat: FileStatSignature;
}

type ChromeNode = {
	id: string;
	name: string;
	type: "url" | "folder";
	url?: string;
	children?: ChromeNode[];
	date_added?: string;
};

type ChromeBookmarksFile = {
	roots: Record<string, ChromeNode>;
	version: number;
};

type SyncBookmarkMeta = {
	tags?: string[];
	summary?: string;
};

type SyncFolderMeta = {
	promptContext?: string;
};

type SyncedMetadata = {
	bookmarks: Record<string, SyncBookmarkMeta>;
	folders: Record<string, SyncFolderMeta>;
};

type MetadataChunk = {
	index: number;
	total: number;
	data: string;
};

const CHUNK_PREFIX = "bm_meta_v1_";
const METADATA_FOLDER_NAME = ".ai_bookmark_metadata";
const searchHaystacksCache = new WeakMap<BookmarkData, readonly string[]>();

function buildSearchHaystack(bm: Bookmark): string {
	return [bm.title, bm.url, bm.summary, ...bm.tags].join(" ").toLowerCase();
}

export function getSearchHaystacks(data: BookmarkData): readonly string[] {
	const cached = searchHaystacksCache.get(data);
	if (cached && cached.length === data.bookmarks.length) {
		return cached;
	}
	const haystacks = data.bookmarks.map(buildSearchHaystack);
	searchHaystacksCache.set(data, haystacks);
	return haystacks;
}

function getErrorCode(error: unknown): string | undefined {
	if (typeof error === "object" && error !== null && "code" in error) {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

function isMissingFileError(error: unknown): boolean {
	const code = getErrorCode(error);
	return code === "ENOENT" || code === "ENOTDIR";
}

function getCandidatePaths(env: NodeJS.ProcessEnv): string[] {
	const home = env.HOME || env.USERPROFILE || "";
	const localAppData = env.LOCALAPPDATA || "";

	return [
		path.join(
			localAppData,
			"Google",
			"Chrome",
			"User Data",
			"Default",
			"Bookmarks",
		),
		path.join(
			home,
			"Library",
			"Application Support",
			"Google",
			"Chrome",
			"Default",
			"Bookmarks",
		),
		path.join(home, ".config", "google-chrome", "Default", "Bookmarks"),
		path.join(
			localAppData,
			"Microsoft",
			"Edge",
			"User Data",
			"Default",
			"Bookmarks",
		),
		path.join(
			localAppData,
			"BraveSoftware",
			"Brave-Browser",
			"User Data",
			"Default",
			"Bookmarks",
		),
	];
}

function findMetadataFolder(
	roots: Record<string, ChromeNode>,
): ChromeNode | null {
	const stack = Object.values(roots);
	while (stack.length > 0) {
		const node = stack.pop();
		if (!node) continue;
		if (node.type === "folder" && node.name === METADATA_FOLDER_NAME) {
			return node;
		}
		if (node.children) {
			for (let i = node.children.length - 1; i >= 0; i--) {
				stack.push(node.children[i]);
			}
		}
	}
	return null;
}

function extractMetadataChunks(metadataFolder: ChromeNode): MetadataChunk[] {
	const chunks: MetadataChunk[] = [];
	for (const child of metadataFolder.children ?? []) {
		if (!child.name?.startsWith(CHUNK_PREFIX)) continue;
		const headerEnd = child.name.indexOf(":::");
		if (headerEnd === -1) continue;

		const header = child.name.slice(0, headerEnd);
		const content = child.name.slice(headerEnd + 3);
		const parts = header.replace(CHUNK_PREFIX, "").split("_");
		const index = Number.parseInt(parts[0], 10);
		const total = Number.parseInt(parts[1], 10);
		if (!Number.isNaN(index) && !Number.isNaN(total)) {
			chunks.push({ index, total, data: content });
		}
	}
	return chunks;
}

function parseShadowMetadata(metadataFolder: ChromeNode | null): {
	syncedMeta: SyncedMetadata;
	hasTornMetadata: boolean;
} {
	const emptyMeta: SyncedMetadata = { bookmarks: {}, folders: {} };
	if (!metadataFolder?.children) {
		return { syncedMeta: emptyMeta, hasTornMetadata: false };
	}

	const chunks = extractMetadataChunks(metadataFolder);

	// Guard against a torn read: the extension deletes and recreates chunk
	// nodes one Chrome API call at a time with no locking, so reading mid
	// -write (or racing another device's sync) can see a mix of two
	// different writes' chunks. Only reconstruct from a complete,
	// self-consistent set — same validation as the extension's own
	// reassembleChunks() in src/services/syncStorage.ts.
	const isConsistent =
		chunks.length > 0 &&
		chunks.every((c) => c.total === chunks[0].total) &&
		new Set(chunks.map((c) => c.index)).size === chunks[0].total;

	if (isConsistent) {
		chunks.sort((a, b) => a.index - b.index);
		const fullJson = chunks.map((c) => c.data).join("");
		try {
			const parsed = JSON.parse(fullJson) as SyncedMetadata;
			return { syncedMeta: parsed, hasTornMetadata: false };
		} catch (e) {
			console.error("[MCP] Error parsing shadow metadata:", e);
			return { syncedMeta: emptyMeta, hasTornMetadata: true };
		}
	}

	if (chunks.length > 0) {
		console.error(
			"[MCP] Shadow metadata chunk set is inconsistent (torn read) — ignoring until the next sync.",
		);
		return { syncedMeta: emptyMeta, hasTornMetadata: true };
	}

	return { syncedMeta: emptyMeta, hasTornMetadata: false };
}

function collectBookmarksAndFolders(
	roots: Record<string, ChromeNode>,
	syncedMeta: SyncedMetadata,
): BookmarkData {
	const bookmarksList: Bookmark[] = [];
	const foldersList: Folder[] = [];
	const haystacks: string[] = [];

	const traverse = (node: ChromeNode, parentId: string | null) => {
		if (node.name === METADATA_FOLDER_NAME) return;

		if (node.type === "folder") {
			if (node.id !== "0") {
				const meta = syncedMeta.folders[node.id] || {};
				foldersList.push({
					id: node.id,
					parentId,
					name: node.name,
					promptContext: meta.promptContext || "",
				});
			}
			if (node.children) {
				for (const child of node.children) traverse(child, node.id);
			}
		} else if (node.type === "url") {
			const meta = syncedMeta.bookmarks[node.id] || {};
			const bookmark: Bookmark = {
				id: node.id,
				title: node.name,
				url: node.url || "",
				folderId: parentId,
				tags: meta.tags || [],
				summary: meta.summary || "",
				dateAdded: Number(node.date_added) || Date.now(),
			};
			bookmarksList.push(bookmark);
			haystacks.push(buildSearchHaystack(bookmark));
		}
	};

	for (const root of Object.values(roots)) {
		traverse(root, null);
	}

	const result: BookmarkData = {
		bookmarks: bookmarksList,
		folders: foldersList,
	};
	searchHaystacksCache.set(result, haystacks);
	return result;
}

function isStatMatch(
	entry: CacheEntry | null,
	filePath: string,
	stat: FileStatSignature,
): entry is CacheEntry {
	return (
		entry !== null &&
		entry.filePath === filePath &&
		entry.stat.mtimeMs === stat.mtimeMs &&
		entry.stat.size === stat.size &&
		entry.stat.ino === stat.ino
	);
}

function buildInFlightKey(filePath: string, stat: FileStatSignature): string {
	return `${filePath}\0${stat.ino}\0${stat.size}\0${stat.mtimeMs}`;
}

export function createBookmarkLoader(overrides?: Partial<BookmarkLoaderDeps>) {
	const statFile = overrides?.stat ?? ((p: string) => fs.stat(p));
	const readFile =
		overrides?.readFile ??
		((p: string, encoding: BufferEncoding) => fs.readFile(p, encoding));
	const getEnv = () => overrides?.env ?? process.env;

	let cachedAutoPath: string | null = null;
	let cacheEntry: CacheEntry | null = null;
	const inFlight = new Map<string, Promise<ParseResult>>();

	async function findDefaultChromeBookmarksPathWithStat(): Promise<DetectedPath | null> {
		const candidates = getCandidatePaths(getEnv());
		for (const candidatePath of candidates) {
			if (!candidatePath) continue;
			try {
				const stat = await statFile(candidatePath);
				return {
					filePath: candidatePath,
					stat: { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino },
				};
			} catch (error) {
				if (!isMissingFileError(error)) {
					console.error(
						"[MCP] Error checking Chrome Bookmarks path:",
						candidatePath,
						error,
					);
				}
			}
		}
		return null;
	}

	async function getDefaultChromeBookmarksPath(): Promise<string | null> {
		const detected = await findDefaultChromeBookmarksPathWithStat();
		return detected?.filePath ?? null;
	}

	async function parseChromeBookmarksFileWithStatus(
		filePath: string,
	): Promise<ParseResult> {
		const raw = await readFile(filePath, "utf-8");
		const data = JSON.parse(raw) as ChromeBookmarksFile;
		const roots = data.roots || {};
		const metadataFolder = findMetadataFolder(roots);
		const { syncedMeta, hasTornMetadata } = parseShadowMetadata(metadataFolder);

		return {
			data: collectBookmarksAndFolders(roots, syncedMeta),
			hasTornMetadata,
		};
	}

	async function parseChromeBookmarksFile(
		filePath: string,
	): Promise<BookmarkData> {
		const result = await parseChromeBookmarksFileWithStatus(filePath);
		return result.data;
	}

	async function loadFromValidatedPath(
		filePath: string,
		stat: FileStatSignature,
	): Promise<BookmarkData> {
		if (isStatMatch(cacheEntry, filePath, stat)) {
			return cacheEntry.data;
		}

		const key = buildInFlightKey(filePath, stat);
		let loadPromise = inFlight.get(key);
		if (!loadPromise) {
			loadPromise = parseChromeBookmarksFileWithStatus(filePath).finally(() => {
				inFlight.delete(key);
			});
			inFlight.set(key, loadPromise);
		}

		const result = await loadPromise;
		if (!result.hasTornMetadata) {
			cacheEntry = {
				filePath,
				stat: { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino },
				data: result.data,
			};
		}
		return result.data;
	}

	async function tryLoadExplicitPath(
		explicitPath: string,
	): Promise<BookmarkData | null> {
		let stat: FileStatSignature;
		try {
			stat = await statFile(explicitPath);
		} catch (error) {
			if (isMissingFileError(error)) {
				if (cacheEntry?.filePath === explicitPath) {
					cacheEntry = null;
				}
			} else {
				console.error(
					"[MCP] Error reading explicit bookmarks data path:",
					error,
				);
			}
			return null;
		}

		try {
			return await loadFromValidatedPath(explicitPath, stat);
		} catch (error) {
			console.error("[MCP] Error reading explicit bookmarks data path:", error);
			return null;
		}
	}

	async function tryLoadCachedAutoPath(): Promise<BookmarkData | null> {
		const targetPath = cachedAutoPath;
		if (!targetPath) return null;

		let stat: FileStatSignature;
		try {
			stat = await statFile(targetPath);
		} catch (error) {
			if (!isMissingFileError(error)) {
				console.error("[MCP] Error auto-parsing Chrome Bookmarks:", error);
			}
			cachedAutoPath = null;
			if (cacheEntry?.filePath === targetPath) {
				cacheEntry = null;
			}
			return null;
		}

		try {
			return await loadFromValidatedPath(targetPath, stat);
		} catch (error) {
			if (isMissingFileError(error)) {
				cachedAutoPath = null;
				if (cacheEntry?.filePath === targetPath) {
					cacheEntry = null;
				}
				return null;
			}
			console.error("[MCP] Error auto-parsing Chrome Bookmarks:", error);
			return { bookmarks: [], folders: [] };
		}
	}

	async function loadBookmarkData(): Promise<BookmarkData> {
		// Optional override, e.g. a non-default Chrome profile path.
		const explicitPath = getEnv().BOOKMARKS_DATA_PATH;
		if (explicitPath) {
			const explicitData = await tryLoadExplicitPath(explicitPath);
			if (explicitData) return explicitData;
		}

		// Try cached auto-detected path first (single async stat check).
		const cachedData = await tryLoadCachedAutoPath();
		if (cachedData) return cachedData;

		// Auto-detect native Chrome Bookmarks file (zero configuration).
		const detected = await findDefaultChromeBookmarksPathWithStat();
		if (detected) {
			cachedAutoPath = detected.filePath;
			try {
				return await loadFromValidatedPath(detected.filePath, detected.stat);
			} catch (error) {
				console.error("[MCP] Error auto-parsing Chrome Bookmarks:", error);
			}
		}

		return { bookmarks: [], folders: [] };
	}

	function clearCache(): void {
		cachedAutoPath = null;
		cacheEntry = null;
		inFlight.clear();
	}

	return {
		getDefaultChromeBookmarksPath,
		parseChromeBookmarksFile,
		loadBookmarkData,
		clearCache,
	};
}

const defaultLoader = createBookmarkLoader();

export const getDefaultChromeBookmarksPath =
	defaultLoader.getDefaultChromeBookmarksPath;
export const parseChromeBookmarksFile = defaultLoader.parseChromeBookmarksFile;
export const loadBookmarkData = defaultLoader.loadBookmarkData;
