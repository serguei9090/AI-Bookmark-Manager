import {
	AlertTriangle,
	Ban,
	Calendar,
	Check,
	CopyX,
	Edit3,
	ExternalLink,
	Eye,
	Globe,
	HeartCrack,
	History,
	Loader2,
	Play,
	Plus,
	RefreshCw,
	Search,
	ShieldCheck,
	Trash,
	Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppContext } from "../store";
import type {
	Bookmark,
	HealthScanHistoryEntry,
	LastScanResultsState,
} from "../types";
import {
	buildFolderBookmarkCounts,
	buildFolderChildrenMap,
	getDescendantFolderIds,
} from "../utils/folderUtils";
import { type LinkCheckResult, probeLink } from "../utils/linkProbe";
import {
	createScanSnapshot,
	createUiProgressFlusher,
	LINK_SCAN_CONCURRENCY,
	runLinkScanWorkers,
	SCAN_UI_FLUSH_INTERVAL_MS,
	type UiProgressFlusher,
} from "../utils/linkScanBatcher";
import {
	getSafeHttpUrl,
	getUrlDomain,
	isExtension,
	isUrlIgnored,
	validatePublicHttpUrl,
} from "../utils/urlUtils";
import { FormField } from "./ui/FormField";
import { IconButton } from "./ui/IconButton";
import { LiveRegion } from "./ui/LiveRegion";
import { ProgressBar } from "./ui/ProgressBar";
import { TabList } from "./ui/TabList";

type ScanResult = LinkCheckResult;

const performSingleCheck = async (
	url: string,
	signal: AbortSignal,
	timeoutMs = 8000,
): Promise<ScanResult> => {
	if (isExtension) {
		return new Promise((resolve) => {
			const onAbort = () => {
				resolve({ alive: false, status: 499, message: "Aborted" });
			};
			signal.addEventListener("abort", onAbort);

			chrome.runtime.sendMessage(
				{ type: "CHECK_LINK", url, timeoutMs },
				(res) => {
					signal.removeEventListener("abort", onAbort);
					if (chrome.runtime.lastError) {
						resolve({
							alive: false,
							status: 500,
							message: "Extension communication error",
						});
					} else {
						resolve(
							res || { alive: false, status: 500, message: "No response" },
						);
					}
				},
			);
		});
	}

	return probeLink(url, { signal, timeoutMs });
};

const checkUrlConnectivity = async (
	url: string,
	signal: AbortSignal,
): Promise<ScanResult> => {
	const lowerUrl = url.trim().toLowerCase();
	if (
		lowerUrl.startsWith("chrome://") ||
		lowerUrl.startsWith("chrome-extension://") ||
		lowerUrl.startsWith("about:") ||
		lowerUrl.startsWith("file://") ||
		lowerUrl.startsWith("javascript:") ||
		lowerUrl.startsWith("data:") ||
		lowerUrl.startsWith("vbscript:") ||
		lowerUrl.startsWith("view-source:")
	) {
		return { alive: true, status: 200, message: "System URL" };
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
	const timeoutMs = 8000;

	// 1. First Attempt
	let result = await performSingleCheck(safeUrl, signal, timeoutMs);
	if (signal.aborted) {
		throw new Error("Aborted");
	}

	const isOffline = result.status === 0 || result.status === 408;
	if (isOffline) {
		// Wait 1 second before retrying
		await new Promise<void>((resolve, reject) => {
			const timeout = setTimeout(resolve, 1000);
			const onAbort = () => {
				clearTimeout(timeout);
				reject(new Error("Aborted"));
			};
			signal.addEventListener("abort", onAbort);
		});

		if (signal.aborted) {
			throw new Error("Aborted");
		}

		result = await performSingleCheck(safeUrl, signal, timeoutMs);
		if (signal.aborted) {
			throw new Error("Aborted");
		}
	}

	// 2. Fallback to domain root if deep URL check fails with DNS error or timeout
	const stillOffline = result.status === 0 || result.status === 408;
	if (stillOffline) {
		let domainRoot = "";
		try {
			const parsed = new URL(safeUrl);
			domainRoot = `${parsed.protocol}//${parsed.host}/`;
		} catch {
			// ignore parsing error
		}

		if (domainRoot && domainRoot.toLowerCase() !== safeUrl.toLowerCase()) {
			try {
				const rootResult = await performSingleCheck(
					domainRoot,
					signal,
					timeoutMs,
				);
				if (signal.aborted) {
					throw new Error("Aborted");
				}

				const rootIsReachable =
					rootResult.alive ||
					(rootResult.status !== 0 && rootResult.status !== 408);
				if (rootIsReachable) {
					return {
						alive: false,
						status: 999, // Custom status code: Unhealthy HTTP (Host reachable but deep path DNS/Timeout)
						message: "Host Reachable (Page DNS/Timeout)",
					};
				}
			} catch {
				// Keep the original failure result
			}
		}
	}

	return result;
};

export function ToolsView() {
	const {
		bookmarks,
		folders,
		deleteBookmark,
		bulkDeleteBookmarks,
		updateBookmark,
		ignoredSites,
		addIgnoredSite,
		removeIgnoredSite,
		healthScanHistory,
		setHealthScanHistory,
		clearHealthScanHistory,
		lastScanResults,
		setLastScanResults,
	} = useAppContext();

	const [activeSubTab, setActiveSubTab] = useState<"duplicates" | "health">(
		"duplicates",
	);

	// ==========================================
	// 1. DUPLICATE FINDER STATE & LOGIC
	// ==========================================
	const duplicateGroups = useMemo(() => {
		const map = new Map<string, Bookmark[]>();
		bookmarks.forEach((b) => {
			const norm = b.url.trim().toLowerCase().replace(/\/$/, "");
			const g = map.get(norm) || [];
			g.push(b);
			map.set(norm, g);
		});

		return Array.from(map.entries())
			.filter(([_, items]) => items.length > 1)
			.map(([url, items]) => ({
				url,
				items: items.sort((a, b) => a.dateAdded - b.dateAdded),
			}));
	}, [bookmarks]);

	const totalDuplicateCount = useMemo(
		() => duplicateGroups.reduce((sum, g) => sum + g.items.length - 1, 0),
		[duplicateGroups],
	);

	const handleDeleteDuplicate = (id: string) => {
		if (
			confirm(
				"Are you sure you want to remove this duplicate bookmark reference?",
			)
		) {
			deleteBookmark(id);
		}
	};

	const handleBulkDeDuplicate = () => {
		const toRemoveIds: string[] = [];
		duplicateGroups.forEach((group) => {
			group.items.slice(1).forEach((item) => {
				toRemoveIds.push(item.id);
			});
		});

		if (toRemoveIds.length === 0) return;

		if (
			confirm(
				`This will remove ${toRemoveIds.length} duplicate copies across ${duplicateGroups.length} URL groups.\n\nThe OLDEST (original) bookmark for each URL is kept. All newer copies are deleted.\n\nProceed?`,
			)
		) {
			bulkDeleteBookmarks(
				toRemoveIds,
				`Removed ${toRemoveIds.length} duplicate bookmarks`,
			);
			alert(
				`Done! Removed ${toRemoveIds.length} redundant copies. Originals preserved.`,
			);
		}
	};

	// ==========================================
	// 2. LINK HEALTH CHECKER STATE & LOGIC
	// ==========================================
	const [selectedFolderId, setSelectedFolderId] = useState<string>("all");
	const [scanState, setScanState] = useState<"idle" | "scanning" | "complete">(
		"idle",
	);
	const [scannedCount, setScannedCount] = useState(0);
	const [totalToScan, setTotalToScan] = useState(0);
	const [scanResults, setScanResults] = useState<
		Record<string, { alive: boolean; status: number; message: string }>
	>({});
	const [healthFilterTab, setHealthFilterTab] = useState<
		"dead" | "unhealthy" | "ignored"
	>("dead");
	const [healthSearch, setHealthSearch] = useState("");

	// Secondary sub-view tabs
	const [healthSubView, setHealthSubView] = useState<
		"dashboard" | "history" | "ignored"
	>("dashboard");
	const [newIgnoredDomain, setNewIgnoredDomain] = useState("");
	const [ignoredSearch, setIgnoredSearch] = useState("");

	// Inline editing of broken link title/URL
	const [editingBookmarkId, setEditingBookmarkId] = useState<string | null>(
		null,
	);
	const [editTitle, setEditTitle] = useState("");
	const [editUrl, setEditUrl] = useState("");
	const [editUrlError, setEditUrlError] = useState<string | null>(null);
	const [recheckingIds, setRecheckingIds] = useState<Record<string, boolean>>(
		{},
	);

	const abortControllerRef = useRef<AbortController | null>(null);
	const uiFlusherRef = useRef<UiProgressFlusher | null>(null);
	const isScanningRef = useRef(false);
	const localResultsRef = useRef<Record<string, ScanResult>>({});
	const scannedCountRef = useRef(0);
	const totalToScanRef = useRef(0);
	const selectedFolderIdRef = useRef<string>("all");
	const scanStateRef = useRef<"idle" | "scanning" | "complete">("idle");

	const persistScanSnapshot = useCallback(
		(snapshot: LastScanResultsState) => {
			setLastScanResults(
				createScanSnapshot(
					snapshot.results,
					snapshot.scopeFolderId,
					snapshot.scanState,
					snapshot.scannedCount,
					snapshot.totalToScan,
				),
			);
		},
		[setLastScanResults],
	);

	const persistScanSnapshotRef = useRef(persistScanSnapshot);
	persistScanSnapshotRef.current = persistScanSnapshot;

	const stopUiFlusher = useCallback(() => {
		if (uiFlusherRef.current) {
			uiFlusherRef.current.stop();
			uiFlusherRef.current = null;
		}
	}, []);

	// Clean up timer, abort active workers, and flush partial snapshot on unmount
	useEffect(() => {
		return () => {
			stopUiFlusher();
			if (abortControllerRef.current) {
				const wasScanning = isScanningRef.current;
				isScanningRef.current = false;
				abortControllerRef.current.abort();
				abortControllerRef.current = null;
				if (wasScanning) {
					persistScanSnapshotRef.current(
						createScanSnapshot(
							localResultsRef.current,
							selectedFolderIdRef.current,
							"idle",
							scannedCountRef.current,
							totalToScanRef.current,
						),
					);
				}
			}
		};
	}, [stopUiFlusher]);

	// Hydrate local scanner state once from persistent AppContext state
	const isLoadedRef = useRef(false);
	useEffect(() => {
		if (!isLoadedRef.current && lastScanResults) {
			isLoadedRef.current = true;
			const restoredResults = { ...lastScanResults.results };
			const restoredScanState =
				lastScanResults.scanState === "scanning"
					? "idle"
					: lastScanResults.scanState;

			localResultsRef.current = restoredResults;
			selectedFolderIdRef.current = lastScanResults.scopeFolderId;
			scanStateRef.current = restoredScanState;
			scannedCountRef.current = lastScanResults.scannedCount;
			totalToScanRef.current = lastScanResults.totalToScan;

			setScanResults(restoredResults);
			setSelectedFolderId(lastScanResults.scopeFolderId);
			setScanState(restoredScanState);
			setScannedCount(lastScanResults.scannedCount);
			setTotalToScan(lastScanResults.totalToScan);
		}
	}, [lastScanResults]);

	const { folderChildrenMap, folderCountsMap } = useMemo(() => {
		const childrenMap = buildFolderChildrenMap(folders);
		return {
			folderChildrenMap: childrenMap,
			folderCountsMap: buildFolderBookmarkCounts(
				folders,
				bookmarks,
				childrenMap,
			),
		};
	}, [folders, bookmarks]);

	// Filter bookmarks to scan based on folder selection
	const bookmarksToScan = useMemo(() => {
		if (selectedFolderId === "all") {
			return bookmarks;
		}
		const folderIds = getDescendantFolderIds(
			selectedFolderId,
			folderChildrenMap,
		);
		return bookmarks.filter(
			(b) => b.folderId !== null && folderIds.has(b.folderId),
		);
	}, [bookmarks, selectedFolderId, folderChildrenMap]);

	const checkUrl = useCallback(async (url: string, signal: AbortSignal) => {
		return checkUrlConnectivity(url, signal);
	}, []);

	const handleRecheckLink = async (bm: Bookmark) => {
		isLoadedRef.current = true;
		setRecheckingIds((prev) => ({ ...prev, [bm.id]: true }));
		try {
			let res: ScanResult;
			try {
				res = await checkUrl(bm.url, new AbortController().signal);
			} catch (err) {
				console.warn(
					`[ToolsView] Single-link recheck failed for ${bm.id}:`,
					err,
				);
				res = { alive: false, status: 0, message: "Failed Check" };
			}
			const nextResults = { ...localResultsRef.current, [bm.id]: res };
			localResultsRef.current = nextResults;
			setScanResults(nextResults);
			persistScanSnapshot(
				createScanSnapshot(
					nextResults,
					selectedFolderIdRef.current,
					scanStateRef.current,
					scannedCountRef.current,
					totalToScanRef.current,
				),
			);
		} finally {
			setRecheckingIds((prev) => ({ ...prev, [bm.id]: false }));
		}
	};

	const startLinkScan = async () => {
		const targets = bookmarksToScan;
		if (targets.length === 0) {
			alert("No bookmarks in the selected scope to scan.");
			return;
		}

		isLoadedRef.current = true;
		isScanningRef.current = true;
		localResultsRef.current = {};
		scannedCountRef.current = 0;
		totalToScanRef.current = targets.length;
		selectedFolderIdRef.current = selectedFolderId;
		scanStateRef.current = "scanning";

		setScanState("scanning");
		setScannedCount(0);
		setTotalToScan(targets.length);
		setScanResults({});

		const controller = new AbortController();
		abortControllerRef.current = controller;

		const flusher = createUiProgressFlusher(() => {
			setScanResults({ ...localResultsRef.current });
			setScannedCount(scannedCountRef.current);
		}, SCAN_UI_FLUSH_INTERVAL_MS);
		uiFlusherRef.current = flusher;
		flusher.start();

		try {
			await runLinkScanWorkers({
				targets,
				signal: controller.signal,
				resultsTarget: localResultsRef.current,
				concurrencyLimit: LINK_SCAN_CONCURRENCY,
				checkBookmark: async (bm, signal) => {
					if (isUrlIgnored(bm.url, ignoredSites)) {
						return { alive: true, status: 200, message: "Ignored (Domain)" };
					}
					return checkUrl(bm.url, signal);
				},
				onItemProcessed: () => {
					scannedCountRef.current += 1;
					flusher.markDirty();
				},
			});
		} finally {
			flusher.stop();
			if (uiFlusherRef.current === flusher) {
				uiFlusherRef.current = null;
			}
		}

		if (!controller.signal.aborted) {
			isScanningRef.current = false;
			if (abortControllerRef.current === controller) {
				abortControllerRef.current = null;
			}

			const finalResults = { ...localResultsRef.current };
			const finalScannedCount = scannedCountRef.current;
			scanStateRef.current = "complete";

			setScanResults(finalResults);
			setScannedCount(finalScannedCount);
			setScanState("complete");

			persistScanSnapshot(
				createScanSnapshot(
					finalResults,
					selectedFolderId,
					"complete",
					finalScannedCount,
					targets.length,
				),
			);

			// Save to history using finalResults
			let alive = 0;
			let dead = 0;
			let unhealthy = 0;
			let ignored = 0;

			for (const bm of targets) {
				const isIgnoredSite = isUrlIgnored(bm.url, ignoredSites);
				if (bm.ignoredDead || isIgnoredSite) {
					ignored++;
					continue;
				}
				const res = finalResults[bm.id];
				if (res) {
					if (res.alive) {
						alive++;
					} else {
						const isOffline = res.status === 0 || res.status === 408;
						if (isOffline) {
							dead++;
						} else {
							unhealthy++;
						}
					}
				}
			}

			const folderName =
				selectedFolderId === "all"
					? "All Bookmarks"
					: folders.find((f) => f.id === selectedFolderId)?.name || "Folder";

			const newEntry: HealthScanHistoryEntry = {
				id: crypto.randomUUID(),
				timestamp: Date.now(),
				folderId: selectedFolderId,
				folderName,
				summary: { alive, dead, unhealthy, ignored },
				results: finalResults,
			};

			setHealthScanHistory((prev) => [newEntry, ...prev].slice(0, 50));
		}
	};

	const rescanFailedLinks = async () => {
		const failedTargets = bookmarksToScan.filter((bm) => {
			const res = scanResults[bm.id];
			if (!res) return false;
			const isOffline = res.status === 0 || res.status === 408;
			const isUnhealthy = !res.alive && !isOffline;
			const isIgnored = bm.ignoredDead || isUrlIgnored(bm.url, ignoredSites);
			return (isOffline || isUnhealthy) && !isIgnored;
		});

		if (failedTargets.length === 0) {
			alert("No failed links to rescan.");
			return;
		}

		isLoadedRef.current = true;
		isScanningRef.current = true;
		localResultsRef.current = { ...scanResults };
		scannedCountRef.current = 0;
		totalToScanRef.current = failedTargets.length;
		selectedFolderIdRef.current = selectedFolderId;
		scanStateRef.current = "scanning";

		setScanState("scanning");
		setScannedCount(0);
		setTotalToScan(failedTargets.length);

		const controller = new AbortController();
		abortControllerRef.current = controller;

		const flusher = createUiProgressFlusher(() => {
			setScanResults({ ...localResultsRef.current });
			setScannedCount(scannedCountRef.current);
		}, SCAN_UI_FLUSH_INTERVAL_MS);
		uiFlusherRef.current = flusher;
		flusher.start();

		try {
			await runLinkScanWorkers({
				targets: failedTargets,
				signal: controller.signal,
				resultsTarget: localResultsRef.current,
				concurrencyLimit: LINK_SCAN_CONCURRENCY,
				checkBookmark: (bm, signal) => checkUrl(bm.url, signal),
				onItemProcessed: () => {
					scannedCountRef.current += 1;
					flusher.markDirty();
				},
			});
		} finally {
			flusher.stop();
			if (uiFlusherRef.current === flusher) {
				uiFlusherRef.current = null;
			}
		}

		if (!controller.signal.aborted) {
			isScanningRef.current = false;
			if (abortControllerRef.current === controller) {
				abortControllerRef.current = null;
			}

			const finalResults = { ...localResultsRef.current };
			const finalScannedCount = scannedCountRef.current;
			scanStateRef.current = "complete";

			setScanResults(finalResults);
			setScannedCount(finalScannedCount);
			setScanState("complete");

			persistScanSnapshot(
				createScanSnapshot(
					finalResults,
					selectedFolderId,
					"complete",
					finalScannedCount,
					failedTargets.length,
				),
			);

			// Save to history using finalResults
			let alive = 0;
			let dead = 0;
			let unhealthy = 0;
			let ignored = 0;

			for (const bm of bookmarksToScan) {
				const isIgnoredSite = isUrlIgnored(bm.url, ignoredSites);
				if (bm.ignoredDead || isIgnoredSite) {
					ignored++;
					continue;
				}
				const res = finalResults[bm.id];
				if (res) {
					if (res.alive) {
						alive++;
					} else {
						const isOffline = res.status === 0 || res.status === 408;
						if (isOffline) {
							dead++;
						} else {
							unhealthy++;
						}
					}
				}
			}

			const folderName =
				selectedFolderId === "all"
					? "All Bookmarks"
					: folders.find((f) => f.id === selectedFolderId)?.name || "Folder";

			const newEntry: HealthScanHistoryEntry = {
				id: crypto.randomUUID(),
				timestamp: Date.now(),
				folderId: selectedFolderId,
				folderName: `${folderName} (Failed Only)`,
				summary: { alive, dead, unhealthy, ignored },
				results: finalResults,
			};

			setHealthScanHistory((prev) => [newEntry, ...prev].slice(0, 50));
		}
	};

	const handleLoadHistoryScan = (entry: HealthScanHistoryEntry) => {
		isLoadedRef.current = true;
		const loadedResults = { ...entry.results };
		const count = Object.keys(loadedResults).length;

		localResultsRef.current = loadedResults;
		selectedFolderIdRef.current = entry.folderId;
		scanStateRef.current = "complete";
		scannedCountRef.current = count;
		totalToScanRef.current = count;

		setScanResults(loadedResults);
		setSelectedFolderId(entry.folderId);
		setScanState("complete");
		setScannedCount(count);
		setTotalToScan(count);
		setHealthSubView("dashboard");

		persistScanSnapshot(
			createScanSnapshot(
				loadedResults,
				entry.folderId,
				"complete",
				count,
				count,
			),
		);
	};

	const handleFolderScopeChange = (nextFolderId: string) => {
		isLoadedRef.current = true;
		selectedFolderIdRef.current = nextFolderId;
		setSelectedFolderId(nextFolderId);
		if (scanStateRef.current !== "scanning") {
			persistScanSnapshot(
				createScanSnapshot(
					localResultsRef.current,
					nextFolderId,
					scanStateRef.current,
					scannedCountRef.current,
					totalToScanRef.current,
				),
			);
		}
	};

	const cancelLinkScan = () => {
		stopUiFlusher();
		if (abortControllerRef.current) {
			isScanningRef.current = false;
			abortControllerRef.current.abort();
			abortControllerRef.current = null;

			const partialResults = { ...localResultsRef.current };
			const partialScannedCount = scannedCountRef.current;
			const currentTotal = totalToScanRef.current;
			scanStateRef.current = "idle";

			setScanResults(partialResults);
			setScannedCount(partialScannedCount);
			setScanState("idle");

			persistScanSnapshot(
				createScanSnapshot(
					partialResults,
					selectedFolderIdRef.current,
					"idle",
					partialScannedCount,
					currentTotal,
				),
			);
		}
	};

	// Categorize scanner findings
	const scanSummary = useMemo(() => {
		let alive = 0;
		let dead = 0;
		let unhealthy = 0;
		let ignored = 0;

		for (const bm of bookmarksToScan) {
			const isIgnoredSite = isUrlIgnored(bm.url, ignoredSites);
			if (bm.ignoredDead || isIgnoredSite) {
				ignored++;
				continue;
			}
			const res = scanResults[bm.id];
			if (res) {
				if (res.alive) {
					alive++;
				} else {
					const isOffline = res.status === 0 || res.status === 408;
					if (isOffline) {
						dead++;
					} else {
						unhealthy++;
					}
				}
			}
		}

		return { alive, dead, unhealthy, ignored };
	}, [bookmarksToScan, scanResults, ignoredSites]);

	// Filtered list of dead bookmarks to display based on the selected healthFilterTab
	const filteredHealthList = useMemo(() => {
		return bookmarksToScan
			.filter((bm) => {
				const result = scanResults[bm.id];
				const isIgnoredSite = isUrlIgnored(bm.url, ignoredSites);

				const matchesSearch =
					bm.title.toLowerCase().includes(healthSearch.toLowerCase()) ||
					bm.url.toLowerCase().includes(healthSearch.toLowerCase());
				if (!matchesSearch) return false;

				if (healthFilterTab === "ignored") {
					return !!bm.ignoredDead || isIgnoredSite;
				}

				if (bm.ignoredDead || isIgnoredSite) return false;

				if (!result || result.alive) return false;

				const isOffline = result.status === 0 || result.status === 408;
				if (healthFilterTab === "dead") {
					return isOffline;
				}
				// unhealthy
				return !isOffline;
			})
			.map((bm) => ({
				...bm,
				result: scanResults[bm.id],
			}));
	}, [
		bookmarksToScan,
		scanResults,
		healthFilterTab,
		healthSearch,
		ignoredSites,
	]);

	const handleIgnoreLink = (id: string, currentIgnore: boolean) => {
		updateBookmark(id, { ignoredDead: !currentIgnore });
	};

	const handleStartEdit = (bm: Bookmark) => {
		setEditingBookmarkId(bm.id);
		setEditTitle(bm.title);
		setEditUrl(bm.url);
		setEditUrlError(null);
	};

	const handleSaveEdit = (id: string) => {
		const trimmedTitle = editTitle.trim();
		const trimmedUrl = editUrl.trim();
		if (!trimmedTitle || !trimmedUrl) return;
		const safeUrl = getSafeHttpUrl(trimmedUrl);
		if (!safeUrl) {
			setEditUrlError("URL must use a valid http:// or https:// scheme.");
			return;
		}
		updateBookmark(id, { title: trimmedTitle, url: safeUrl });
		setEditUrlError(null);
		setEditingBookmarkId(null);
	};

	const handleDeleteDeadBookmark = (id: string) => {
		if (confirm("Are you sure you want to delete this broken bookmark?")) {
			deleteBookmark(id);
		}
	};

	const handleBulkDeleteDead = () => {
		if (healthFilterTab === "ignored") return;

		const targetIds = filteredHealthList.map((bm) => bm.id);
		if (targetIds.length === 0) return;

		const label =
			healthFilterTab === "dead" ? "totally dead / offline" : "unhealthy";
		if (
			confirm(
				`Are you sure you want to delete all ${targetIds.length} verified ${label} bookmarks in the current list?\n\nThis action cannot be undone.`,
			)
		) {
			bulkDeleteBookmarks(
				targetIds,
				`Bulk deleted ${targetIds.length} ${label} bookmarks`,
			);
			alert(`Successfully deleted ${targetIds.length} bookmarks!`);
		}
	};

	// Helper to find folder name path
	const getFolderPathName = (folderId: string | null): string => {
		if (!folderId) return "Root";
		const f = folders.find((fol) => fol.id === folderId);
		if (!f) return "Root";
		if (f.parentId) {
			return `${getFolderPathName(f.parentId)} / ${f.name}`;
		}
		return f.name;
	};

	const hasFailedLinks = useMemo(() => {
		return bookmarksToScan.some((bm) => {
			const res = scanResults[bm.id];
			if (!res) return false;
			const isOffline = res.status === 0 || res.status === 408;
			const isUnhealthy = !res.alive && !isOffline;
			const isIgnored = bm.ignoredDead || isUrlIgnored(bm.url, ignoredSites);
			return (isOffline || isUnhealthy) && !isIgnored;
		});
	}, [bookmarksToScan, scanResults, ignoredSites]);

	return (
		<div className="max-w-5xl mx-auto pt-2 h-full flex flex-col space-y-6">
			{/* PAGE HEADER */}
			<div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-gray-200 dark:border-gray-800 pb-6 text-gray-800 dark:text-gray-200">
				<div>
					<h2 className="text-3xl font-bold tracking-tight flex items-center gap-2">
						<Wrench className="text-blue-500" size={32} />
						Workspace Maintenance Tools
					</h2>
					<p className="text-gray-500 dark:text-gray-400 text-sm mt-1">
						Perform sanity audits, remove duplicates, and sweep dead bookmark
						references.
					</p>
				</div>
			</div>

			{/* SUB-TABS NAVIGATION & VIEW SWITCHER */}
			<TabList<"duplicates" | "health">
				ariaLabel="Maintenance tools"
				activeTab={activeSubTab}
				onChange={setActiveSubTab}
				className="flex border-b border-gray-200 dark:border-gray-800 shrink-0"
				tabClassName="px-5 py-3 text-sm font-semibold border-b-2 transition-all flex items-center gap-2 cursor-pointer"
				activeTabClassName="border-blue-500 text-blue-600 dark:text-blue-400"
				inactiveTabClassName="border-transparent text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
				panelClassName="flex-1 flex flex-col overflow-hidden min-h-[400px]"
				tabs={[
					{
						id: "duplicates",
						label: (
							<>
								<CopyX size={16} aria-hidden="true" />
								Duplicate Finder
								{totalDuplicateCount > 0 && (
									<span className="bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-400 px-1.5 py-0.5 rounded-full text-[10px] font-bold">
										{totalDuplicateCount}
									</span>
								)}
							</>
						),
					},
					{
						id: "health",
						label: (
							<>
								<HeartCrack size={16} aria-hidden="true" />
								Link Health Checker
							</>
						),
					},
				]}
			>
				{/* ----------------- DUPLICATES VIEW ----------------- */}
				{activeSubTab === "duplicates" && (
					<div className="flex-1 flex flex-col space-y-6 overflow-hidden">
						{/* HEADER & ACTION BAR */}
						<div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 shrink-0">
							<div>
								<h3 className="text-xl font-bold dark:text-white">
									Redundant Bookmark Scanner
								</h3>
								<p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
									De-duplicates instances of identical URLs stored across
									folders.
								</p>
							</div>
							{duplicateGroups.length > 0 && (
								<button
									type="button"
									onClick={handleBulkDeDuplicate}
									className="bg-red-600 hover:bg-red-700 text-white font-semibold text-xs px-4 py-2 rounded-xl transition-all shadow-sm active:scale-95 flex items-center justify-center gap-2 cursor-pointer"
								>
									<ShieldCheck size={14} />
									Bulk Auto-Deduplicate
								</button>
							)}
						</div>

						{/* WARNING INFO */}
						{duplicateGroups.length > 0 && (
							<div className="bg-amber-50/50 dark:bg-amber-900/10 border border-amber-300 dark:border-amber-900/30 rounded-2xl p-4 flex gap-3 text-amber-800 dark:text-amber-300 shrink-0">
								<AlertTriangle
									className="flex-shrink-0 mt-0.5 text-amber-600"
									size={18}
								/>
								<div className="text-xs space-y-1">
									<span className="font-bold block">
										{totalDuplicateCount} redundant copies found across{" "}
										{duplicateGroups.length} groups.
									</span>
									<span>
										Bulk De-duplication keeps the{" "}
										<strong>oldest (original)</strong> bookmark for each URL
										group and deletes all newer redundant references.
									</span>
								</div>
							</div>
						)}

						{/* LIST OF DUPLICATES */}
						<div className="flex-1 overflow-y-auto space-y-6 pb-12 pr-1">
							{duplicateGroups.length === 0 ? (
								<div className="flex flex-col items-center justify-center py-20 bg-gray-50/30 dark:bg-gray-900/10 rounded-2xl border border-dashed border-gray-200 dark:border-gray-800">
									<ShieldCheck className="text-emerald-500 mb-3" size={48} />
									<h4 className="font-bold text-gray-800 dark:text-gray-100 text-base">
										Perfect Database Integrity!
									</h4>
									<p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
										No duplicate URL references detected in your collection.
									</p>
								</div>
							) : (
								duplicateGroups.map((group) => (
									<div
										key={group.url}
										className="bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-700 overflow-hidden shadow-sm"
									>
										<div className="bg-gray-50 dark:bg-gray-900 px-5 py-3 border-b border-gray-200 dark:border-gray-800">
											<span className="font-semibold text-[10px] text-text-muted dark:text-gray-500 uppercase tracking-wider block">
												Duplicate URL Group
											</span>
											<span className="font-mono text-xs text-blue-700 dark:text-blue-400 break-all mt-1 block font-semibold">
												{group.url}
											</span>
										</div>

										<div className="divide-y divide-gray-100 dark:divide-gray-800">
											{group.items.map((item, idx) => {
												const isOriginal = idx === 0;
												return (
													<div
														key={item.id}
														className="p-4 flex flex-col sm:flex-row sm:items-center justify-between hover:bg-gray-50/40 dark:hover:bg-gray-800/10 transition-all gap-4"
													>
														<div className="flex-1 min-w-0">
															<div className="flex items-center gap-2 flex-wrap mb-1">
																{isOriginal ? (
																	<span className="bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 text-[9px] px-2.5 py-0.5 rounded-full uppercase font-bold tracking-wider flex items-center gap-1 border border-emerald-100 dark:border-emerald-900/30">
																		<Check size={10} /> Retain Original
																	</span>
																) : (
																	<span className="bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-400 text-[9px] px-2.5 py-0.5 rounded-full uppercase font-bold tracking-wider border border-red-100 dark:border-red-900/30">
																		Redundant Link
																	</span>
																)}
																<h4 className="font-bold text-gray-900 dark:text-white truncate text-xs">
																	{item.title}
																</h4>
															</div>

															{item.summary && (
																<p className="text-xs text-gray-500 dark:text-gray-400 line-clamp-1 italic">
																	"{item.summary}"
																</p>
															)}
															<p className="text-[10px] text-gray-400 mt-1 font-mono">
																Imported path:{" "}
																{getFolderPathName(item.folderId)} • Added:{" "}
																{new Date(item.dateAdded).toLocaleString()}
															</p>
														</div>

														<button
															type="button"
															onClick={() => handleDeleteDuplicate(item.id)}
															className="self-end sm:self-center flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 border border-red-200 dark:border-red-900/50 rounded-xl transition-all cursor-pointer"
														>
															<Trash size={12} />
															Delete Reference
														</button>
													</div>
												);
											})}
										</div>
									</div>
								))
							)}
						</div>
					</div>
				)}

				{/* ----------------- HEALTH CHECKER VIEW ----------------- */}
				{activeSubTab === "health" && (
					<div className="flex-1 flex flex-col space-y-6 overflow-hidden">
						{/* HEALTH SECONDARY TABS */}
						<TabList<"dashboard" | "history" | "ignored">
							ariaLabel="Link health views"
							activeTab={healthSubView}
							onChange={setHealthSubView}
							className="flex border-b border-gray-200 dark:border-gray-800 shrink-0 gap-4 mb-2"
							tabClassName="px-4 py-2 text-xs font-bold border-b-2 transition-all flex items-center gap-1.5 cursor-pointer"
							activeTabClassName="border-blue-500 text-blue-600 dark:text-blue-400 font-bold"
							inactiveTabClassName="border-transparent text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
							panelClassName="flex-1 flex flex-col overflow-hidden"
							tabs={[
								{
									id: "dashboard",
									label: (
										<>
											<HeartCrack size={14} aria-hidden="true" />
											Scan Dashboard
										</>
									),
								},
								{
									id: "history",
									label: (
										<>
											<History size={14} aria-hidden="true" />
											Scan History
											{healthScanHistory.length > 0 && (
												<span className="bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300 px-1.5 py-0.5 rounded-full text-[9px] font-bold">
													{healthScanHistory.length}
												</span>
											)}
										</>
									),
								},
								{
									id: "ignored",
									label: (
										<>
											<Ban size={14} aria-hidden="true" />
											Ignored Domains
											{ignoredSites.length > 0 && (
												<span className="bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300 px-1.5 py-0.5 rounded-full text-[9px] font-bold">
													{ignoredSites.length}
												</span>
											)}
										</>
									),
								},
							]}
						>
							{/* SUB-VIEW CONDITIONAL RENDER */}
							{healthSubView === "dashboard" && (
								<div className="flex-1 flex flex-col space-y-6 overflow-hidden">
									{/* HEALTH CHECK PANEL CONTROL BAR */}
									<div className="flex flex-col md:flex-row md:items-end justify-between gap-4 shrink-0 bg-white dark:bg-gray-900 p-5 rounded-2xl border border-gray-200 dark:border-gray-800 shadow-sm">
										<div className="flex-1 grid grid-cols-1 sm:grid-cols-2 gap-4">
											{/* Scope Selection */}
											<div>
												<label
													htmlFor="folder-scope"
													className="block text-xs font-bold text-gray-600 dark:text-gray-400 uppercase tracking-wider mb-2"
												>
													Scan Scope Folder
												</label>
												<select
													id="folder-scope"
													value={selectedFolderId}
													onChange={(e) =>
														handleFolderScopeChange(e.target.value)
													}
													disabled={scanState === "scanning"}
													className="w-full bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl px-3 py-2 dark:text-white text-xs outline-none focus:ring-1 focus:ring-blue-500"
												>
													<option value="all">
														📁 All Bookmarks ({bookmarks.length})
													</option>
													{folders.map((f) => (
														<option key={f.id} value={f.id}>
															📁 {f.name} (
															{folderCountsMap.get(f.id)?.total ?? 0})
														</option>
													))}
												</select>
											</div>
											{/* Info labels */}
											<div className="flex items-center gap-4 pt-4 sm:pt-0">
												{scanState !== "idle" && (
													<div className="w-full space-y-1">
														<div className="flex justify-between text-xs font-semibold text-gray-500 dark:text-gray-400">
															<span>Progress</span>
															<span>
																{scannedCount} / {totalToScan} checked (
																{Math.round(
																	(scannedCount / (totalToScan || 1)) * 100,
																)}
																%)
															</span>
														</div>
														<ProgressBar
															value={scannedCount}
															max={totalToScan}
															ariaLabel="Link health audit progress"
															valueText={`${scannedCount} of ${totalToScan} links checked`}
															trackClassName="w-full bg-gray-100 dark:bg-gray-800 h-2.5 rounded-full overflow-hidden"
															fillClassName="bg-blue-600 h-full rounded-full transition-all duration-300"
														/>
													</div>
												)}
											</div>
										</div>

										{/* Audit & Rescan Buttons */}
										<div className="flex gap-2">
											{scanState === "scanning" ? (
												<button
													type="button"
													onClick={cancelLinkScan}
													className="bg-danger hover:bg-danger-hover text-danger-fg font-semibold text-xs px-5 py-2.5 rounded-xl transition-all shadow flex items-center gap-1.5 cursor-pointer"
												>
													<Loader2 size={13} className="animate-spin" />
													Stop Audit
												</button>
											) : (
												<div className="flex items-center gap-2">
													{hasFailedLinks && (
														<button
															type="button"
															onClick={rescanFailedLinks}
															className="bg-amber-600 hover:bg-amber-700 text-white font-semibold text-xs px-4 py-2.5 rounded-xl transition-all shadow flex items-center gap-1.5 cursor-pointer"
															title="Rescan only the dead and unhealthy links"
														>
															<RefreshCw size={13} />
															Rescan Failed
														</button>
													)}
													<button
														type="button"
														onClick={startLinkScan}
														className="bg-blue-600 hover:bg-blue-700 text-white font-semibold text-xs px-5 py-2.5 rounded-xl transition-all shadow flex items-center gap-1.5 cursor-pointer"
													>
														<Play size={13} />
														Start Health Audit
													</button>
												</div>
											)}
										</div>
									</div>

									{/* SUMMARY STATS BAR */}
									<LiveRegion
										politeness="polite"
										role="status"
										srOnly={scanState === "idle"}
										className={
											scanState !== "idle"
												? "grid grid-cols-2 md:grid-cols-4 gap-4 shrink-0"
												: undefined
										}
									>
										{scanState !== "idle" && (
											<>
												<div className="bg-emerald-50/50 dark:bg-emerald-950/20 border border-emerald-100 dark:border-emerald-900/30 p-4 rounded-xl text-center shadow-sm">
													<span className="text-[10px] uppercase font-bold tracking-wider text-emerald-600 dark:text-emerald-400 block">
														Alive Links
													</span>
													<span className="text-2xl font-black text-emerald-700 dark:text-emerald-300">
														{scanSummary.alive}
													</span>
												</div>
												<div className="bg-red-50/50 dark:bg-red-950/20 border border-red-100 dark:border-red-900/30 p-4 rounded-xl text-center shadow-sm">
													<span className="text-[10px] uppercase font-bold tracking-wider text-red-700 dark:text-red-400 block">
														Offline / Dead
													</span>
													<span className="text-2xl font-black text-red-700 dark:text-red-300">
														{scanSummary.dead}
													</span>
												</div>
												<div className="bg-amber-50/50 dark:bg-amber-950/20 border border-amber-100 dark:border-amber-900/30 p-4 rounded-xl text-center shadow-sm">
													<span className="text-[10px] uppercase font-bold tracking-wider text-amber-600 dark:text-amber-300 block">
														Unhealthy (HTTP Error)
													</span>
													<span className="text-2xl font-black text-amber-700 dark:text-amber-300">
														{scanSummary.unhealthy}
													</span>
												</div>
												<div className="bg-gray-50 dark:bg-gray-900/60 border border-gray-200 dark:border-gray-800 p-4 rounded-xl text-center shadow-sm">
													<span className="text-[10px] uppercase font-bold tracking-wider text-text-muted dark:text-gray-400 block">
														Ignored Links
													</span>
													<span className="text-2xl font-black text-gray-700 dark:text-gray-300">
														{scanSummary.ignored}
													</span>
												</div>
											</>
										)}
									</LiveRegion>

									{/* CORS DISCLAIMER FOR WEB ENVIRONMENT */}
									{!isExtension && (
										<div className="bg-blue-50/50 dark:bg-blue-900/10 border border-blue-200/50 dark:border-blue-800/40 rounded-xl p-3.5 flex gap-2.5 text-blue-800 dark:text-blue-300 text-[11px] leading-relaxed shrink-0">
											<Globe
												size={18}
												className="text-blue-500 shrink-0 mt-0.5 animate-pulse"
											/>
											<div>
												<span className="font-bold block mb-0.5">
													Sandbox Mode: CORS Policy Active
												</span>
												Some servers restrict direct requests from browser
												domains. When checked from this local development
												environment, we utilize a fail-safe connection check (
												<code>mode: 'no-cors'</code>) to verify if the server
												responds. Running as a Chrome Extension bypasses these
												restrictions entirely.
											</div>
										</div>
									)}

									{/* MAIN SCAN RESULTS OR BLANK SLATE */}
									<div className="flex-1 flex flex-col overflow-hidden min-h-[300px]">
										{scanState === "idle" ? (
											<div className="flex-1 flex flex-col items-center justify-center py-20 bg-gray-50/30 dark:bg-gray-900/10 rounded-2xl border border-dashed border-gray-200 dark:border-gray-800">
												<HeartCrack className="text-blue-500 mb-3" size={48} />
												<h3 className="font-bold text-gray-800 dark:text-gray-100 text-base">
													Audit Bookmark Link Statuses
												</h3>
												<p className="text-xs text-gray-500 dark:text-gray-400 mt-1 max-w-sm text-center leading-relaxed">
													Select a folder scope above and launch a health audit.
													We'll check HTTP status codes and unreachable links.
												</p>
											</div>
										) : (
											<div className="flex-1 flex flex-col overflow-hidden space-y-4">
												{/* SCAN RESULTS SUB-TABS */}
												<TabList<"dead" | "unhealthy" | "ignored">
													ariaLabel="Scan result filters"
													activeTab={healthFilterTab}
													onChange={setHealthFilterTab}
													className="flex flex-wrap gap-2 border-b border-gray-200 dark:border-gray-800 pb-2 shrink-0"
													tabClassName="px-4 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-all border"
													inactiveTabClassName="bg-white dark:bg-gray-900 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 border-gray-200 dark:border-gray-800"
													panelClassName="flex-1 flex flex-col overflow-hidden space-y-4"
													tabs={[
														{
															id: "dead",
															label: `Offline / Dead (${scanSummary.dead})`,
															activeClassName:
																"bg-red-50 text-red-700 dark:bg-red-950/30 dark:text-red-400 border-red-200 dark:border-red-900/40 shadow-sm font-bold",
														},
														{
															id: "unhealthy",
															label: `Unhealthy HTTP (${scanSummary.unhealthy})`,
															activeClassName:
																"bg-amber-50 text-amber-800 dark:bg-amber-950/30 dark:text-amber-400 border-amber-300 dark:border-amber-900/40 shadow-sm font-bold",
														},
														{
															id: "ignored",
															label: `Ignored / Safe (${scanSummary.ignored})`,
															activeClassName:
																"bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-200 border-gray-300 dark:border-gray-700 shadow-sm font-bold",
														},
													]}
												>
													{/* SEARCH & BULK ACTIONS FOR SCAN */}
													<div className="flex flex-col sm:flex-row gap-3 items-center justify-between shrink-0">
														<FormField
															label="Search scan findings"
															srOnly
															className="relative flex-1 w-full"
														>
															{(healthSearchId) => (
																<>
																	<Search
																		aria-hidden="true"
																		className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400"
																		size={14}
																	/>
																	<input
																		id={healthSearchId}
																		type="text"
																		placeholder="Search scan findings..."
																		value={healthSearch}
																		onChange={(e) =>
																			setHealthSearch(e.target.value)
																		}
																		className="w-full pl-8 pr-3 py-1.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl dark:text-white text-xs outline-none focus:ring-1 focus:ring-blue-500"
																	/>
																</>
															)}
														</FormField>

														<div className="flex items-center gap-2 shrink-0">
															{healthFilterTab !== "ignored" &&
																filteredHealthList.length > 0 && (
																	<button
																		type="button"
																		onClick={handleBulkDeleteDead}
																		className="text-xs bg-red-600 hover:bg-red-700 text-white px-3 py-1.8 rounded-xl font-semibold transition-all shadow flex items-center gap-1.5 cursor-pointer"
																	>
																		<Trash size={13} />
																		Bulk Delete{" "}
																		{healthFilterTab === "dead"
																			? "Dead"
																			: "Unhealthy"}{" "}
																		({filteredHealthList.length})
																	</button>
																)}
														</div>
													</div>

													{/* RESULTS SCROLL AREA */}
													<div className="flex-1 overflow-y-auto space-y-4 pr-1 pb-12">
														{filteredHealthList.length === 0 ? (
															<div className="flex flex-col items-center justify-center py-16 bg-gray-50/20 dark:bg-gray-900/5 rounded-2xl border border-dashed border-gray-200 dark:border-gray-800">
																<ShieldCheck
																	className="text-emerald-500 mb-2"
																	size={40}
																/>
																<h3 className="font-bold text-gray-800 dark:text-gray-100 text-sm">
																	{healthFilterTab === "dead"
																		? "No Offline / Dead Links"
																		: healthFilterTab === "unhealthy"
																			? "No Unhealthy Links Detected"
																			: "No Ignored Links"}
																</h3>
																<p className="text-xs text-text-muted mt-0.5">
																	{healthFilterTab === "dead"
																		? "All checked sites responded successfully."
																		: healthFilterTab === "unhealthy"
																			? "No status code errors (4xx or 5xx) found."
																			: "You haven't marked any broken links as ignored."}
																</p>
															</div>
														) : (
															filteredHealthList.map((bm) => {
																const isEditing = editingBookmarkId === bm.id;
																const isRechecking = !!recheckingIds[bm.id];
																const isOffline =
																	bm.result?.status === 0 ||
																	bm.result?.status === 408;
																const isIgnored =
																	bm.ignoredDead ||
																	isUrlIgnored(bm.url, ignoredSites);

																let cardStyles =
																	"border-red-100 dark:border-red-900/40";
																let badgeStyles =
																	"bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-400 border-red-200 dark:border-red-900/30";

																if (isIgnored) {
																	cardStyles =
																		"border-gray-200 dark:border-gray-800 opacity-75";
																	badgeStyles =
																		"bg-gray-50 text-gray-700 dark:bg-gray-800 dark:text-gray-400 border-gray-200 dark:border-gray-700";
																} else if (!isOffline) {
																	cardStyles =
																		"border-amber-100 dark:border-amber-900/40";
																	badgeStyles =
																		"bg-amber-50 text-amber-800 dark:bg-amber-950/50 dark:text-amber-400 border-amber-200 dark:border-amber-900/30";
																}

																const safeUrl = getSafeHttpUrl(bm.url);

																return (
																	<div
																		key={bm.id}
																		className={`bg-white dark:bg-gray-900 border rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-4 shadow-sm ${cardStyles}`}
																	>
																		{isEditing ? (
																			<div className="flex-1 space-y-2.5">
																				<FormField
																					label={`Edit title for ${bm.title}`}
																					srOnly
																				>
																					{(editTitleId) => (
																						<input
																							id={editTitleId}
																							type="text"
																							value={editTitle}
																							onChange={(e) =>
																								setEditTitle(e.target.value)
																							}
																							placeholder="Bookmark title..."
																							className="w-full bg-gray-50 dark:bg-gray-800 border border-gray-300 dark:border-gray-700 rounded px-2.5 py-1.5 text-xs dark:text-white"
																						/>
																					)}
																				</FormField>
																				<FormField
																					label={`Edit URL for ${bm.title}`}
																					srOnly
																				>
																					{(editUrlId) => (
																						<input
																							id={editUrlId}
																							type="text"
																							value={editUrl}
																							onChange={(e) => {
																								setEditUrl(e.target.value);
																								if (editUrlError)
																									setEditUrlError(null);
																							}}
																							placeholder="Bookmark URL..."
																							className="w-full bg-gray-50 dark:bg-gray-800 border border-gray-300 dark:border-gray-700 rounded px-2.5 py-1.5 text-xs dark:text-white font-mono"
																						/>
																					)}
																				</FormField>
																				{editUrlError && (
																					<p
																						role="alert"
																						className="text-[11px] font-medium text-red-600 dark:text-red-400"
																					>
																						{editUrlError}
																					</p>
																				)}
																				<div className="flex justify-end gap-2 text-xs">
																					<button
																						type="button"
																						onClick={() => {
																							setEditUrlError(null);
																							setEditingBookmarkId(null);
																						}}
																						className="text-gray-400 font-semibold px-2 py-1"
																					>
																						Cancel
																					</button>
																					<button
																						type="button"
																						onClick={() =>
																							handleSaveEdit(bm.id)
																						}
																						className="bg-emerald-600 text-white font-bold px-3 py-1 rounded-lg hover:bg-emerald-700"
																					>
																						Save
																					</button>
																				</div>
																			</div>
																		) : (
																			<div className="flex-1 min-w-0">
																				<div className="flex items-center gap-2 flex-wrap mb-1">
																					<span
																						className={`text-[10px] px-2 py-0.5 rounded font-bold uppercase border ${badgeStyles}`}
																					>
																						{bm.result?.message ??
																							"Broken Link"}
																					</span>
																					<h3 className="font-bold text-gray-950 dark:text-white truncate text-xs">
																						{bm.title}
																					</h3>
																				</div>
																				{safeUrl ? (
																					<a
																						href={safeUrl}
																						target="_blank"
																						rel="noopener noreferrer"
																						className="font-mono text-[10.5px] text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 hover:underline break-all block"
																					>
																						{bm.url}
																					</a>
																				) : (
																					<span className="font-mono text-[10.5px] text-gray-500 dark:text-gray-400 break-all block">
																						{bm.url}
																					</span>
																				)}
																				<p className="text-[10px] text-gray-400 mt-1">
																					Folder:{" "}
																					{getFolderPathName(bm.folderId)}
																				</p>
																			</div>
																		)}

																		{!isEditing && (
																			<div className="flex items-center gap-1.5 shrink-0 self-end md:self-center">
																				{/* Open Link Manually */}
																				{safeUrl ? (
																					<a
																						href={safeUrl}
																						target="_blank"
																						rel="noopener noreferrer"
																						aria-label={`Open ${bm.title} in new tab`}
																						className="p-1.8 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg hover:bg-gray-50 hover:text-blue-500 text-gray-500 dark:text-gray-400 cursor-pointer flex items-center justify-center"
																						title="Open Link Manually"
																					>
																						<ExternalLink
																							size={12}
																							aria-hidden="true"
																						/>
																					</a>
																				) : (
																					<IconButton
																						ariaLabel={`Cannot open unsupported link for ${bm.title}`}
																						disabled
																						className="p-1.8 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg text-gray-400 dark:text-gray-600 opacity-50 cursor-not-allowed flex items-center justify-center"
																						title="Only http:// and https:// links can be opened"
																					>
																						<ExternalLink size={12} />
																					</IconButton>
																				)}

																				{/* Recheck link manually */}
																				<IconButton
																					ariaLabel={`Recheck link status for ${bm.title}`}
																					onClick={() => handleRecheckLink(bm)}
																					disabled={isRechecking}
																					className="p-1.8 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg hover:bg-gray-50 hover:text-blue-500 text-gray-500 dark:text-gray-400 cursor-pointer flex items-center justify-center disabled:opacity-50"
																					title="Recheck Link Status"
																				>
																					<RefreshCw
																						size={12}
																						className={
																							isRechecking
																								? "animate-spin text-blue-500"
																								: ""
																						}
																					/>
																				</IconButton>

																				{/* Ignore button */}
																				<button
																					type="button"
																					onClick={() =>
																						handleIgnoreLink(
																							bm.id,
																							!!bm.ignoredDead,
																						)
																					}
																					className={`px-2.5 py-1.5 border rounded-lg text-xs font-semibold flex items-center gap-1 cursor-pointer transition-all ${
																						bm.ignoredDead
																							? "bg-gray-100 border-gray-300 text-gray-700 hover:bg-gray-200"
																							: "bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700 hover:bg-gray-50 text-gray-700 dark:text-gray-300"
																					}`}
																				>
																					<Check size={11} />
																					{bm.ignoredDead
																						? "Unignore"
																						: "Ignore"}
																				</button>

																				{/* Ignore Domain button */}
																				{!isIgnored && (
																					<button
																						type="button"
																						onClick={() => {
																							const domain = getUrlDomain(
																								bm.url,
																							);
																							if (domain) {
																								addIgnoredSite(domain);
																							}
																						}}
																						className="px-2.5 py-1.5 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 hover:bg-gray-50 text-gray-700 dark:text-gray-300 rounded-lg text-xs font-semibold flex items-center gap-1 cursor-pointer transition-all"
																						title="Ignore all bookmarks from this domain"
																					>
																						<Ban size={11} />
																						Ignore Domain
																					</button>
																				)}

																				{/* Edit button */}
																				<IconButton
																					ariaLabel={`Edit link ${bm.title}`}
																					onClick={() => handleStartEdit(bm)}
																					className="p-1.8 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg hover:bg-gray-50 hover:text-blue-500 text-gray-500 dark:text-gray-400 cursor-pointer"
																					title="Edit Link"
																				>
																					<Edit3 size={12} />
																				</IconButton>

																				{/* Delete button */}
																				<IconButton
																					ariaLabel={`Delete bookmark ${bm.title}`}
																					onClick={() =>
																						handleDeleteDeadBookmark(bm.id)
																					}
																					className="p-1.8 bg-red-50 hover:bg-red-100 dark:bg-red-950/20 text-red-700 dark:text-red-400 rounded-lg border border-red-200 dark:border-red-900/30 cursor-pointer"
																					title="Delete Bookmark"
																				>
																					<Trash size={12} />
																				</IconButton>
																			</div>
																		)}
																	</div>
																);
															})
														)}
													</div>
												</TabList>
											</div>
										)}
									</div>
								</div>
							)}

							{healthSubView === "history" && (
								<div className="flex-1 flex flex-col space-y-4 overflow-hidden">
									<div className="flex justify-between items-center shrink-0">
										<div>
											<h3 className="font-bold text-gray-900 dark:text-white text-base">
												Scan History Logs
											</h3>
											<p className="text-xs text-gray-500 mt-0.5">
												View and restore previous link health check results.
											</p>
										</div>
										{healthScanHistory.length > 0 && (
											<button
												type="button"
												onClick={() => {
													if (
														confirm(
															"Are you sure you want to clear all health scan history?",
														)
													) {
														clearHealthScanHistory();
													}
												}}
												className="text-xs bg-red-50 hover:bg-red-100 dark:bg-red-950/20 text-red-700 dark:text-red-400 rounded-xl px-3.5 py-2 border border-red-200 dark:border-red-900/30 font-semibold cursor-pointer"
											>
												Clear History
											</button>
										)}
									</div>

									<div className="flex-1 overflow-y-auto space-y-4 pr-1 pb-12">
										{healthScanHistory.length === 0 ? (
											<div className="flex flex-col items-center justify-center py-20 bg-gray-50/30 dark:bg-gray-900/10 rounded-2xl border border-dashed border-gray-200 dark:border-gray-800">
												<History className="text-gray-400 mb-3" size={48} />
												<h4 className="font-bold text-gray-800 dark:text-gray-100 text-base">
													No Scan History
												</h4>
												<p className="text-xs text-text-muted dark:text-gray-400 mt-1 max-w-sm text-center leading-relaxed">
													Your scan logs will appear here automatically once
													audits finish.
												</p>
											</div>
										) : (
											healthScanHistory.map((entry) => (
												<div
													key={entry.id}
													className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl p-5 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4 hover:border-gray-300 dark:hover:border-gray-700 transition-all"
												>
													<div className="space-y-1.5 flex-1 min-w-0">
														<div className="flex items-center gap-3 flex-wrap">
															<span className="font-bold text-sm text-gray-900 dark:text-white truncate">
																Scope: {entry.folderName}
															</span>
															<span className="text-[10px] text-gray-400 dark:text-gray-500 font-semibold flex items-center gap-1 shrink-0">
																<Calendar size={12} />
																{new Date(entry.timestamp).toLocaleString()}
															</span>
														</div>
														<div className="flex items-center gap-2 flex-wrap">
															<span className="text-[10.5px] text-emerald-600 dark:text-emerald-400 font-semibold bg-emerald-50 dark:bg-emerald-950/20 px-2 py-0.5 rounded border border-emerald-100 dark:border-emerald-900/20">
																{entry.summary.alive} Alive
															</span>
															<span className="text-[10.5px] text-red-700 dark:text-red-400 font-semibold bg-red-50 dark:bg-red-950/20 px-2 py-0.5 rounded border border-red-200 dark:border-red-900/20">
																{entry.summary.dead} Dead
															</span>
															<span className="text-[10.5px] text-amber-700 dark:text-amber-400 font-semibold bg-amber-50 dark:bg-amber-950/20 px-2 py-0.5 rounded border border-amber-200 dark:border-amber-900/20">
																{entry.summary.unhealthy} Unhealthy
															</span>
															<span className="text-[10.5px] text-gray-600 dark:text-gray-400 font-semibold bg-gray-50 dark:bg-gray-800 px-2 py-0.5 rounded border border-gray-200 dark:border-gray-700">
																{entry.summary.ignored} Ignored
															</span>
														</div>
													</div>

													<div className="flex items-center gap-2 shrink-0 self-end md:self-center">
														<button
															type="button"
															onClick={() => handleLoadHistoryScan(entry)}
															className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer shadow-sm transition-all"
														>
															<Eye size={13} />
															Load Results
														</button>
														<IconButton
															ariaLabel={`Delete scan log for ${entry.folderName}`}
															onClick={() => {
																if (
																	confirm("Delete this scan log from history?")
																) {
																	setHealthScanHistory((prev) =>
																		prev.filter((h) => h.id !== entry.id),
																	);
																}
															}}
															className="p-2 bg-red-50 hover:bg-red-100 dark:bg-red-950/20 text-red-700 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-900/30 cursor-pointer"
															title="Delete Scan Log"
														>
															<Trash size={13} />
														</IconButton>
													</div>
												</div>
											))
										)}
									</div>
								</div>
							)}

							{healthSubView === "ignored" && (
								<div className="flex-1 flex flex-col space-y-6 overflow-hidden">
									{/* Add domain form */}
									<div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl p-5 shadow-sm space-y-4 shrink-0">
										<div>
											<h3 className="font-bold text-gray-900 dark:text-white text-sm">
												Add Domain to Skip Scans
											</h3>
											<p className="text-xs text-gray-500 mt-1 leading-relaxed">
												Enter a domain host name (e.g. <code>localhost</code>,{" "}
												<code>internal-wiki.local</code>, or{" "}
												<code>github.com</code>). Any bookmark URLs matching
												these hosts or their subdomains will be skipped during
												audits, saving time and avoiding false negatives.
											</p>
										</div>
										<form
											onSubmit={(e) => {
												e.preventDefault();
												const domain = newIgnoredDomain.trim().toLowerCase();
												if (!domain) return;
												if (
													domain.includes("/") ||
													domain.includes(":") ||
													domain.includes("?")
												) {
													alert(
														"Please enter a valid host/domain name (e.g., 'example.com'), not a full URL.",
													);
													return;
												}
												addIgnoredSite(domain);
												setNewIgnoredDomain("");
											}}
											className="flex gap-2"
										>
											<FormField
												label="Domain to skip during link health scans"
												srOnly
												className="flex-1"
											>
												{(newIgnoredDomainId) => (
													<input
														id={newIgnoredDomainId}
														type="text"
														placeholder="e.g. dev.local"
														value={newIgnoredDomain}
														onChange={(e) =>
															setNewIgnoredDomain(e.target.value)
														}
														className="w-full bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl px-3 py-2 text-xs outline-none focus:ring-1 focus:ring-blue-500 dark:text-white font-mono"
													/>
												)}
											</FormField>
											<button
												type="submit"
												className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-1 cursor-pointer transition-all shadow"
											>
												<Plus size={14} /> Add Domain
											</button>
										</form>
									</div>

									{/* Ignored domains list */}
									<div className="flex-1 flex flex-col space-y-3 overflow-hidden">
										<div className="flex items-center justify-between shrink-0">
											<span className="text-xs font-bold text-text-muted dark:text-gray-400 uppercase tracking-wider">
												Ignored Domains List ({ignoredSites.length})
											</span>
											{ignoredSites.length > 0 && (
												<FormField
													label="Filter ignored domains"
													srOnly
													className="relative w-48"
												>
													{(ignoredSearchId) => (
														<>
															<Search
																aria-hidden="true"
																className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted dark:text-gray-500"
																size={12}
															/>
															<input
																id={ignoredSearchId}
																type="text"
																placeholder="Filter domains..."
																value={ignoredSearch}
																onChange={(e) =>
																	setIgnoredSearch(e.target.value)
																}
																className="w-full pl-7 pr-3 py-1 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl dark:text-white text-xs outline-none focus:ring-1 focus:ring-blue-500"
															/>
														</>
													)}
												</FormField>
											)}
										</div>

										<div className="flex-1 overflow-y-auto pb-12 pr-1">
											{ignoredSites.length === 0 ? (
												<div className="flex flex-col items-center justify-center py-16 bg-gray-50/20 dark:bg-gray-900/5 rounded-2xl border border-dashed border-gray-200 dark:border-gray-800">
													<Ban
														className="text-text-muted dark:text-gray-500 mb-2"
														size={32}
													/>
													<h4 className="font-bold text-gray-800 dark:text-gray-100 text-sm">
														No Domains Ignored
													</h4>
													<p className="text-xs text-gray-500 mt-0.5">
														Bookmark links on all domains are currently checked
														during audits.
													</p>
												</div>
											) : (
												<div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
													{ignoredSites
														.filter((site) =>
															site
																.toLowerCase()
																.includes(ignoredSearch.toLowerCase()),
														)
														.map((site) => (
															<div
																key={site}
																className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl px-4 py-2.5 flex items-center justify-between shadow-sm hover:border-gray-300 dark:hover:border-gray-700 transition-colors"
															>
																<span className="font-mono text-xs text-gray-700 dark:text-gray-300 truncate pr-2">
																	{site}
																</span>
																<IconButton
																	ariaLabel={`Remove ignored domain ${site}`}
																	onClick={() => removeIgnoredSite(site)}
																	className="text-red-500 hover:text-red-700 dark:hover:text-red-400 p-1 hover:bg-red-50 dark:hover:bg-red-950/30 rounded transition-colors cursor-pointer"
																	title="Remove Domain"
																>
																	<Trash size={12} />
																</IconButton>
															</div>
														))}
												</div>
											)}
										</div>
									</div>
								</div>
							)}
						</TabList>
					</div>
				)}
			</TabList>
		</div>
	);
}
