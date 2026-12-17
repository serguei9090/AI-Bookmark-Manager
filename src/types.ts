export type Bookmark = {
	id: string;
	title: string;
	url: string;
	folderId: string | null;
	tags: string[];
	summary: string;
	dateAdded: number;
	favicon?: string;
	manuallyAssigned?: boolean;
	ignoredDead?: boolean;
	aiFailed?: boolean;
	/** Last AI failure message, kept so failures are diagnosable after the fact. */
	aiError?: string;
	/** Set when auto-organize starts, cleared when it finishes (success or
	 * failure). Lets the UI show a "processing" spinner instead of jumping
	 * straight to a failed/retry state while a run is genuinely in flight —
	 * and, if it's stale past AI_PROCESSING_STALE_MS, tells the UI the run
	 * silently died (e.g. the service worker got killed mid-fetch) so it can
	 * fall back to offering Retry instead of spinning forever. */
	aiProcessingStartedAt?: number;
};

/** How long a bookmark can sit with `aiProcessingStartedAt` set before the UI
 * gives up waiting and treats it as stalled (offers Retry) instead of still
 * spinning. Auto-organize normally finishes in a few seconds; this only
 * kicks in when the run died without ever clearing the marker. */
export const AI_PROCESSING_STALE_MS = 90_000;

export type Folder = {
	id: string;
	parentId: string | null; // supports subfolders nesting nested trees
	name: string;
	promptContext: string;
};

export type AIProvider = "openai" | "gemini" | "ollama" | "lmstudio" | "custom";

export type Settings = {
	provider: AIProvider;
	model: string;
	customUrl: string;
	apiKey: string;
	systemPrompt: string;
	darkMode: boolean;
	temperature: number;
	maxTokens: number;
	viewMode: "extension" | "dashboard"; // simulation layout matching user requested chrome extension concept
	geminiUrl?: string;
	geminiApiKey?: string;
	openaiUrl?: string;
	openaiApiKey?: string;
	ollamaUrl?: string;
	ollamaApiKey?: string;
	lmstudioUrl?: string;
	lmstudioApiKey?: string;
	customApiKey?: string;
	maxHistoryEntries?: number;
	autoOrganizeEnabled?: boolean;
	monitoredFolderId?: string;
	apiRequestsPerMinute?: number;
};

export type Proposal = {
	id: string;
	name: string;
	promptContext: string;
};

export type CollectionReverseDelta<T extends { id: string }> = {
	/** IDs added by the mutation — removed when reverting. */
	removedIds: string[];
	/** Prior records for items that were deleted or modified — restored when reverting. */
	restored: T[];
};

export type HistoryReverseDelta = {
	bookmarks: CollectionReverseDelta<Bookmark>;
	folders: CollectionReverseDelta<Folder>;
};

export type DeltaHistoryEntry = {
	version: 2;
	id: string;
	timestamp: number;
	description: string;
	bookmarkCount: number;
	folderCount: number;
	delta: HistoryReverseDelta;
	/** Lightweight fingerprint of the post-mutation state to detect external divergence. */
	stateHash?: string;
	/** Fallback full snapshot recorded only when live state diverges externally while offline. */
	fallbackSnapshot?: {
		bookmarks: Bookmark[];
		folders: Folder[];
	};
};

export type LegacyHistoryEntry = {
	version?: 1;
	id: string;
	bookmarks: Bookmark[];
	folders: Folder[];
	timestamp: number;
	description: string;
	bookmarkCount?: number;
	folderCount?: number;
};

export type HistoryEntry = DeltaHistoryEntry | LegacyHistoryEntry;

export type HealthScanHistoryEntry = {
	id: string;
	timestamp: number;
	folderId: string;
	folderName: string;
	summary: {
		alive: number;
		dead: number;
		unhealthy: number;
		ignored: number;
	};
	results: Record<string, { alive: boolean; status: number; message: string }>;
};

export type LastScanResultsState = {
	results: Record<string, { alive: boolean; status: number; message: string }>;
	scopeFolderId: string;
	scanState: "idle" | "scanning" | "complete";
	scannedCount: number;
	totalToScan: number;
};

export type ToastType = "success" | "error" | "info" | "warning";

export type Toast = {
	id: string;
	message: string;
	type: ToastType;
};
