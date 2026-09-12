# Hacker News (Show HN) Submission

## Post Title:
`Show HN: AI Bookmark Manager – Local-first Chrome organizer with MCP server`

## URL:
`https://github.com/serguei9090/AI-Bookmark-Manager`

---

## Maker First Comment (by author):

Hey HN,

I built AI Bookmark Manager because my Chrome bookmarks were perpetually cluttered with hundreds of unsorted links, and I didn't want to subscribe to proprietary cloud services that lock away my data.

Here is what it does differently:

1. **Local-First Staging (`ToSort` -> AI Pipeline)**: You star bookmarks into a single monitored folder (`ToSort`). In the background, a Manifest V3 service worker fetches the page, summarizes it, extracts tags, and sorts it into your real Chrome category folders using your chosen model (Ollama, LM Studio, Gemini, or OpenAI).

2. **Cross-Device Sync Without a Cloud**: Instead of running a hosted database, it serializes and chunks metadata into a managed `.ai_bookmark_metadata` folder. Chrome's built-in Google account sync handles cross-machine propagation for free. If you uninstall the extension, your folders and bookmarks stay intact in Chrome.

3. **Model Context Protocol (MCP) Server**: A companion CLI (`ai-bookmarks-mcp`) allows Claude Desktop, Cursor, or Antigravity to query and search your bookmarks offline directly from disk without opening Chrome.

The project is completely open source under MIT. Would love feedback on the architecture, shadow sync design, and MCP tooling.

GitHub: https://github.com/serguei9090/AI-Bookmark-Manager
