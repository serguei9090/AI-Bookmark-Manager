import type { Bookmark, Folder } from "../types";

export type ReorganizeMode = "smart" | "force" | "selected";

export interface ApplyOrganizeMappingOptions {
	readonly bookmarks: readonly Bookmark[];
	readonly webTargets: readonly Bookmark[];
	readonly aiFolders: readonly Folder[];
	readonly mapping: Readonly<Record<string, string | null>>;
	readonly aiToRealFolderMap: Readonly<Record<string, string | null>>;
	readonly mode: ReorganizeMode;
	readonly includeManual: boolean;
}

export interface ApplyOrganizeMappingResult {
	readonly updatedBookmarks: Bookmark[];
	readonly reorganizedCount: number;
}

/**
 * Filter AI folder IDs referenced by allowed target bookmarks so unknown or
 * out-of-scope entries never trigger folder resolution or creation.
 */
export function collectAllowedTargetAiFolderIds(
	webTargets: readonly Bookmark[],
	aiFolders: readonly Folder[],
	mapping: Readonly<Record<string, string | null>>,
): string[] {
	const webTargetIds = new Set(webTargets.map((b) => b.id));
	const knownAiFolderIds = new Set(aiFolders.map((f) => f.id));
	const uniqueIds = new Set<string>();

	for (const bookmarkId of webTargetIds) {
		if (!Object.hasOwn(mapping, bookmarkId)) continue;
		const targetAiId = mapping[bookmarkId];
		if (typeof targetAiId === "string" && knownAiFolderIds.has(targetAiId)) {
			uniqueIds.add(targetAiId);
		}
	}

	return Array.from(uniqueIds);
}

/**
 * Apply an AI reorganization mapping to bookmarks while enforcing:
 * - Only bookmarks in `webTargets` can be updated
 * - Manually locked bookmarks are preserved unless `mode === "selected"` or (`mode === "force"` && `includeManual`)
 * - Unknown non-null `targetAiId` values are ignored rather than coerced to `null`
 */
export function applyOrganizeMapping({
	bookmarks,
	webTargets,
	aiFolders,
	mapping,
	aiToRealFolderMap,
	mode,
	includeManual,
}: ApplyOrganizeMappingOptions): ApplyOrganizeMappingResult {
	const webTargetIds = new Set(webTargets.map((b) => b.id));
	const knownAiFolderIds = new Set(aiFolders.map((f) => f.id));
	const preserveManualLocks =
		mode !== "selected" && (mode !== "force" || !includeManual);

	let reorganizedCount = 0;

	const updatedBookmarks = bookmarks.map((b) => {
		if (!webTargetIds.has(b.id)) return b;
		if (b.manuallyAssigned && preserveManualLocks) return b;
		if (!Object.hasOwn(mapping, b.id)) return b;

		const targetAiId = mapping[b.id];
		if (targetAiId === undefined) return b;

		let realId: string | null = null;
		if (targetAiId !== null) {
			if (!knownAiFolderIds.has(targetAiId)) return b;
			const resolvedId = aiToRealFolderMap[targetAiId];
			if (!resolvedId) return b;
			realId = resolvedId;
		}

		reorganizedCount++;
		return {
			...b,
			folderId: realId,
			manuallyAssigned: false, // AI sorted are not locked
		};
	});

	return { updatedBookmarks, reorganizedCount };
}

export interface ApplyCategoriesAutoSortOptions {
	readonly bookmarks: readonly Bookmark[];
	readonly webBookmarks: readonly Bookmark[];
	readonly aiFolders: readonly Folder[];
	readonly mapping: Readonly<Record<string, string | null>>;
	readonly resolveRealFolderId: (aiFolderId: string | null) => string | null;
}

/**
 * Apply an AI auto-sort mapping in CategoriesView while enforcing:
 * - Only bookmarks in `webBookmarks` can be updated
 * - Manually locked bookmarks are preserved
 * - Unknown non-null `targetAiId` values are ignored rather than coerced to `null`
 */
export function applyCategoriesAutoSortMapping({
	bookmarks,
	webBookmarks,
	aiFolders,
	mapping,
	resolveRealFolderId,
}: ApplyCategoriesAutoSortOptions): Bookmark[] {
	const webBookmarkIds = new Set(webBookmarks.map((b) => b.id));
	const knownAiFolderIds = new Set(aiFolders.map((f) => f.id));

	return bookmarks.map((b) => {
		if (b.manuallyAssigned || !webBookmarkIds.has(b.id)) return b;
		if (!Object.hasOwn(mapping, b.id)) return b;

		const targetAiId = mapping[b.id];
		if (targetAiId === undefined) return b;
		if (targetAiId !== null && !knownAiFolderIds.has(targetAiId)) return b;

		return {
			...b,
			folderId: resolveRealFolderId(targetAiId),
		};
	});
}
