# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.5] - 2026-09-12

### Added
- **Proactive Folder & Category Blueprint Initialization**: Automatically ensures the `ToSort` staging folder exists on the Bookmarks Bar upon installation and startup, and pre-populates `bm_blueprint_folders` from the user's existing Chrome folder hierarchy without overwriting custom configurations.
- **Immediate Shadow Sync on Auto-Organize**: Auto-organized bookmarks immediately synchronize their AI summary, tags, and category metadata to the `.ai_bookmark_metadata` shadow folder via Chrome's native bookmark sync without waiting for the popup or dashboard to open.
- **Dedicated MCP Integration Card**: Added a clean Model Context Protocol (MCP) server integration card in the extension popup with direct navigation to MCP configuration settings.
- **Folder Tree Visual Indicators**: Added distinctive badges in the Organize view: `auto-sort` (blue) for the monitored staging folder and `sync` (purple) for the shadow metadata folder.

### Fixed
- **Shadow Folder Bookmark Rescue**: Fixed an issue where bookmarks starred via Chrome's native star dialog landed in `.ai_bookmark_metadata` (due to Chrome MRU folder selection) and were skipped; the background worker now automatically detects and rescues them to `ToSort` for immediate auto-organization.
- **Blueprint Categories Fallback**: Added a live bookmark tree fallback in the service worker when `bm_blueprint_folders` is uninitialized, ensuring bookmarks are always categorized on the first try instead of failing with 0 categories.
- **Empty Folder Highlighting & Pruning Protection**: Excluded the monitored auto-sort folder (`ToSort`) and shadow sync folder (`.ai_bookmark_metadata`) from empty folder detection, amber highlighting, and the "Prune Empty Folders" bulk deletion list.
- **Accidental Deletion Protection**: Protected the monitored auto-sort folder from accidental deletion via hover actions in the live folder tree.

### Removed
- **Local Vector Embedding Engine**: Stripped `@huggingface/transformers` and heavy ONNX WASM binaries (>23 MB), resolving Manifest V3 Content Security Policy (CSP) `'wasm-eval'` errors while preserving fast multi-term search across Title, URL, AI Summary, and AI Tags.

## [0.6.0] - 2026-09-11

### Added
- **Native Cross-Device Chrome Sync (Shadow Folder Engine)**: Synchronizes custom metadata (tags, AI summaries, promptContexts, status flags) across all user computers using Google Chrome's native account sync via a managed `.ai_bookmark_metadata` folder, with automatic background write debouncing (800ms) to respect Chrome rate limits.
- **Automatic Legacy Data Migration**: Seamlessly imports and upgrades existing `chrome.storage.local` and `localStorage` metadata upon startup without data loss or duplication.
- **Vector Embedding Service**:
  - Implemented dual-engine embeddings: **Cloud Gemini** (`text-embedding-004`, 768-dim) and **Local ONNX** (`all-MiniLM-L6-v2`, 384-dim).
  - Added an interactive **Local Embedding Model Manager** modal in Settings with target destination (`Browser Cache / IndexedDB`), download size (~22.8 MB), and progress tracking.
- **In-App Semantic Search**:
  - Upgraded the Bookmarks list search bar with an **AI Search** toggle badge.
  - Computes real-time cosine similarity rankings to find relevant bookmarks even when the title or exact tags do not match the query keywords.
- **Model Context Protocol (MCP) Server**:
  - Created standalone `@modelcontextprotocol/sdk` server in `mcp-server/` with tools: `search_bookmarks`, `list_folders`, and `get_bookmark`.
  - Added **1-Click MCP Client Config Export** in Settings for immediate integration into Claude Desktop, Cursor, Antigravity, and Cline.
  - Allows AI assistants to search and inspect bookmarks directly from disk without Chrome running.

### Fixed
- **Sync Folder UI Isolation**: Enforced exclusion of `.ai_bookmark_metadata` and its chunk nodes during bookmark tree traversal so internal sync structures never clutter user folder trees or bookmark lists.
- **Embedding Persistence**: Extended React store `updateBookmark` and initialization loops to retain vector embedding arrays across browser sessions.

## [0.5.1] - 2026-05-25

### Added
- **Frontend Utility Deduplication**: Consolidated duplicate helpers (`getFaviconUrl`, `parseDomainName`, `isExtension`, `isUrlIgnored`, `getUrlDomain`, `getRealFolderId`) into shared utility modules (`src/utils/urlUtils.ts` and `src/utils/folderUtils.ts`), reducing code redundancy and bundle size.

### Fixed
- **AI Logic Audit & Reliability Fixes**: Filtered out non-web link URLs (e.g. `chrome://`, `file://`, `javascript:`, `about:`) from automated organization, batch summarization, and manual AI requests to prevent API exceptions on system pages.
- **Background API Key Checks**: Implemented fast-fail API key checks in the background service worker matching the React foreground to return clear error responses.
- **Uncategorized Bookmark Counts**: Unified root bookmark detection across all views. Integrated Chrome folder IDs (`"1"`, `"2"`, `"3"`) and custom monitored folders (`ToSort`) into workspace headers and move dropdown lists in `OrganizeView.tsx` to fix incorrect zero counts under extension mode.

## [0.5.0] - 2026-05-24

### Added
- **Global Toast Notification System**: Added floating toast alerts for actions like bulk summarization, AI auto-organize start/success/warnings, and system notifications.
- **Persistent Background Bulk Summarization**: Hoisted bulk summarization state and async loops to global `AppContext` (`store.tsx`) so the process continues seamlessly when navigating between sidebar pages.
- **Failed Bookmark AI Processing Tracker & Badge Counter**:
  - Automatically flags bookmarks that failed AI categorization with an `aiFailed` status.
  - Implemented an extension toolbar icon badge counter to display the number of pending failed items.
  - Added list views and retry actions in Dashboard Settings, Extension Popup, and a warning banner in Simple Popup View.
- **Chrome Extension Background Service Worker Integration**: Offloaded Link Health Checker network fetches to a Manifest V3 background service worker (`background.js`) to bypass CORS and prevent client console errors.
- **Bookmarks View Scroll-to-Top**: Created a floating button on the bottom right corner of the Bookmarks list to quickly scroll back to the top of long collections.

### Changed
- **Bookmarks Statistics Refactor**: Removed the redundant "No Folder" folder count in the statistics panel, shifting layout to a clean 3-column grid.

## [0.4.2] - 2026-05-24

### Added
- **Separate Results Tabs**: Divided the Link Health Checker outcomes into three sub-tabs: **Offline / Dead**, **Unhealthy HTTP**, and **Ignored / Safe** with live counters.
- **Dynamic Card Styling**: Bookmark status cards now use color-coding: Red borders for Dead sites, Amber borders for Unhealthy status codes (e.g. 404/403/500/999), and Gray/translucent borders for Ignored links.
- **Manual Re-Check Action**: Added a minimalist refresh icon button to each card, allowing users to recheck individual links instantly (e.g., after turning on a VPN) with real-time feedback (spinning loader).
- **Workspace Maintenance Tools Tab**: Transitioned the sidebar from a single-purpose Duplicate Finder to a unified **Tools** tab.

### Fixed
- **DNS / Timeout False Positives**: Refactored connectivity checking logic to wait 1 second and retry once before declaring failure.
- **Domain Root Fallback**: If a deep subpage connection fails, the checker queries the base domain. If the domain root resolves, the bookmark is marked as "Unhealthy" (Host Reachable) instead of "Offline / Dead" to prevent accidental bulk deletes.
- **Scope Bookmark Counts**: Enhanced the scope selector dropdown to recursively compute and display the correct number of bookmarks inside each folder.
- **Stop Button Visibility**: Fixed stop audit button CSS background color to correctly render in bright red.

## [0.4.1] - 2026-05-24

### Added
- Initial Link Health Checker with CORS bypass and no-cors fallback connectivity tests.
- Support for ignoring dead bookmarks and persisting the ignore metadata state.
- MIT License configuration and initial Chrome Web Store publishing guides.
