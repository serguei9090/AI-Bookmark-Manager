import {
	AlertCircle,
	CheckCircle2,
	Copy,
	Cpu,
	Download,
	FileJson,
	FolderOpen,
	RefreshCw,
	Server,
	Settings as SettingsIcon,
	Sliders,
	Sparkles,
	Unlink,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { fetchModels, testConnection } from "../services/aiService";
import {
	generateBookmarkEmbedding,
	getLocalModelExtractor,
	type ModelLoadProgress,
} from "../services/embeddingService";
import { useAppContext } from "../store";
import type { AIProvider, Settings } from "../types";
import {
	clearDebugLog,
	type DebugLogEntry,
	formatDebugLog,
	readDebugLog,
} from "../utils/debugLog";

export function SettingsView() {
	const {
		settings,
		setSettings,
		folders,
		bookmarks,
		triggerAutoOrganize,
		updateBookmark,
		addToast,
		mcpExportFileName,
		mcpExportSupported,
		pickMcpExportFile,
		clearMcpExportFile,
		exportNowToMcpFile,
	} = useAppContext();
	const [localSaving, setLocalSaving] = useState(false);
	const [isFetching, setIsFetching] = useState(false);
	const [fetchedModels, setFetchedModels] = useState<string[]>([]);
	const [fetchError, setFetchError] = useState<string | null>(null);
	const [modelMeta, setModelMeta] = useState<
		Record<string, { outputTokenLimit?: number }>
	>({});
	const [isTesting, setIsTesting] = useState(false);
	const [testStatus, setTestStatus] = useState<{
		type: "success" | "error";
		message: string;
	} | null>(null);
	const [isCustom, setIsCustom] = useState(false);
	const [debugEntries, setDebugEntries] = useState<DebugLogEntry[] | null>(
		null,
	);
	const [debugCopied, setDebugCopied] = useState(false);
	const [showDownloadModal, setShowDownloadModal] = useState(false);
	const [isDownloadingModel, setIsDownloadingModel] = useState(false);
	const [downloadProgress, setDownloadProgress] = useState(0);
	const [mcpCopied, setMcpCopied] = useState(false);
	const [mcpMode, setMcpMode] = useState<"npx" | "local">("npx");

	// Clear fetched model list when provider changes
	useEffect(() => {
		setFetchedModels([]);
		setFetchError(null);
		setModelMeta({});
		setTestStatus(null);
		setIsCustom(false);
	}, []);

	// Sync isCustom with settings.model and fetchedModels changes
	useEffect(() => {
		if (fetchedModels.length > 0) {
			setIsCustom(!fetchedModels.includes(settings.model));
		}
	}, [fetchedModels, settings.model]);

	const [isEmbeddingBatch, setIsEmbeddingBatch] = useState(false);
	const [embeddingProgress, setEmbeddingProgress] = useState<{
		current: number;
		total: number;
	} | null>(null);
	const cancelEmbeddingRef = useRef(false);

	const embeddedCount = useMemo(() => {
		return bookmarks.filter((b) => b.embedding && b.embedding.length > 0)
			.length;
	}, [bookmarks]);
	const totalBookmarks = bookmarks.length;
	const embeddedPercent =
		totalBookmarks > 0 ? Math.round((embeddedCount / totalBookmarks) * 100) : 0;

	const handleBatchEmbed = async (onlyMissing = true) => {
		const targets = onlyMissing
			? bookmarks.filter((b) => !b.embedding || b.embedding.length === 0)
			: bookmarks;

		if (targets.length === 0) return;

		setIsEmbeddingBatch(true);
		cancelEmbeddingRef.current = false;
		setEmbeddingProgress({ current: 0, total: targets.length });

		let processed = 0;
		for (const bm of targets) {
			if (cancelEmbeddingRef.current) break;
			try {
				const vector = await generateBookmarkEmbedding(
					bm.title,
					bm.url,
					bm.summary,
					bm.tags,
					settings,
				);
				if (vector) {
					updateBookmark(bm.id, { embedding: vector });
				}
			} catch (e) {
				console.warn("Failed embedding bookmark:", bm.id, e);
			}
			processed++;
			setEmbeddingProgress({ current: processed, total: targets.length });
			await new Promise((r) => setTimeout(r, 15));
		}

		setIsEmbeddingBatch(false);
		setEmbeddingProgress(null);
	};

	const handleDownloadLocalModel = async () => {
		setIsDownloadingModel(true);
		setDownloadProgress(0);
		// Aggregate per-file byte progress into one overall percentage — the
		// model ships as several files (config, tokenizer, weights) that
		// download/report concurrently.
		const fileBytes = new Map<string, { loaded: number; total: number }>();
		try {
			await getLocalModelExtractor((info: ModelLoadProgress) => {
				if (
					info.status === "progress" &&
					info.file &&
					typeof info.loaded === "number" &&
					typeof info.total === "number" &&
					info.total > 0
				) {
					fileBytes.set(info.file, { loaded: info.loaded, total: info.total });
					let loadedSum = 0;
					let totalSum = 0;
					for (const f of fileBytes.values()) {
						loadedSum += f.loaded;
						totalSum += f.total;
					}
					setDownloadProgress(
						totalSum > 0 ? Math.round((loadedSum / totalSum) * 100) : 0,
					);
				}
			});
			setDownloadProgress(100);
			setSettings((prev) => ({ ...prev, localModelDownloaded: true }));
		} catch (e) {
			console.error("Failed to download local embedding model:", e);
			addToast(
				`Failed to download local model: ${e instanceof Error ? e.message : String(e)}`,
				"error",
			);
		} finally {
			setIsDownloadingModel(false);
		}
	};

	const handleSave = () => {
		setLocalSaving(true);
		setTimeout(() => setLocalSaving(false), 600);
	};

	const handleTestDashboardConnection = async () => {
		setIsTesting(true);
		setTestStatus(null);
		try {
			await testConnection(settings);
			setTestStatus({
				type: "success",
				message: "Connection successful!",
			});
		} catch (err) {
			const message =
				err instanceof Error ? err.message : "Failed to reach endpoint";
			setTestStatus({
				type: "error",
				message,
			});
		} finally {
			setIsTesting(false);
		}
	};

	const handleFetchModels = async () => {
		setIsFetching(true);
		setFetchError(null);
		try {
			const { models, metaMap } = await fetchModels(settings);
			if (models.length === 0)
				throw new Error("No models returned by endpoint");
			setModelMeta(metaMap);
			setFetchedModels(models);

			// Auto-select first model if current selection not in new list
			if (!models.includes(settings.model)) {
				const nextModel = models[0] || "";
				setSettings((prev: Settings) => ({
					...prev,
					model: nextModel,
				}));
			}
		} catch (err) {
			const message =
				err instanceof Error ? err.message : "Failed to fetch models";
			setFetchError(message);
		} finally {
			setIsFetching(false);
		}
	};

	return (
		<div className="max-w-3xl mx-auto space-y-8 pb-16">
			<div>
				<h2 className="text-3xl font-bold text-gray-900 dark:text-white tracking-tight flex items-center gap-3">
					<SettingsIcon
						className="text-blue-500 animate-spin-hover"
						size={28}
					/>
					AI Engine & Settings
				</h2>
				<p className="text-gray-500 dark:text-gray-400 mt-1">
					Configure model parameters, context system instructions, endpoints,
					and adaptive preview modes.
				</p>
			</div>

			{/* SECTION 1: AI Provider & Model Configuration */}
			<div className="bg-white dark:bg-gray-800 rounded-2xl p-6 shadow-sm border border-gray-200 dark:border-gray-700 space-y-6">
				<div className="flex items-center gap-2 border-b border-gray-100 dark:border-gray-700 pb-3">
					<Server className="text-blue-500" size={20} />
					<h3 className="font-semibold text-lg dark:text-white">
						API Endpoint Configuration
					</h3>
				</div>

				<div className="grid grid-cols-1 md:grid-cols-2 gap-6">
					<div>
						<label
							htmlFor="ai-provider"
							className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2"
						>
							AI Provider
						</label>
						<select
							id="ai-provider"
							className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-700 rounded-xl px-4 py-2.5 dark:text-white focus:ring-2 focus:ring-blue-500 transition-all font-medium"
							value={settings.provider}
							onChange={(e) =>
								setSettings({
									...settings,
									provider: e.target.value as AIProvider,
								})
							}
						>
							<option value="gemini">
								Google Gemini (Recommended Server API)
							</option>
							<option value="openai">OpenAI (GPT Engine)</option>
							<option value="ollama">Ollama (Localhost Engine)</option>
							<option value="lmstudio">LMStudio (Local Inference)</option>
							<option value="custom">Custom JSON API Endpoint</option>
						</select>
					</div>

					<div>
						<label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2 flex items-center justify-between">
							<span>Model Selection</span>
							<div className="flex items-center gap-2">
								<button
									type="button"
									onClick={handleTestDashboardConnection}
									disabled={isTesting}
									className="px-2.5 py-1 text-xs font-semibold bg-emerald-50 hover:bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:hover:bg-emerald-900/40 dark:text-emerald-450 rounded-lg border border-emerald-250 dark:border-emerald-900/30 transition-all cursor-pointer flex items-center gap-1 disabled:opacity-50 active:scale-95 shadow-sm"
								>
									{isTesting ? "Testing..." : "Test Connection"}
								</button>
								<button
									type="button"
									onClick={handleFetchModels}
									disabled={isFetching}
									className="px-2.5 py-1 text-xs font-semibold bg-blue-50 hover:bg-blue-100 text-blue-700 dark:bg-blue-950/40 dark:hover:bg-blue-900/40 dark:text-blue-400 rounded-lg border border-blue-200 dark:border-blue-900/30 transition-all cursor-pointer flex items-center gap-1 disabled:opacity-50 active:scale-95 shadow-sm"
									title="Fetch live model list from the configured endpoint"
								>
									<RefreshCw
										size={12}
										className={isFetching ? "animate-spin" : ""}
									/>
									{isFetching ? "Fetching..." : "Auto-Fetch List"}
								</button>
							</div>
						</label>

						{/* Connection Test Status banner */}
						{testStatus && (
							<div
								className={`mb-2 flex items-start gap-2 text-xs border rounded-lg px-3 py-2 ${
									testStatus.type === "success"
										? "text-emerald-750 dark:text-emerald-450 bg-emerald-50 dark:bg-emerald-950/20 border-emerald-250 dark:border-emerald-900/30"
										: "text-red-750 dark:text-red-450 bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800"
								}`}
							>
								<AlertCircle size={13} className="mt-0.5 shrink-0" />
								<span>{testStatus.message}</span>
							</div>
						)}

						{/* Error banner */}
						{fetchError && (
							<div className="mb-2 flex items-start gap-2 text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg px-3 py-2">
								<AlertCircle size={13} className="mt-0.5 shrink-0" />
								<span>{fetchError}</span>
							</div>
						)}

						<div className="flex gap-2">
							<select
								className="flex-1 bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-700 rounded-xl px-4 py-2.5 dark:text-white focus:ring-2 focus:ring-blue-500 transition-all font-mono text-sm"
								value={isCustom ? "custom-defined" : settings.model}
								onChange={(e) => {
									const mVal = e.target.value;
									if (mVal === "custom-defined") {
										setIsCustom(true);
										setSettings({ ...settings, model: "" });
									} else {
										setIsCustom(false);
										const limit = modelMeta[mVal]?.outputTokenLimit ?? 0;
										setSettings({ ...settings, model: mVal, maxTokens: limit });
									}
								}}
							>
								{fetchedModels.length === 0 ? (
									<option value={settings.model || ""} disabled>
										{settings.model ||
											"— Click Auto-Fetch List to load models —"}
									</option>
								) : (
									fetchedModels.map((m) => (
										<option key={m} value={m}>
											{m}
										</option>
									))
								)}
								<option value="custom-defined">
									— Enter custom model name —
								</option>
							</select>
						</div>

						{fetchedModels.length === 0 && !fetchError && (
							<p className="text-[10px] text-gray-400 dark:text-gray-505 mt-1">
								No models loaded yet — click <strong>Auto-Fetch List</strong> to
								pull live models from the endpoint.
							</p>
						)}
						{fetchedModels.length > 0 && (
							<p className="text-[10px] text-emerald-600 dark:text-emerald-400 mt-1">
								✓ {fetchedModels.length} model
								{fetchedModels.length !== 1 ? "s" : ""} loaded from endpoint
							</p>
						)}
					</div>
				</div>

				{isCustom && (
					<div className="bg-blue-50/50 dark:bg-blue-900/10 p-4 rounded-xl border border-blue-100 dark:border-blue-900/50">
						<label
							htmlFor="custom-model-id"
							className="block text-sm font-medium text-blue-900 dark:text-blue-300 mb-2"
						>
							Custom Defined Model Identifier
						</label>
						<input
							id="custom-model-id"
							type="text"
							placeholder="e.g. llama-3.1-custom-Q4"
							value={settings.model}
							onChange={(e) =>
								setSettings({ ...settings, model: e.target.value })
							}
							className="w-full bg-white dark:bg-gray-900 border border-gray-300 dark:border-gray-700 rounded-xl px-4 py-2.5 dark:text-white focus:ring-2 focus:ring-blue-500 transition-all font-mono"
						/>
					</div>
				)}

				{/* Dynamic Provider URL and API Key Inputs */}
				<div className="space-y-4 pt-2 border-t border-gray-100 dark:border-gray-700">
					<div>
						<label
							htmlFor="endpoint-url"
							className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
						>
							{settings.provider === "gemini"
								? "Google Gemini"
								: settings.provider === "openai"
									? "OpenAI"
									: settings.provider === "ollama"
										? "Ollama"
										: settings.provider === "lmstudio"
											? "LMStudio"
											: "Custom"}{" "}
							Endpoint URL
						</label>
						<span className="block text-xs text-gray-500 dark:text-gray-400 mb-2">
							Currently using:{" "}
							<code className="font-mono text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/25 px-1 py-0.5 rounded">
								{settings.provider === "gemini"
									? settings.geminiUrl ||
										"https://generativelanguage.googleapis.com"
									: settings.provider === "openai"
										? settings.openaiUrl || "https://api.openai.com/v1"
										: settings.provider === "ollama"
											? settings.ollamaUrl || "http://localhost:11434"
											: settings.provider === "lmstudio"
												? settings.lmstudioUrl || "http://localhost:1234/v1"
												: settings.customUrl || "http://localhost:8080/v1"}
							</code>
						</span>
						<input
							id="endpoint-url"
							type="text"
							placeholder={
								settings.provider === "gemini"
									? "https://generativelanguage.googleapis.com"
									: settings.provider === "openai"
										? "https://api.openai.com/v1"
										: settings.provider === "ollama"
											? "http://localhost:11434"
											: settings.provider === "lmstudio"
												? "http://localhost:1234/v1"
												: "http://localhost:8080/v1"
							}
							value={
								settings.provider === "gemini"
									? settings.geminiUrl || ""
									: settings.provider === "openai"
										? settings.openaiUrl || ""
										: settings.provider === "ollama"
											? settings.ollamaUrl || ""
											: settings.provider === "lmstudio"
												? settings.lmstudioUrl || ""
												: settings.customUrl || ""
							}
							onChange={(e) => {
								const val = e.target.value;
								if (settings.provider === "gemini")
									setSettings({ ...settings, geminiUrl: val });
								else if (settings.provider === "openai")
									setSettings({ ...settings, openaiUrl: val });
								else if (settings.provider === "ollama")
									setSettings({ ...settings, ollamaUrl: val });
								else if (settings.provider === "lmstudio")
									setSettings({ ...settings, lmstudioUrl: val });
								else setSettings({ ...settings, customUrl: val });
							}}
							className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-700 rounded-xl px-4 py-2.5 dark:text-white font-mono text-sm"
						/>
					</div>

					<div>
						<label
							htmlFor="api-key"
							className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2"
						>
							API Key / Secret Token
						</label>
						<input
							id="api-key"
							type="password"
							placeholder={
								settings.provider === "gemini"
									? "Enter your Gemini API key..."
									: settings.provider === "ollama" ||
											settings.provider === "lmstudio"
										? "Optional for local servers"
										: "Paste your API key/token here..."
							}
							value={
								settings.provider === "gemini"
									? settings.geminiApiKey || ""
									: settings.provider === "openai"
										? settings.openaiApiKey || ""
										: settings.provider === "ollama"
											? settings.ollamaApiKey || ""
											: settings.provider === "lmstudio"
												? settings.lmstudioApiKey || ""
												: settings.customApiKey || ""
							}
							onChange={(e) => {
								const val = e.target.value;
								if (settings.provider === "gemini")
									setSettings({ ...settings, geminiApiKey: val });
								else if (settings.provider === "openai")
									setSettings({ ...settings, openaiApiKey: val });
								else if (settings.provider === "ollama")
									setSettings({ ...settings, ollamaApiKey: val });
								else if (settings.provider === "lmstudio")
									setSettings({ ...settings, lmstudioApiKey: val });
								else setSettings({ ...settings, customApiKey: val });
							}}
							className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-700 rounded-xl px-4 py-2.5 dark:text-white font-mono text-sm"
						/>
					</div>
				</div>

				{/* Unified AI Generation Parameters & Context */}
				<div className="space-y-4 pt-4 border-t border-gray-100 dark:border-gray-700">
					<div>
						<label
							htmlFor="system-instructions"
							className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
						>
							System Instructions (Context Injection Prompt)
						</label>
						<input
							id="system-instructions"
							type="text"
							value={settings.systemPrompt}
							onChange={(e) =>
								setSettings({ ...settings, systemPrompt: e.target.value })
							}
							className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-700 rounded-xl px-4 py-2.5 dark:text-white text-sm focus:ring-2 focus:ring-blue-500 outline-none"
							placeholder="Default: You are an intelligent bookmark manager assistant."
						/>
						<span className="block text-[11px] text-gray-550 dark:text-gray-400 mt-1">
							If left empty, a default system context prompt will be
							automatically used.
						</span>
					</div>

					<div className="grid grid-cols-1 md:grid-cols-3 gap-6 pt-2">
						<div>
							<div className="flex justify-between items-center mb-2">
								<label
									htmlFor="setting-temp"
									className="text-sm font-medium text-gray-700 dark:text-gray-300"
								>
									Temperature (Creativity)
								</label>
								<span className="text-xs font-mono font-semibold bg-purple-50 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 px-2 py-0.5 rounded-md">
									{settings.temperature}
								</span>
							</div>
							<input
								id="setting-temp"
								type="range"
								min="0.0"
								max="1.2"
								step="0.05"
								value={settings.temperature}
								onChange={(e) =>
									setSettings({
										...settings,
										temperature: parseFloat(e.target.value),
									})
								}
								className="w-full h-2 bg-gray-200 dark:bg-gray-700 rounded-lg appearance-none cursor-pointer accent-purple-600"
							/>
							<div className="flex justify-between text-[10px] text-gray-400 mt-1">
								<span>0.0 (Precise)</span>
								<span>1.2 (Creative)</span>
							</div>
						</div>

						<div>
							<div className="flex justify-between items-center mb-2">
								<label
									htmlFor="setting-max-tokens"
									className="text-sm font-medium text-gray-700 dark:text-gray-300"
								>
									Max Output Tokens
								</label>
								<button
									type="button"
									onClick={() => setSettings({ ...settings, maxTokens: 0 })}
									className="text-[10px] text-purple-600 dark:text-purple-400 font-semibold hover:underline"
									title="Set to 0 to let the AI endpoint decide automatically"
								>
									Auto
								</button>
							</div>
							<input
								id="setting-max-tokens"
								type="number"
								min="0"
								step="128"
								value={settings.maxTokens}
								onChange={(e) => {
									const val = parseInt(e.target.value, 10);
									setSettings({
										...settings,
										maxTokens: Number.isNaN(val) ? 0 : Math.max(0, val),
									});
								}}
								placeholder="e.g. 4096, 32768, 128000"
								className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-700 rounded-xl px-4 py-2.5 dark:text-white font-mono text-sm focus:ring-2 focus:ring-purple-500 outline-none transition-all"
							/>
							<span className="block text-[10px] text-gray-400 dark:text-gray-500 mt-1">
								{modelMeta[settings.model]?.outputTokenLimit
									? `Auto-detected from model: ${modelMeta[settings.model].outputTokenLimit.toLocaleString()} tokens (0 = omit limit)`
									: "Default 4096 · enter any value (e.g. 2048, 32768, 128000) · 0 = omit limit"}
							</span>
						</div>

						<div>
							<div className="flex justify-between items-center mb-2">
								<label
									htmlFor="setting-requests-limit"
									className="text-sm font-medium text-gray-700 dark:text-gray-300"
								>
									Rate Limit (RPM)
								</label>
								<button
									type="button"
									onClick={() =>
										setSettings({ ...settings, apiRequestsPerMinute: 15 })
									}
									className="text-[10px] text-purple-600 dark:text-purple-400 font-semibold hover:underline"
									title="Set default value of 15 Requests Per Minute"
								>
									Default (15)
								</button>
							</div>
							<input
								id="setting-requests-limit"
								type="number"
								min="0"
								step="1"
								value={settings.apiRequestsPerMinute ?? 15}
								onChange={(e) => {
									const val = parseInt(e.target.value, 10);
									setSettings({
										...settings,
										apiRequestsPerMinute: Number.isNaN(val)
											? 0
											: Math.max(0, val),
									});
								}}
								placeholder="e.g. 15, 60, 0"
								className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-700 rounded-xl px-4 py-2.5 dark:text-white font-mono text-sm focus:ring-2 focus:ring-purple-500 outline-none transition-all"
							/>
							<span className="block text-[10px] text-gray-400 dark:text-gray-500 mt-1">
								Requests Per Minute limit (e.g. for free Gemini API) · 0 =
								unlimited
							</span>
						</div>
					</div>
				</div>
			</div>

			{/* SECTION 2: System & History Configuration */}
			<div className="bg-white dark:bg-gray-800 rounded-2xl p-6 shadow-sm border border-gray-200 dark:border-gray-700 space-y-6">
				<div className="flex items-center gap-2 border-b border-gray-100 dark:border-gray-700 pb-3">
					<Sliders className="text-purple-500" size={20} />
					<h3 className="font-semibold text-lg dark:text-white">
						System & History Configuration
					</h3>
				</div>

				<div>
					<div className="flex justify-between items-center mb-2">
						<label
							htmlFor="setting-history-limit"
							className="text-sm font-medium text-gray-700 dark:text-gray-300"
						>
							Database History Log Limit (Max Undo Snapshots)
						</label>
						<span className="text-xs font-mono font-semibold bg-purple-50 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 px-2 py-0.5 rounded-md">
							{settings.maxHistoryEntries !== undefined
								? settings.maxHistoryEntries
								: 10}
						</span>
					</div>
					<input
						id="setting-history-limit"
						type="range"
						min="5"
						max="50"
						step="1"
						value={
							settings.maxHistoryEntries !== undefined
								? settings.maxHistoryEntries
								: 10
						}
						onChange={(e) =>
							setSettings({
								...settings,
								maxHistoryEntries: parseInt(e.target.value, 10),
							})
						}
						className="w-full h-2 bg-gray-200 dark:bg-gray-700 rounded-lg appearance-none cursor-pointer accent-purple-600"
					/>
					<div className="flex justify-between text-[10px] text-gray-400 mt-1">
						<span>5 entries</span>
						<span>50 entries (default 10)</span>
					</div>
				</div>
			</div>

			{/* SECTION 3: AI Auto-Organize Configuration */}
			<div className="bg-white dark:bg-gray-800 rounded-2xl p-6 shadow-sm border border-gray-200 dark:border-gray-700 space-y-6">
				<div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-700 pb-3">
					<div className="flex items-center gap-2">
						<Sparkles className="text-blue-500" size={20} />
						<h3 className="font-semibold text-lg dark:text-white">
							AI Auto-Organize
						</h3>
					</div>
					<button
						type="button"
						onClick={() =>
							setSettings({
								...settings,
								autoOrganizeEnabled: !settings.autoOrganizeEnabled,
							})
						}
						className={`w-12 h-6 rounded-full transition-colors flex items-center ${
							settings.autoOrganizeEnabled ? "bg-blue-600" : "bg-gray-300"
						} px-1`}
					>
						<div
							className={`w-4 h-4 rounded-full bg-white transition-transform ${
								settings.autoOrganizeEnabled ? "translate-x-6" : "translate-x-0"
							}`}
						/>
					</button>
				</div>

				<p className="text-sm text-gray-500 dark:text-gray-400">
					Automatically summarize, tag, and sort new bookmarks using AI. When
					you create a bookmark (via the UI or browser Star) in the monitored
					folder, it will be automatically processed and relocated to its
					relevant category folder.
				</p>

				{settings.autoOrganizeEnabled && (
					<div className="space-y-4 pt-2 border-t border-gray-100 dark:border-gray-700">
						<div>
							<label
								htmlFor="monitored-folder"
								className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2"
							>
								Monitored Bookmark Folder
							</label>
							<select
								id="monitored-folder"
								value={settings.monitoredFolderId ?? ""}
								onChange={(e) =>
									setSettings({
										...settings,
										monitoredFolderId: e.target.value,
									})
								}
								className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-700 rounded-xl px-4 py-2.5 dark:text-white focus:ring-2 focus:ring-blue-500 outline-none transition-all"
							>
								<option value="">
									— Auto-create ToSort folder (Default) —
								</option>
								{folders.map((f) => (
									<option key={f.id} value={f.id}>
										{f.name}
									</option>
								))}
							</select>
							<p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1.5">
								Select a folder to monitor. If you choose the default option, a
								folder named <strong>ToSort</strong> will be automatically
								created and monitored.
							</p>
						</div>

						{/* Duplicate monitored folder warning */}
						{(() => {
							const monitored = folders.find(
								(f) => f.id === settings.monitoredFolderId,
							);
							const name = (monitored?.name || "ToSort").toLowerCase();
							const duplicates = folders.filter(
								(f) => f.name.toLowerCase() === name,
							);
							if (duplicates.length < 2) return null;
							return (
								<div className="flex items-start gap-2 text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/30 rounded-lg px-3 py-2">
									<AlertCircle size={13} className="mt-0.5 shrink-0" />
									<span>
										{duplicates.length} folders are named "
										{monitored?.name || "ToSort"}" (IDs{" "}
										{duplicates.map((f) => f.id).join(", ")}). All of them are
										treated as monitored, but merging them into one avoids
										confusion.
									</span>
								</div>
							);
						})()}

						{/* Failed Bookmarks retry block */}
						{(() => {
							const effectiveFolderId = (() => {
								if (settings.monitoredFolderId)
									return settings.monitoredFolderId;
								const toSort = folders.find(
									(f) => f.name.toLowerCase() === "tosort",
								);
								return toSort ? toSort.id : "";
							})();
							const monitoredName = (
								folders.find((f) => f.id === effectiveFolderId)?.name || ""
							).toLowerCase();
							const monitoredIds = new Set(
								folders
									.filter(
										(f) =>
											monitoredName && f.name.toLowerCase() === monitoredName,
									)
									.map((f) => f.id),
							);
							if (effectiveFolderId) monitoredIds.add(effectiveFolderId);

							const failedBookmarks = bookmarks.filter(
								(b) =>
									b.aiFailed ||
									(b.folderId !== null &&
										monitoredIds.has(b.folderId) &&
										!b.summary),
							);

							if (failedBookmarks.length === 0) return null;

							return (
								<div className="pt-4 border-t border-gray-100 dark:border-gray-700 space-y-3">
									<h4 className="text-sm font-bold text-red-500 flex items-center gap-1.5">
										<AlertCircle size={15} />
										Unorganized / Failed Bookmarks ({failedBookmarks.length})
									</h4>
									<p className="text-xs text-gray-500 dark:text-gray-450">
										The following bookmarks are in the monitored folder but
										failed to be automatically organized by AI. You can retry
										processing them.
									</p>
									<div className="max-h-60 overflow-y-auto border border-gray-100 dark:border-gray-700 rounded-xl divide-y divide-gray-100 dark:divide-gray-750 bg-gray-50/50 dark:bg-gray-900/30">
										{failedBookmarks.map((bm) => (
											<div
												key={bm.id}
												className="flex items-center justify-between gap-4 p-3 hover:bg-gray-50 dark:hover:bg-gray-900 transition-colors"
											>
												<div className="min-w-0 flex-1">
													<span className="font-semibold text-xs text-gray-805 dark:text-gray-250 block truncate">
														{bm.title}
													</span>
													<span className="text-[10px] text-gray-405 dark:text-gray-500 block truncate">
														{bm.url}
													</span>
													{bm.aiError && (
														<span
															className="text-[10px] text-red-500 dark:text-red-400 block truncate mt-0.5"
															title={bm.aiError}
														>
															{bm.aiError}
														</span>
													)}
												</div>
												<button
													type="button"
													onClick={() =>
														triggerAutoOrganize(
															bm.id,
															bm.title,
															bm.url,
															bm.folderId,
														)
													}
													className="px-3 py-1.5 text-xs font-semibold bg-blue-50 hover:bg-blue-100 text-blue-700 dark:bg-blue-950/40 dark:hover:bg-blue-900/40 dark:text-blue-400 rounded-lg border border-blue-200 dark:border-blue-900/30 transition-all cursor-pointer flex items-center gap-1 active:scale-95 shadow-sm shrink-0"
												>
													Retry Organizing
												</button>
											</div>
										))}
									</div>
								</div>
							);
						})()}

						{/* AI debug log */}
						<div className="pt-4 border-t border-gray-100 dark:border-gray-700 space-y-3">
							<div className="flex items-center justify-between gap-3">
								<div>
									<h4 className="text-sm font-bold dark:text-white">
										AI Debug Log
									</h4>
									<p className="text-xs text-gray-500 dark:text-gray-450">
										Last 200 auto-organize events, including background ones.
										Survives popup and service worker restarts.
									</p>
								</div>
								<div className="flex items-center gap-2 shrink-0">
									<button
										type="button"
										onClick={async () => {
											setDebugEntries(await readDebugLog());
										}}
										className="px-3 py-1.5 text-xs font-semibold bg-gray-100 hover:bg-gray-200 dark:bg-gray-900 dark:hover:bg-gray-750 dark:text-gray-250 rounded-lg transition-all cursor-pointer active:scale-95"
									>
										{debugEntries === null ? "Show Log" : "Refresh"}
									</button>
									{debugEntries !== null && (
										<>
											<button
												type="button"
												onClick={async () => {
													const entries = await readDebugLog();
													await navigator.clipboard.writeText(
														formatDebugLog(entries),
													);
													setDebugCopied(true);
													setTimeout(() => setDebugCopied(false), 2000);
												}}
												className="px-3 py-1.5 text-xs font-semibold bg-blue-50 hover:bg-blue-100 text-blue-700 dark:bg-blue-950/40 dark:hover:bg-blue-900/40 dark:text-blue-400 rounded-lg transition-all cursor-pointer active:scale-95"
											>
												{debugCopied ? "Copied!" : "Copy"}
											</button>
											<button
												type="button"
												onClick={async () => {
													await clearDebugLog();
													setDebugEntries([]);
												}}
												className="px-3 py-1.5 text-xs font-semibold bg-red-50 hover:bg-red-100 text-red-700 dark:bg-red-950/40 dark:hover:bg-red-900/40 dark:text-red-400 rounded-lg transition-all cursor-pointer active:scale-95"
											>
												Clear
											</button>
										</>
									)}
								</div>
							</div>

							{debugEntries !== null && (
								<div className="max-h-72 overflow-auto rounded-xl border border-gray-100 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-900/30 p-3 font-mono text-[10px] leading-relaxed">
									{debugEntries.length === 0 ? (
										<span className="text-gray-500">
											No entries yet. Add a bookmark to the monitored folder and
											refresh.
										</span>
									) : (
										[...debugEntries].reverse().map((entry) => (
											<div
												key={`${entry.ts}-${entry.stage}-${entry.bookmarkId ?? ""}`}
												className={
													entry.level === "error"
														? "text-red-500 dark:text-red-400"
														: entry.level === "warn"
															? "text-amber-600 dark:text-amber-400"
															: "text-gray-600 dark:text-gray-400"
												}
											>
												{new Date(entry.ts).toLocaleTimeString()} [
												{entry.source}/{entry.stage}]
												{entry.title ? ` "${entry.title}"` : ""}:{" "}
												{entry.message}
											</div>
										))
									)}
								</div>
							)}
						</div>
					</div>
				)}
			</div>

			{/* VECTOR EMBEDDINGS & SEMANTIC SEARCH SETTINGS */}
			<div className="bg-white dark:bg-gray-800 rounded-2xl p-6 shadow-sm border border-gray-200 dark:border-gray-700 space-y-5">
				<div className="flex items-center justify-between">
					<div>
						<h3 className="font-semibold text-lg dark:text-white flex items-center gap-2">
							<Cpu className="text-purple-500" size={20} />
							Vector Embeddings & Semantic Search
						</h3>
						<p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
							Configure how bookmark conceptual vectors are generated for AI
							search and MCP query engines.
						</p>
					</div>
					<div className="flex items-center gap-2">
						<span className="text-xs text-gray-500 dark:text-gray-400">
							Semantic Search
						</span>
						<button
							type="button"
							onClick={() =>
								setSettings({
									...settings,
									semanticSearchEnabled: !(
										settings.semanticSearchEnabled ?? true
									),
								})
							}
							className={`w-11 h-6 rounded-full transition-colors flex items-center ${
								(settings.semanticSearchEnabled ?? true)
									? "bg-purple-600"
									: "bg-gray-300 dark:bg-gray-700"
							} px-1 cursor-pointer`}
						>
							<div
								className={`w-4 h-4 rounded-full bg-white transition-transform ${
									(settings.semanticSearchEnabled ?? true)
										? "translate-x-5"
										: "translate-x-0"
								}`}
							/>
						</button>
					</div>
				</div>

				{!(settings.semanticSearchEnabled ?? true) && (
					<div className="p-3 bg-gray-50 dark:bg-gray-900/50 border border-gray-200 dark:border-gray-800 rounded-xl text-xs text-gray-500 dark:text-gray-400 flex items-center gap-2">
						<Sliders size={14} className="text-gray-400 shrink-0" />
						<span>
							Semantic search is currently disabled. Bookmarks will be filtered
							using standard keyword matching.
						</span>
					</div>
				)}

				<div
					className={`grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 transition-opacity duration-200 ${
						!(settings.semanticSearchEnabled ?? true)
							? "opacity-40 grayscale pointer-events-none select-none"
							: ""
					}`}
				>
					{/* Gemini Provider Option */}
					<button
						type="button"
						onClick={() =>
							setSettings({ ...settings, embeddingProvider: "gemini" })
						}
						className={`p-4 rounded-xl border-2 transition-all cursor-pointer text-left ${
							(settings.embeddingProvider ?? "gemini") === "gemini"
								? "border-purple-600 bg-purple-50/50 dark:bg-purple-950/20"
								: "border-gray-200 dark:border-gray-700 hover:border-gray-300"
						}`}
					>
						<div className="flex items-center justify-between mb-1">
							<span className="font-semibold text-sm dark:text-white flex items-center gap-1.5">
								<Sparkles size={16} className="text-purple-500" />
								Cloud Gemini Embeddings
							</span>
							{(settings.embeddingProvider ?? "gemini") === "gemini" && (
								<CheckCircle2 size={16} className="text-purple-600" />
							)}
						</div>
						<p className="text-xs text-gray-500 dark:text-gray-400">
							Uses <code>text-embedding-004</code> (768-dim) via your configured
							Gemini API key. Zero local CPU or RAM load.
						</p>
					</button>

					{/* Local ONNX Provider Option */}
					<div
						className={`p-4 rounded-xl border-2 transition-all text-left ${
							settings.embeddingProvider === "local"
								? "border-purple-600 bg-purple-50/50 dark:bg-purple-950/20"
								: "border-gray-200 dark:border-gray-700 hover:border-gray-300"
						}`}
					>
						<button
							type="button"
							onClick={() =>
								setSettings({ ...settings, embeddingProvider: "local" })
							}
							className="w-full text-left cursor-pointer"
						>
							<div className="flex items-center justify-between mb-1">
								<span className="font-semibold text-sm dark:text-white flex items-center gap-1.5">
									<Cpu size={16} className="text-emerald-500" />
									Local ONNX Model (all-MiniLM-L6-v2)
								</span>
								{settings.embeddingProvider === "local" && (
									<CheckCircle2 size={16} className="text-purple-600" />
								)}
							</div>
							<p className="text-xs text-gray-500 dark:text-gray-400">
								Runs 100% offline via WebAssembly in browser cache (~23MB
								quantized).
							</p>
						</button>
						<div className="mt-3 flex items-center justify-between">
							<span className="text-[11px] font-medium text-gray-500">
								Status:{" "}
								{settings.localModelDownloaded
									? "✅ Ready offline"
									: "⚠️ Not downloaded"}
							</span>
							<button
								type="button"
								onClick={() => setShowDownloadModal(true)}
								className="px-3 py-1 bg-purple-100 hover:bg-purple-200 dark:bg-purple-900/40 dark:hover:bg-purple-900/60 text-purple-700 dark:text-purple-300 text-xs font-semibold rounded-lg transition-all flex items-center gap-1 cursor-pointer"
							>
								<Download size={13} />
								{settings.localModelDownloaded
									? "Inspect Model"
									: "Download (23MB)"}
							</button>
						</div>
					</div>
				</div>

				{/* EMBEDDING INDEXING & PROGRESS STATUS */}
				<div
					className={`pt-3 border-t border-gray-100 dark:border-gray-700 space-y-3 transition-opacity duration-200 ${
						!(settings.semanticSearchEnabled ?? true)
							? "opacity-40 grayscale pointer-events-none select-none"
							: ""
					}`}
				>
					<div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
						<div>
							<div className="flex items-center gap-2">
								<span className="text-xs font-bold text-gray-800 dark:text-gray-200">
									Indexed for Semantic Search:
								</span>
								<span className="text-xs font-mono font-semibold px-2 py-0.5 rounded-full bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300">
									{embeddedCount} / {totalBookmarks} ({embeddedPercent}%)
								</span>
							</div>
							<p className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">
								{isEmbeddingBatch && embeddingProgress
									? `Generating vectors: ${embeddingProgress.current} of ${embeddingProgress.total}...`
									: embeddedCount === totalBookmarks && totalBookmarks > 0
										? "✅ All bookmarks have semantic vectors cached for fast conceptual search."
										: "Generate vectors so you can search concepts even when exact keywords don't match."}
							</p>
						</div>

						<div className="flex items-center gap-2">
							{isEmbeddingBatch ? (
								<button
									type="button"
									onClick={() => {
										cancelEmbeddingRef.current = true;
									}}
									className="px-3 py-1.5 bg-red-100 hover:bg-red-200 dark:bg-red-950/40 text-red-700 dark:text-red-300 text-xs font-semibold rounded-lg transition-all cursor-pointer"
								>
									Stop Indexing
								</button>
							) : (
								<>
									{embeddedCount < totalBookmarks && (
										<button
											type="button"
											onClick={() => handleBatchEmbed(true)}
											className="px-3 py-1.5 bg-purple-600 hover:bg-purple-700 text-white text-xs font-semibold rounded-lg transition-all active:scale-95 flex items-center gap-1.5 shadow-xs cursor-pointer"
										>
											<Sparkles size={13} />
											<span>
												Index Missing ({totalBookmarks - embeddedCount})
											</span>
										</button>
									)}
									<button
										type="button"
										onClick={() => handleBatchEmbed(false)}
										className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 dark:bg-gray-700 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-200 text-xs font-semibold rounded-lg transition-all cursor-pointer"
									>
										Re-index All
									</button>
								</>
							)}
						</div>
					</div>

					{/* Progress bar */}
					<div className="w-full bg-gray-100 dark:bg-gray-900 rounded-full h-2 overflow-hidden border border-gray-200 dark:border-gray-800">
						<div
							className="bg-purple-600 h-2 transition-all duration-150"
							style={{
								width:
									isEmbeddingBatch && embeddingProgress
										? `${Math.round((embeddingProgress.current / embeddingProgress.total) * 100)}%`
										: `${embeddedPercent}%`,
							}}
						/>
					</div>
				</div>
			</div>

			{/* LOCAL FILE EXPORT FOR MCP CARD */}
			<div className="bg-white dark:bg-gray-800 rounded-2xl p-6 shadow-sm border border-gray-200 dark:border-gray-700 space-y-4">
				<div className="flex items-center gap-2 border-b border-gray-100 dark:border-gray-700 pb-3">
					<FileJson className="text-blue-500" size={20} />
					<h3 className="font-semibold text-lg dark:text-white">
						Local File Export for MCP
					</h3>
				</div>
				<p className="text-xs text-gray-500 dark:text-gray-400">
					Semantic vectors never travel through Chrome's bookmark sync (they're
					tied to a specific model and only useful on the device that generated
					them) — this exports the full library, embeddings included, to a local
					JSON file the MCP server can read directly via{" "}
					<code className="bg-gray-100 dark:bg-gray-900 px-1 py-0.5 rounded">
						BOOKMARKS_DATA_PATH
					</code>
					. Kept up to date automatically after the first setup.
				</p>

				{!mcpExportSupported ? (
					<div className="p-3 bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/30 rounded-xl text-xs text-amber-800 dark:text-amber-300">
						This browser doesn't support the File System Access API needed for
						local file export.
					</div>
				) : mcpExportFileName ? (
					<div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
						<div className="flex items-center gap-2 min-w-0">
							<CheckCircle2 size={16} className="text-emerald-500 shrink-0" />
							<span className="text-xs text-gray-700 dark:text-gray-300 truncate">
								Exporting to{" "}
								<code className="bg-gray-100 dark:bg-gray-900 px-1 py-0.5 rounded font-semibold">
									{mcpExportFileName}
								</code>
							</span>
						</div>
						<div className="flex items-center gap-2 shrink-0">
							<button
								type="button"
								onClick={exportNowToMcpFile}
								className="px-3 py-1.5 bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/40 dark:hover:bg-blue-900/40 text-blue-700 dark:text-blue-300 text-xs font-semibold rounded-lg transition-all cursor-pointer flex items-center gap-1.5"
							>
								<FileJson size={13} />
								Export Now
							</button>
							<button
								type="button"
								onClick={clearMcpExportFile}
								className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 dark:bg-gray-700 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-200 text-xs font-semibold rounded-lg transition-all cursor-pointer flex items-center gap-1.5"
							>
								<Unlink size={13} />
								Disconnect
							</button>
						</div>
					</div>
				) : (
					<div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
						<p className="text-[11px] text-gray-500 dark:text-gray-400">
							Not configured yet. Pick a location you'll remember (e.g.{" "}
							<span className="italic">Documents/ai-bookmarks-data.json</span>)
							— that exact path is what goes into{" "}
							<code className="bg-gray-100 dark:bg-gray-900 px-1 py-0.5 rounded">
								BOOKMARKS_DATA_PATH
							</code>{" "}
							below.
						</p>
						<button
							type="button"
							onClick={pickMcpExportFile}
							className="px-3 py-1.5 bg-purple-600 hover:bg-purple-700 text-white text-xs font-semibold rounded-lg transition-all active:scale-95 cursor-pointer flex items-center gap-1.5 shrink-0"
						>
							<FolderOpen size={13} />
							Choose Export File
						</button>
					</div>
				)}

				<p className="text-[10px] text-gray-400 dark:text-gray-500 leading-relaxed">
					If exports silently stop after a browser restart, Chrome dropped write
					permission for the file — click "Export Now" once to re-authorize
					(this needs a real click; the browser won't grant it to a background
					auto-save).
				</p>
			</div>

			{/* MCP SERVER INTEGRATION CARD */}
			<div className="bg-white dark:bg-gray-800 rounded-2xl p-6 shadow-sm border border-gray-200 dark:border-gray-700 space-y-4">
				<div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
					<div>
						<h3 className="font-semibold text-lg text-gray-900 dark:text-white flex items-center gap-2">
							<Server className="text-blue-500" size={20} />
							Model Context Protocol (MCP) Server
						</h3>
						<p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
							Connect Claude Desktop, Cursor, Antigravity, or Cline directly to
							your bookmark library.
						</p>
					</div>

					{/* Format Tabs & Copy */}
					<div className="flex items-center gap-2">
						<div className="bg-gray-100 dark:bg-gray-900 p-1 rounded-xl flex items-center text-xs font-semibold">
							<button
								type="button"
								onClick={() => setMcpMode("npx")}
								className={`px-2.5 py-1 rounded-lg transition-all cursor-pointer ${
									mcpMode === "npx"
										? "bg-white dark:bg-gray-800 text-blue-600 dark:text-blue-400 shadow-xs"
										: "text-gray-500 dark:text-gray-400 hover:text-gray-700"
								}`}
							>
								NPX (Universal)
							</button>
							<button
								type="button"
								onClick={() => setMcpMode("local")}
								className={`px-2.5 py-1 rounded-lg transition-all cursor-pointer ${
									mcpMode === "local"
										? "bg-white dark:bg-gray-800 text-blue-600 dark:text-blue-400 shadow-xs"
										: "text-gray-500 dark:text-gray-400 hover:text-gray-700"
								}`}
							>
								Local Path (Node)
							</button>
						</div>

						<button
							type="button"
							onClick={async () => {
								const config =
									mcpMode === "npx"
										? {
												mcpServers: {
													"ai-bookmarks": {
														command: "npx",
														args: ["-y", "ai-bookmarks-mcp"],
													},
												},
											}
										: {
												mcpServers: {
													"ai-bookmarks": {
														command: "node",
														args: [
															"I:/01-Master_Code/Apps/AI-Bookmark-Manager/mcp-server/dist/index.js",
														],
													},
												},
											};
								await navigator.clipboard.writeText(
									JSON.stringify(config, null, 2),
								);
								setMcpCopied(true);
								setTimeout(() => setMcpCopied(false), 2500);
							}}
							className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all active:scale-95 cursor-pointer shadow-xs"
						>
							<Copy size={14} />
							{mcpCopied ? "Config Copied!" : "Copy JSON Config"}
						</button>
					</div>
				</div>

				<div className="bg-gray-50 dark:bg-gray-900/60 p-4 rounded-xl border border-gray-200 dark:border-gray-700 text-xs font-mono text-gray-700 dark:text-gray-300 space-y-2">
					<div className="flex items-center justify-between text-[11px] font-sans text-gray-500 dark:text-gray-400">
						<span>
							{mcpMode === "npx"
								? "Universal zero-setup execution via npx:"
								: "Local machine execution via direct Node.js path:"}
						</span>
						<span className="text-emerald-600 dark:text-emerald-400 font-semibold">
							✓ Auto-detects native Chrome Bookmarks on disk
						</span>
					</div>
					<pre className="overflow-x-auto p-2 bg-white dark:bg-gray-950 rounded-lg border border-gray-200 dark:border-gray-800 text-[11px] leading-relaxed">
						{mcpMode === "npx"
							? JSON.stringify(
									{
										mcpServers: {
											"ai-bookmarks": {
												command: "npx",
												args: ["-y", "ai-bookmarks-mcp"],
											},
										},
									},
									null,
									2,
								)
							: JSON.stringify(
									{
										mcpServers: {
											"ai-bookmarks": {
												command: "node",
												args: [
													"I:/01-Master_Code/Apps/AI-Bookmark-Manager/mcp-server/dist/index.js",
												],
											},
										},
									},
									null,
									2,
								)}
					</pre>
				</div>

				<div className="p-3 bg-blue-50/50 dark:bg-blue-950/20 border border-blue-200 dark:border-blue-900/30 rounded-xl text-xs text-gray-600 dark:text-gray-400 space-y-1">
					<p className="font-semibold text-blue-900 dark:text-blue-300">
						💡 Where to paste this configuration:
					</p>
					<ul className="list-disc list-inside space-y-0.5 text-[11px]">
						<li>
							<strong>Google Antigravity:</strong> Add to your user or project
							MCP settings (
							<code className="bg-white dark:bg-gray-800 px-1 py-0.5 rounded border border-gray-200 dark:border-gray-700">
								mcp_config.json
							</code>
							).
						</li>
						<li>
							<strong>Claude Desktop:</strong> Paste inside{" "}
							<code className="bg-white dark:bg-gray-800 px-1 py-0.5 rounded border border-gray-200 dark:border-gray-700">
								%APPDATA%\Claude\claude_desktop_config.json
							</code>
							.
						</li>
						<li>
							<strong>Cursor / Cline:</strong> Paste into your{" "}
							<code className="bg-white dark:bg-gray-800 px-1 py-0.5 rounded border border-gray-200 dark:border-gray-700">
								mcp.json
							</code>{" "}
							configuration.
						</li>
					</ul>
				</div>
			</div>

			{/* MODEL DOWNLOAD MODAL */}
			{showDownloadModal && (
				<div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
					<div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl max-w-md w-full p-6 shadow-xl space-y-4 animate-fade-in">
						<div className="flex items-center gap-3">
							<div className="w-10 h-10 rounded-xl bg-purple-100 dark:bg-purple-950/50 flex items-center justify-center text-purple-600">
								<Cpu size={22} />
							</div>
							<div>
								<h3 className="font-bold text-base dark:text-white">
									Local Embedding Model Manager
								</h3>
								<p className="text-xs text-gray-500">
									all-MiniLM-L6-v2 ONNX Model (~23 MB)
								</p>
							</div>
						</div>

						<div className="space-y-2 text-xs text-gray-600 dark:text-gray-300 bg-gray-50 dark:bg-gray-800/50 p-3.5 rounded-xl border border-gray-200 dark:border-gray-700">
							<div className="flex justify-between">
								<span className="text-gray-400">Target Cache:</span>
								<span className="font-mono">
									Browser IndexedDB / CacheStorage
								</span>
							</div>
							<div className="flex justify-between">
								<span className="text-gray-400">Download Size:</span>
								<span className="font-semibold">22.8 MB</span>
							</div>
							<div className="flex justify-between">
								<span className="text-gray-400">Offline Inference:</span>
								<span className="text-emerald-600 font-semibold">
									100% Private & Local
								</span>
							</div>
						</div>

						{isDownloadingModel && (
							<div className="space-y-1.5">
								<div className="flex justify-between text-xs">
									<span className="text-gray-500">Downloading weights...</span>
									<span className="font-mono font-semibold dark:text-white">
										{downloadProgress}%
									</span>
								</div>
								<div className="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2 overflow-hidden">
									<div
										className="bg-purple-600 h-2 transition-all duration-300"
										style={{ width: `${downloadProgress}%` }}
									/>
								</div>
							</div>
						)}

						<div className="flex justify-end gap-2 pt-2">
							<button
								type="button"
								disabled={isDownloadingModel}
								onClick={() => setShowDownloadModal(false)}
								className="px-4 py-2 text-xs font-semibold text-gray-500 hover:text-gray-700 dark:text-gray-400 cursor-pointer"
							>
								Close
							</button>
							<button
								type="button"
								disabled={isDownloadingModel}
								onClick={handleDownloadLocalModel}
								className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white text-xs font-semibold rounded-xl transition-all active:scale-95 flex items-center gap-1.5 cursor-pointer shadow-sm disabled:opacity-60"
							>
								<Download size={14} />
								{isDownloadingModel
									? "Downloading..."
									: settings.localModelDownloaded
										? "Re-verify Model"
										: "Start Download"}
							</button>
						</div>
					</div>
				</div>
			)}

			{/* FOOTER ACTIONS */}
			<div className="flex items-center justify-between bg-white dark:bg-gray-800 rounded-2xl p-6 shadow-sm border border-gray-200 dark:border-gray-700">
				<div>
					<h3 className="font-semibold dark:text-white flex items-center gap-1">
						Appearance Profile
					</h3>
					<p className="text-sm text-gray-500">
						Toggle dark mode override globally
					</p>
				</div>
				<div className="flex items-center gap-4">
					<button
						type="button"
						onClick={() =>
							setSettings({ ...settings, darkMode: !settings.darkMode })
						}
						className={`w-12 h-6 rounded-full transition-colors flex items-center ${settings.darkMode ? "bg-blue-600" : "bg-gray-300"} px-1`}
					>
						<div
							className={`w-4 h-4 rounded-full bg-white transition-transform ${settings.darkMode ? "translate-x-6" : "translate-x-0"}`}
						/>
					</button>

					<button
						type="button"
						onClick={handleSave}
						className="bg-blue-600 hover:bg-blue-700 text-white px-6 py-2.5 rounded-xl font-medium transition-all shadow-sm active:scale-95 flex items-center gap-2"
					>
						{localSaving ? "Settings Applied!" : "Apply Parameters"}
					</button>
				</div>
			</div>
		</div>
	);
}
