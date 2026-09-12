import { lazy, Suspense, useEffect, useState } from "react";
import { Sidebar } from "./components/Sidebar";
import { SimplePopupView } from "./components/SimplePopupView";
import { ToastContainer } from "./components/ToastContainer";
import { AppProvider } from "./store";

// Lazy-loaded: the popup never renders these, so they must not be in its
// initial bundle. Without this, opening the popup pays the parse/eval cost
// of the entire dashboard (~6700 lines across these six files) every time.
const BookmarksView = lazy(() =>
	import("./components/BookmarksView").then((m) => ({
		default: m.BookmarksView,
	})),
);
const CategoriesView = lazy(() =>
	import("./components/CategoriesView").then((m) => ({
		default: m.CategoriesView,
	})),
);
const HistoryView = lazy(() =>
	import("./components/HistoryView").then((m) => ({
		default: m.HistoryView,
	})),
);
const OrganizeView = lazy(() =>
	import("./components/OrganizeView").then((m) => ({
		default: m.OrganizeView,
	})),
);
const SettingsView = lazy(() =>
	import("./components/SettingsView").then((m) => ({
		default: m.SettingsView,
	})),
);
const ToolsView = lazy(() =>
	import("./components/ToolsView").then((m) => ({ default: m.ToolsView })),
);

// Detect if running inside a real Chrome extension popup
const isActualExtensionPopup =
	typeof window !== "undefined" &&
	typeof chrome !== "undefined" &&
	chrome.runtime?.id &&
	(new URLSearchParams(window.location.search).get("popup") === "true" ||
		window.innerWidth < 500);

function AppLayout() {
	const [activeTab, setActiveTab] = useState(() => {
		const validTabs = [
			"bookmarks",
			"organize",
			"categories",
			"tools",
			"history",
			"settings",
		];
		if (typeof window !== "undefined") {
			const paramTab = new URLSearchParams(window.location.search).get("tab");
			if (paramTab && validTabs.includes(paramTab)) return paramTab;
		}
		return "bookmarks";
	});

	useEffect(() => {
		if (isActualExtensionPopup) {
			document.documentElement.style.width = "430px";
			document.documentElement.style.height = "600px";
			document.body.style.width = "430px";
			document.body.style.height = "600px";
			document.body.style.overflow = "hidden";
		}
	}, []);

	if (isActualExtensionPopup) {
		return (
			<div className="w-[430px] h-[600px] bg-white dark:bg-gray-900 flex flex-col overflow-hidden p-4 relative">
				<SimplePopupView />
				<ToastContainer />
			</div>
		);
	}

	return (
		<div className="min-h-screen bg-slate-50 dark:bg-[#0b0f19] text-slate-900 dark:text-slate-100 flex flex-col transition-colors duration-200 relative">
			{/* CORE WORKSPACE PANEL */}
			<div className="flex-1 flex overflow-hidden">
				<Sidebar activeTab={activeTab} setActiveTab={setActiveTab} />
				<main className="flex-1 overflow-y-auto px-6 py-8 md:px-10 bg-slate-50 dark:bg-[#0b0f19]">
					<Suspense fallback={null}>
						{activeTab === "bookmarks" && <BookmarksView />}
						{activeTab === "organize" && <OrganizeView />}
						{activeTab === "categories" && <CategoriesView />}
						{activeTab === "tools" && <ToolsView />}
						{activeTab === "history" && <HistoryView />}
						{activeTab === "settings" && <SettingsView />}
					</Suspense>
				</main>
			</div>
			<ToastContainer />
		</div>
	);
}

export default function App() {
	return (
		<AppProvider>
			<AppLayout />
		</AppProvider>
	);
}
