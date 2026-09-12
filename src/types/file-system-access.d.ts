/**
 * Minimal ambient types for the File System Access API — not yet part of
 * TypeScript's bundled DOM lib. Only the surface fileExport.ts actually uses.
 */
export {};

declare global {
	interface FileSystemFileHandle {
		queryPermission(descriptor?: {
			mode?: "read" | "readwrite";
		}): Promise<PermissionState>;
		requestPermission(descriptor?: {
			mode?: "read" | "readwrite";
		}): Promise<PermissionState>;
		createWritable(options?: {
			keepExistingData?: boolean;
		}): Promise<FileSystemWritableFileStream>;
	}

	interface FileSystemWritableFileStream extends WritableStream {
		write(data: BufferSource | Blob | string): Promise<void>;
		seek(position: number): Promise<void>;
		truncate(size: number): Promise<void>;
	}

	interface Window {
		showSaveFilePicker(options?: {
			suggestedName?: string;
			types?: { description?: string; accept: Record<string, string[]> }[];
			excludeAcceptAllOption?: boolean;
		}): Promise<FileSystemFileHandle>;
	}
}
