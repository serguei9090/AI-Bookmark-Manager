/**
 * Local File Export for MCP
 *
 * mcp-server/src/index.ts already reads a plain `{ bookmarks, folders }` JSON
 * file via BOOKMARKS_DATA_PATH — that support was built and tested before
 * this file existed. What was missing was a way to actually write one: a
 * browser extension can't touch an arbitrary path on disk, and Chrome's
 * native Bookmarks file (which MCP falls back to) is exactly the file
 * Chrome's own sync engine writes to, so anything living there is
 * unavoidably synced cross-device — the opposite of what embeddings need
 * (see syncStorage.ts's stripEmbeddings). The File System Access API is the
 * only way to get a real local file: the user grants access to one location
 * once, and this module remembers it and keeps it updated after that.
 */

import type { Bookmark, Folder } from "../types";
import type { SearchSettingsMeta } from "./syncStorage";

const DB_NAME = "ai-bookmark-manager-file-export";
const STORE_NAME = "handles";
const HANDLE_KEY = "mcp-export-handle";

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, 1);
		req.onupgradeneeded = () => {
			req.result.createObjectStore(STORE_NAME);
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

async function getStoredHandle(): Promise<FileSystemFileHandle | null> {
	try {
		const db = await openDb();
		return await new Promise((resolve, reject) => {
			const tx = db.transaction(STORE_NAME, "readonly");
			const req = tx.objectStore(STORE_NAME).get(HANDLE_KEY);
			req.onsuccess = () =>
				resolve((req.result as FileSystemFileHandle | undefined) ?? null);
			req.onerror = () => reject(req.error);
		});
	} catch {
		return null;
	}
}

async function setStoredHandle(
	handle: FileSystemFileHandle | null,
): Promise<void> {
	const db = await openDb();
	await new Promise<void>((resolve, reject) => {
		const tx = db.transaction(STORE_NAME, "readwrite");
		if (handle) {
			tx.objectStore(STORE_NAME).put(handle, HANDLE_KEY);
		} else {
			tx.objectStore(STORE_NAME).delete(HANDLE_KEY);
		}
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
	});
}

export function isFileExportSupported(): boolean {
	return typeof window !== "undefined" && "showSaveFilePicker" in window;
}

/** The handle only exposes a filename, never the full OS path (browser
 * sandboxing) — the user has to remember where they saved it themselves to
 * point BOOKMARKS_DATA_PATH at it. */
export async function getExportFileName(): Promise<string | null> {
	const handle = await getStoredHandle();
	return handle?.name ?? null;
}

export async function pickExportFile(): Promise<{
	ok: boolean;
	error?: string;
}> {
	if (!isFileExportSupported()) {
		return {
			ok: false,
			error: "This browser doesn't support the File System Access API.",
		};
	}
	try {
		const handle = await window.showSaveFilePicker({
			suggestedName: "ai-bookmarks-data.json",
			types: [
				{ description: "JSON", accept: { "application/json": [".json"] } },
			],
		});
		await setStoredHandle(handle);
		return { ok: true };
	} catch (e) {
		if (e instanceof DOMException && e.name === "AbortError") {
			return { ok: false };
		}
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}

export async function clearExportFile(): Promise<void> {
	await setStoredHandle(null);
}

export type ExportPayload = {
	bookmarks: Bookmark[];
	folders: Folder[];
	searchSettings?: SearchSettingsMeta;
};

/**
 * Writes the current library (embeddings included) to the chosen file.
 * `needsReauth` means the browser dropped write permission (commonly after
 * a restart) and silently declined to re-grant it because this call had no
 * active user gesture behind it — the caller should surface a prompt to
 * click an explicit "Export Now" button, which does carry a gesture.
 */
export async function writeExportFile(
	payload: ExportPayload,
): Promise<{ ok: boolean; needsReauth?: boolean; error?: string }> {
	const handle = await getStoredHandle();
	if (!handle) return { ok: false, error: "No export file configured." };

	try {
		let permission = await handle.queryPermission({ mode: "readwrite" });
		if (permission !== "granted") {
			permission = await handle.requestPermission({ mode: "readwrite" });
		}
		if (permission !== "granted") {
			return {
				ok: false,
				needsReauth: true,
				error: "Write permission was not granted.",
			};
		}

		const writable = await handle.createWritable();
		await writable.write(JSON.stringify(payload, null, 2));
		await writable.close();
		return { ok: true };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}
