# AI Bookmark Manager & Chrome Extension

[![Version](https://img.shields.io/badge/version-0.6.5-blue.svg)](package.json)
[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest_V3-success.svg)](dist/manifest.json)
[![MCP Server](https://img.shields.io/badge/MCP-ai--bookmarks--mcp-purple.svg)](https://www.npmjs.com/package/ai-bookmarks-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

An intelligent, local-first Chrome Extension and workspace that automatically categorizes, tags, and summarizes bookmarks using your own AI models (Gemini, OpenAI, Ollama, LM Studio) — with zero third-party cloud lock-in, native Chrome cross-device sync, and a built-in Model Context Protocol (MCP) server for Claude Desktop, Cursor, and Antigravity.

---

## 🎬 Demo Walkthrough

![AI Bookmark Manager Demo](https://raw.githubusercontent.com/serguei9090/AI-Bookmark-Manager/main/docs/assets/demo.gif)

> 📹 **High-Definition Video**: [Download or view the full-resolution demo MP4](https://raw.githubusercontent.com/serguei9090/AI-Bookmark-Manager/main/docs/assets/demo.mp4).

---

## 📸 Interface Preview

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/screenshot-01-dashboard.png" alt="Library Dashboard" width="100%" />
      <br />
      <b>Full Bookmark Workspace</b> (Search, filters, bulk actions)
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/screenshot-02-search.png" alt="Multi-Term Search" width="100%" />
      <br />
      <b>Multi-Term Search</b> (Title, URL, AI summary & tags)
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/screenshot-03-organize.png" alt="Reorganize Workspace" width="100%" />
      <br />
      <b>Reorganize Workspace</b> (Live Chrome folder tree, empty folder pruner)
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/screenshot-04-categories.png" alt="AI Blueprint Categories" width="100%" />
      <br />
      <b>AI Categories Blueprint</b> (Custom category prompts & rules)
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/screenshot-05-tools.png" alt="Maintenance Tools" width="100%" />
      <br />
      <b>Maintenance Tools</b> (Link health checker & duplicate cleaner)
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/screenshot-06-settings-mcp.png" alt="Settings & MCP Integration" width="100%" />
      <br />
      <b>Settings & MCP Server</b> (Model selection & 1-click MCP setup)
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/assets/screenshot-07-popup.png" alt="Extension Popup" width="55%" />
      <br />
      <b>Compact Chrome Popup View</b> (Quick access & parameters)
    </td>
  </tr>
</table>

---

## ✨ Core Highlights

- **Automatic Background Organization**: Star any bookmark into the `ToSort` staging folder. The Manifest V3 background service worker automatically parses the webpage, generates tags, writes an accurate summary, and files it into the best-matching category folder.
- **Native Cross-Device Chrome Sync**: Uses Google Chrome's built-in account sync via a managed `.ai_bookmark_metadata` shadow folder. Tags, summaries, and folder prompt contexts sync seamlessly across all your computers with zero external server costs or subscription fees.
- **Model Context Protocol (MCP) Server**: Connect your bookmarks library directly to **Claude Desktop**, **Cursor**, **Antigravity**, or **Cline** with zero configuration via `npx -y ai-bookmarks-mcp`. AI coding assistants can query, search, and reference your bookmarks offline directly from disk.
- **Private & Local-First (BYO Keys / Local LLMs)**: Full support for local models via **Ollama** and **LM Studio**, or user-provided API keys for **Google Gemini** and **OpenAI**. Your bookmark data never touches proprietary third-party servers.
- **Automated Health & Deduplication Tools**: Background link health engine automatically scans for dead or broken URLs (HTTP 404, 403, 500, timeouts), offers an ignored-sites list, and audits redundant duplicate bookmarks.
- **Live Folder Tree & Safe Empty Folder Pruning**: Real-time visualization of your Chrome folder hierarchy with badging (`auto-sort`, `sync`). Detects and prunes empty folders in bulk while safeguarding protected staging and root directories.
- **10-State Rolling Undo History**: Non-destructive operations with instant snapshot reversions—even allowing you to undo an undo.
- **Cohesive Light & Dark Themes**: Fully polished interface with midnight dark mode and modern high-contrast light mode.
- **Zero Vendor Lock-In**: Everything operates on native Chrome bookmarks and folders. If you ever uninstall the extension, your categorized bookmark hierarchy remains completely intact in Chrome.

---

## 🔌 Model Context Protocol (MCP) Setup

You can let AI assistants like **Claude Desktop**, **Cursor**, or **Google Antigravity** search and inspect your bookmarks.

Add this snippet to your assistant's MCP configuration (e.g. `mcp.json`, `claude_desktop_config.json`, or `.agents/mcp_config.json`):

```json
{
  "mcpServers": {
    "ai-bookmarks": {
      "command": "npx",
      "args": [
        "-y",
        "ai-bookmarks-mcp"
      ]
    }
  }
}
```

*The MCP server automatically detects your Chrome, Edge, or Brave bookmark databases on Windows, macOS, and Linux without requiring Chrome to be running.*

---

## 🛠 Quickstart & Local Setup

### 1. Install Dependencies

```bash
bun install
# or: npm install
```

### 2. Run Local Development Server

```bash
bun run dev
# or: npm run dev
```

Open `http://localhost:5173` to test the full dashboard and simulated extension popup.

### 3. Re-record Demo Media (Automated)

You can re-generate all screenshots, MP4 recording, and optimized GIF at any time:

```bash
bun run demo
```

---

## 📦 Build & Load Extension in Chrome

To compile the Manifest V3 Chrome Extension package:

```bash
bun run build:extension
# or: npm run build:extension
```

### Load in Chrome:

1. Navigate to `chrome://extensions`
2. Enable the **"Developer mode"** toggle in the top-right corner.
3. Click **"Load unpacked"** in the top-left corner.
4. Select the `dist/` directory inside this repository.

---

## 🗺 Roadmap & Milestones

- [x] **Phase 1: Foundation & Core Management (v0.1 – v0.4)**
  - [x] React 19 + TypeScript + Tailwind CSS workspace
  - [x] Native `chrome.bookmarks` API integration and tree navigation
  - [x] Gemini API integration for auto-summarization and auto-tagging
  - [x] 10-state rolling snapshot undo history

- [x] **Phase 2: Local AI & Health Engine (v0.5)**
  - [x] BYO-LLM support: Ollama, LM Studio, OpenAI-compatible endpoints
  - [x] Background dead-link health scanner (404, 403, 500, timeouts) with site ignore list
  - [x] Canonical URL duplicate finder and bulk deduplication
  - [x] Persistent bulk summarization loop across view navigation

- [x] **Phase 3: Native Sync & Agent Protocol (v0.6)**
  - [x] Chrome shadow folder sync (`.ai_bookmark_metadata`) for zero-cost cross-device synchronization
  - [x] Staging folder auto-organize (`ToSort`) with automatic rescue logic
  - [x] Model Context Protocol (MCP) server published to npm (`ai-bookmarks-mcp`)
  - [x] Live Chrome folder tree view with safe empty folder pruning
  - [x] Modern light & midnight dark theme engine

- [ ] **Phase 4: Future Horizons (Planned)**
  - [ ] Built-in browser AI support via Chrome's Prompt API / Nano model (zero API keys required)
  - [ ] Cross-browser support (Firefox MV3, Safari WebExtension)
  - [ ] Scheduled background link health scans with badge notifications
  - [ ] Multi-profile Chrome support for the MCP server

---

## 📄 License

Distributed under the [MIT License](LICENSE). Open-source for personal and educational use.
