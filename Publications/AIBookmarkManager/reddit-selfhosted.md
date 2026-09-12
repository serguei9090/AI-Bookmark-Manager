# Reddit (r/selfhosted & r/LocalLLaMA)

## Title:
AI Bookmark Manager – Local-first Chrome organizer with Ollama/LM Studio support, Chrome sync, and built-in MCP server

## Post Body:

Hey everyone,

I built an open-source, local-first Chrome extension and management workspace that eliminates bookmark clutter without uploading your data to third-party cloud servers.

### Key Points for Self-Hosters & Local AI Users:

1. **Local LLM Support (Ollama & LM Studio)**:
   - You can point the extension directly to your local endpoint (`http://localhost:11434/v1` or `http://localhost:1234/v1`).
   - All summarization, tag generation, and auto-sorting run on your local hardware. No telemetry, no cloud analytics.

2. **Cross-Device Sync Without a Third-Party Cloud**:
   - Rather than requiring an account on an external database, it serializes metadata into a managed `.ai_bookmark_metadata` folder in Chrome.
   - Chrome's native account sync handles multi-machine synchronization automatically.
   - If you ever uninstall the extension, your bookmarks and folder tree remain completely intact in Chrome.

3. **Built-in Model Context Protocol (MCP) Server**:
   - Includes a companion CLI (`npx -y ai-bookmarks-mcp`) that exposes your bookmark library directly to Claude Desktop, Cursor, or local agents via stdio.
   - Reads the native Chrome bookmark file on disk, so it works even when Chrome is closed.

4. **Link Health & Deduplication**:
   - Integrated dead-link detector that checks HTTP status codes in the background and flags 404s/timeouts.
   - URL deduplicator that identifies exact and query-parameter duplicates.

Source code (MIT): https://github.com/serguei9090/AI-Bookmark-Manager
NPM Package: https://www.npmjs.com/package/ai-bookmarks-mcp

Happy to answer any questions about the shadow-folder sync engine or the MCP implementation!
