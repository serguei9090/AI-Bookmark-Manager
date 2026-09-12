---
title: I built a local-first AI Bookmark Manager with Chrome Sync and an MCP Server
published: true
tags: chrome, ai, webdev, opensource
canonical_url: https://dev.to/serguei9090/i-built-a-local-first-ai-bookmark-manager-with-chrome-sync-and-an-mcp-server
cover_image: https://raw.githubusercontent.com/serguei9090/AI-Bookmark-Manager/main/docs/assets/screenshot-01-dashboard.png
---

Most bookmark folders turn into graveyards. We hit the star icon in our browser, dump articles into "Bookmarks Bar" or a sprawling list of forgotten folders, and never look at them again.

I wanted something that solves this cleanly:
1. **Zero tedious sorting**: I star a link into a single staging folder (`ToSort`), and an AI background worker automatically analyzes the page, tags it, generates a 1–2 sentence summary, and files it into the right category folder in Chrome.
2. **Zero proprietary cloud**: No monthly subscription to a third-party server, no vendor lock-in, and no privacy exposure.
3. **Cross-device sync**: My AI tags and summaries must sync between my work laptop and desktop for free.
4. **AI Assistant Integration (MCP)**: My coding agents (Claude Desktop, Cursor, Antigravity) should be able to query my bookmarks offline when I am working on a problem.

Here is how I built **AI Bookmark Manager** and how it works under the hood.

![Demo Walkthrough](https://raw.githubusercontent.com/serguei9090/AI-Bookmark-Manager/main/docs/assets/demo.gif)

---

## 🏗 Architecture & Core Engineering

### 1. The "Ghost in Chrome" Shadow Sync Engine

Most bookmark apps force you to create an account and store data in their cloud DB. I wanted to avoid running a hosted backend altogether.

Chrome already syncs bookmarks across all your logged-in machines for free. To ride this transport mechanism, I built a shadow folder sync engine:

- All AI metadata (tags, summaries, folder prompt contexts) are serialized and chunked into ~3.8 KB slices.
- These chunks are stored inside a managed Chrome bookmark folder named `.ai_bookmark_metadata`.
- Chrome naturally syncs this folder across devices.
- On startup, the extension transparently loads and reassembles the chunked JSON.

```ts
// Chunking metadata into native bookmark nodes
export function chunkPayload(payload: SyncPayload, maxChunkSize = 3800): string[] {
  const json = JSON.stringify(payload);
  const chunks: string[] = [];
  for (let i = 0; i < json.length; i += maxChunkSize) {
    chunks.push(json.slice(i, i + maxChunkSize));
  }
  return chunks;
}
```

If you uninstall the extension tomorrow, all your categorized folders and bookmarks remain untouched in Chrome. Zero vendor lock-in.

---

### 2. The Auto-Sorting Background Pipeline

Chrome's MV3 service worker listens for bookmark creation:
1. Whenever a bookmark lands in the monitored folder (`ToSort`), `background.ts` catches it.
2. It fetches the page, passes the content to the configured model (Gemini, OpenAI, Ollama, or LM Studio), and extracts relevant tags and a summary.
3. It compares the summary against the user's category blueprint and automatically moves the bookmark to the best matching folder.
4. It immediately writes the updated metadata to the shadow sync folder.

---

### 3. Native Model Context Protocol (MCP) Server

I wanted my AI coding assistants (Claude Desktop, Cursor, Antigravity) to access my bookmarks without opening Chrome.

I built a standalone MCP server (`ai-bookmarks-mcp`) using `@modelcontextprotocol/sdk`. It auto-detects the native Chrome bookmark database on disk across Windows, macOS, and Linux, reassembles the `.ai_bookmark_metadata` shadow folder, and exposes tools:
- `search_bookmarks`: Fast multi-term search over title, URL, AI summary, and tags.
- `list_folders`: Inspect hierarchy and prompt context.
- `get_bookmark`: Retrieve full metadata for a specific bookmark.

You can connect it to any MCP client with a single line:

```json
{
  "mcpServers": {
    "ai-bookmarks": {
      "command": "npx",
      "args": ["-y", "ai-bookmarks-mcp"]
    }
  }
}
```

---

## 🛠 Tech Stack

- **Extension**: React 19, TypeScript, Tailwind CSS v4, Vite, Manifest V3 Service Worker.
- **MCP Server**: TypeScript, Node.js stdio transport, `@modelcontextprotocol/sdk`.
- **Quality & Verification**: Biome, Playwright (for automated demo recordings), FFmpeg.

---

## 📦 Try It Out

The project is completely open source under MIT:
- **GitHub**: [github.com/serguei9090/AI-Bookmark-Manager](https://github.com/serguei9090/AI-Bookmark-Manager)
- **NPM**: [npmjs.com/package/ai-bookmarks-mcp](https://www.npmjs.com/package/ai-bookmarks-mcp)

Give it a try, and let me know your thoughts or suggestions in the comments!
