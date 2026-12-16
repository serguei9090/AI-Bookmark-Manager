import type { Bookmark, Folder } from "../types";

export interface FolderBookmarkCounts {
	readonly direct: number;
	readonly total: number;
	readonly hasSubfolders: boolean;
}

export const EMPTY_FOLDER_COUNTS: FolderBookmarkCounts = {
	direct: 0,
	total: 0,
	hasSubfolders: false,
};

interface RealFolderLookup {
	readonly folders: readonly Folder[];
	readonly firstIndexById: ReadonlyMap<string, number>;
	readonly firstIndexByLowerName: ReadonlyMap<string, number>;
}

/** Resolve a simulated blueprint folder ID to a real browser/storage folder ID by name */
export const getRealFolderId = (
	aiFolderId: string | null,
	aiFolders: Folder[],
	folders: Folder[],
): string | null => {
	if (!aiFolderId) return null;
	const aiFolder = aiFolders.find((f) => f.id === aiFolderId);
	if (!aiFolder) return null;
	const realFolder = folders.find(
		(rf) =>
			rf.id === aiFolder.id ||
			rf.name.toLowerCase() === aiFolder.name.toLowerCase(),
	);
	return realFolder ? realFolder.id : null;
};

/** Build a parent-to-children adjacency map in a single O(F) pass. */
export const buildFolderChildrenMap = (
	folders: readonly Folder[],
): Map<string, string[]> => {
	const childrenByParent = new Map<string, string[]>();
	const seenByParent = new Map<string, Set<string>>();

	for (const folder of folders) {
		if (!folder.parentId) continue;

		let seen = seenByParent.get(folder.parentId);
		if (!seen) {
			seen = new Set<string>();
			seenByParent.set(folder.parentId, seen);
		}
		if (seen.has(folder.id)) continue;
		seen.add(folder.id);

		const children = childrenByParent.get(folder.parentId);
		if (children) {
			children.push(folder.id);
		} else {
			childrenByParent.set(folder.parentId, [folder.id]);
		}
	}

	return childrenByParent;
};

/** Count direct bookmarks per folderId in a single O(B) pass. */
const buildDirectBookmarkCountMap = (
	bookmarks: readonly Bookmark[],
): Map<string, number> => {
	const directCounts = new Map<string, number>();

	for (const bookmark of bookmarks) {
		if (bookmark.folderId === null) continue;
		directCounts.set(
			bookmark.folderId,
			(directCounts.get(bookmark.folderId) ?? 0) + 1,
		);
	}

	return directCounts;
};

/** Return a Set containing folderId and all its descendant IDs, with cycle protection. */
export const getDescendantFolderIds = (
	folderId: string,
	childrenByParent: ReadonlyMap<string, readonly string[]>,
): Set<string> => {
	const visited = new Set<string>();
	const stack: string[] = [folderId];

	while (stack.length > 0) {
		const currentId = stack.pop();
		if (currentId === undefined || visited.has(currentId)) {
			continue;
		}
		visited.add(currentId);

		const children = childrenByParent.get(currentId);
		if (!children) continue;

		for (const childId of children) {
			if (!visited.has(childId)) {
				stack.push(childId);
			}
		}
	}

	return visited;
};

const computeCycleFallbackCounts = (
	folderId: string,
	childrenByParent: ReadonlyMap<string, readonly string[]>,
	directCounts: ReadonlyMap<string, number>,
): FolderBookmarkCounts => {
	const descendants = getDescendantFolderIds(folderId, childrenByParent);
	let total = 0;
	for (const descendantId of descendants) {
		total += directCounts.get(descendantId) ?? 0;
	}
	return {
		direct: directCounts.get(folderId) ?? 0,
		total,
		hasSubfolders: descendants.size > 1,
	};
};

interface RealSubtreeResult {
	readonly counts: FolderBookmarkCounts;
	readonly hitCycle: boolean;
}

const computeRealSubtree = (
	folderId: string,
	childrenByParent: ReadonlyMap<string, readonly string[]>,
	directCounts: ReadonlyMap<string, number>,
	countsMap: Map<string, FolderBookmarkCounts>,
	cycleNodes: ReadonlySet<string>,
	visiting: Set<string>,
): RealSubtreeResult => {
	if (cycleNodes.has(folderId)) {
		return { counts: EMPTY_FOLDER_COUNTS, hitCycle: true };
	}
	const cached = countsMap.get(folderId);
	if (cached) {
		return { counts: cached, hitCycle: false };
	}

	visiting.add(folderId);
	const children = childrenByParent.get(folderId);
	const direct = directCounts.get(folderId) ?? 0;
	let total = direct;
	let hitCycle = false;

	if (children) {
		for (const childId of children) {
			if (visiting.has(childId)) {
				hitCycle = true;
				continue;
			}
			const childResult = computeRealSubtree(
				childId,
				childrenByParent,
				directCounts,
				countsMap,
				cycleNodes,
				visiting,
			);
			if (childResult.hitCycle) {
				hitCycle = true;
			} else {
				total += childResult.counts.total;
			}
		}
	}

	visiting.delete(folderId);

	if (hitCycle) {
		return { counts: EMPTY_FOLDER_COUNTS, hitCycle: true };
	}

	const counts: FolderBookmarkCounts = {
		direct,
		total,
		hasSubfolders: Boolean(children && children.length > 0),
	};
	countsMap.set(folderId, counts);
	return { counts, hitCycle: false };
};

/**
 * Precompute `{ direct, total, hasSubfolders }` for every real folder in O(F + B) time
 * for acyclic trees, with cycle-safe fallback for malformed `parentId` references.
 */
export const buildFolderBookmarkCounts = (
	folders: readonly Folder[],
	bookmarks: readonly Bookmark[],
	childrenByParent?: ReadonlyMap<string, readonly string[]>,
): Map<string, FolderBookmarkCounts> => {
	const adjacency = childrenByParent ?? buildFolderChildrenMap(folders);
	const directCounts = buildDirectBookmarkCountMap(bookmarks);
	const countsMap = new Map<string, FolderBookmarkCounts>();
	const cycleNodes = new Set<string>();
	const visiting = new Set<string>();

	for (const folder of folders) {
		if (countsMap.has(folder.id)) continue;
		const result = computeRealSubtree(
			folder.id,
			adjacency,
			directCounts,
			countsMap,
			cycleNodes,
			visiting,
		);
		if (result.hitCycle) {
			cycleNodes.add(folder.id);
			countsMap.set(
				folder.id,
				computeCycleFallbackCounts(folder.id, adjacency, directCounts),
			);
		}
	}

	return countsMap;
};

const buildRealFolderLookup = (
	folders: readonly Folder[],
): RealFolderLookup => {
	const firstIndexById = new Map<string, number>();
	const firstIndexByLowerName = new Map<string, number>();

	for (let i = 0; i < folders.length; i++) {
		const folder = folders[i];
		if (!firstIndexById.has(folder.id)) {
			firstIndexById.set(folder.id, i);
		}
		const lowerName = folder.name.toLowerCase();
		if (!firstIndexByLowerName.has(lowerName)) {
			firstIndexByLowerName.set(lowerName, i);
		}
	}

	return { folders, firstIndexById, firstIndexByLowerName };
};

/**
 * Resolve a blueprint folder to its real folder ID using indexed lookups with
 * exact `Array.find((rf) => rf.id === ai.id || rf.name.toLowerCase() === ai.name.toLowerCase())`
 * precedence (lowest array index wins).
 */
const resolveIndexedRealFolderId = (
	aiFolder: Folder,
	lookup: RealFolderLookup,
): string | null => {
	const idIndex = lookup.firstIndexById.get(aiFolder.id);
	const nameIndex = lookup.firstIndexByLowerName.get(
		aiFolder.name.toLowerCase(),
	);

	if (idIndex === undefined && nameIndex === undefined) {
		return null;
	}
	if (idIndex === undefined) {
		return lookup.folders[nameIndex as number].id;
	}
	if (nameIndex === undefined) {
		return lookup.folders[idIndex].id;
	}
	return lookup.folders[Math.min(idIndex, nameIndex)].id;
};

const getBlueprintDirectCount = (
	aiFolderId: string,
	realFolderId: string | null,
	directCounts: ReadonlyMap<string, number>,
): number => {
	const aiCount = directCounts.get(aiFolderId) ?? 0;
	if (realFolderId === null || realFolderId === aiFolderId) {
		return aiCount;
	}
	return aiCount + (directCounts.get(realFolderId) ?? 0);
};

const sumBookmarkCounts = (
	folderIds: ReadonlySet<string>,
	directCounts: ReadonlyMap<string, number>,
): number => {
	let total = 0;
	for (const folderId of folderIds) {
		total += directCounts.get(folderId) ?? 0;
	}
	return total;
};

const computeBlueprintCycleFallbackCounts = (
	aiFolderId: string,
	aiChildrenByParent: ReadonlyMap<string, readonly string[]>,
	resolvedRealIdByAiId: ReadonlyMap<string, string | null>,
	directCounts: ReadonlyMap<string, number>,
): FolderBookmarkCounts => {
	const descendants = getDescendantFolderIds(aiFolderId, aiChildrenByParent);
	const matchedFolderIds = new Set<string>();

	for (const descendantAiId of descendants) {
		if (directCounts.has(descendantAiId)) {
			matchedFolderIds.add(descendantAiId);
		}
		const realId = resolvedRealIdByAiId.get(descendantAiId) ?? null;
		if (realId !== null && directCounts.has(realId)) {
			matchedFolderIds.add(realId);
		}
	}

	const directRealId = resolvedRealIdByAiId.get(aiFolderId) ?? null;
	return {
		direct: getBlueprintDirectCount(aiFolderId, directRealId, directCounts),
		total: sumBookmarkCounts(matchedFolderIds, directCounts),
		hasSubfolders: descendants.size > 1,
	};
};

interface BlueprintSubtreeResult {
	readonly matchedFolderIds: ReadonlySet<string>;
	readonly hitCycle: boolean;
}

const computeBlueprintSubtree = (
	aiFolderId: string,
	aiChildrenByParent: ReadonlyMap<string, readonly string[]>,
	resolvedRealIdByAiId: ReadonlyMap<string, string | null>,
	directCounts: ReadonlyMap<string, number>,
	countsMap: Map<string, FolderBookmarkCounts>,
	matchedIdsByAiId: Map<string, ReadonlySet<string>>,
	cycleNodes: ReadonlySet<string>,
	visiting: Set<string>,
): BlueprintSubtreeResult => {
	if (cycleNodes.has(aiFolderId)) {
		return { matchedFolderIds: new Set<string>(), hitCycle: true };
	}
	const cachedMatched = matchedIdsByAiId.get(aiFolderId);
	if (cachedMatched) {
		return { matchedFolderIds: cachedMatched, hitCycle: false };
	}

	visiting.add(aiFolderId);
	const children = aiChildrenByParent.get(aiFolderId);
	const matchedFolderIds = new Set<string>();

	if (directCounts.has(aiFolderId)) {
		matchedFolderIds.add(aiFolderId);
	}
	const directRealId = resolvedRealIdByAiId.get(aiFolderId) ?? null;
	if (directRealId !== null && directCounts.has(directRealId)) {
		matchedFolderIds.add(directRealId);
	}

	let hitCycle = false;
	if (children) {
		for (const childId of children) {
			if (visiting.has(childId)) {
				hitCycle = true;
				continue;
			}
			const childResult = computeBlueprintSubtree(
				childId,
				aiChildrenByParent,
				resolvedRealIdByAiId,
				directCounts,
				countsMap,
				matchedIdsByAiId,
				cycleNodes,
				visiting,
			);
			if (childResult.hitCycle) {
				hitCycle = true;
			} else {
				for (const matchedId of childResult.matchedFolderIds) {
					matchedFolderIds.add(matchedId);
				}
			}
		}
	}

	visiting.delete(aiFolderId);

	if (hitCycle) {
		return { matchedFolderIds: new Set<string>(), hitCycle: true };
	}

	matchedIdsByAiId.set(aiFolderId, matchedFolderIds);
	countsMap.set(aiFolderId, {
		direct: getBlueprintDirectCount(aiFolderId, directRealId, directCounts),
		total: sumBookmarkCounts(matchedFolderIds, directCounts),
		hasSubfolders: Boolean(children && children.length > 0),
	});
	return { matchedFolderIds, hitCycle: false };
};

/**
 * Precompute deduplicated `{ direct, total, hasSubfolders }` counts for every
 * blueprint category folder using indexed real-folder resolution.
 */
export const buildBlueprintFolderBookmarkCounts = (
	aiFolders: readonly Folder[],
	folders: readonly Folder[],
	bookmarks: readonly Bookmark[],
): Map<string, FolderBookmarkCounts> => {
	const directCounts = buildDirectBookmarkCountMap(bookmarks);
	const realFolderLookup = buildRealFolderLookup(folders);
	const aiChildrenByParent = buildFolderChildrenMap(aiFolders);
	const resolvedRealIdByAiId = new Map<string, string | null>();

	for (const aiFolder of aiFolders) {
		if (!resolvedRealIdByAiId.has(aiFolder.id)) {
			resolvedRealIdByAiId.set(
				aiFolder.id,
				resolveIndexedRealFolderId(aiFolder, realFolderLookup),
			);
		}
	}

	const countsMap = new Map<string, FolderBookmarkCounts>();
	const matchedIdsByAiId = new Map<string, ReadonlySet<string>>();
	const cycleNodes = new Set<string>();
	const visiting = new Set<string>();

	for (const aiFolder of aiFolders) {
		if (countsMap.has(aiFolder.id)) continue;
		const result = computeBlueprintSubtree(
			aiFolder.id,
			aiChildrenByParent,
			resolvedRealIdByAiId,
			directCounts,
			countsMap,
			matchedIdsByAiId,
			cycleNodes,
			visiting,
		);
		if (result.hitCycle) {
			cycleNodes.add(aiFolder.id);
			countsMap.set(
				aiFolder.id,
				computeBlueprintCycleFallbackCounts(
					aiFolder.id,
					aiChildrenByParent,
					resolvedRealIdByAiId,
					directCounts,
				),
			);
		}
	}

	return countsMap;
};
