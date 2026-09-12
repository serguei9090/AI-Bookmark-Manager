# Additional Channels & Distribution Pack

## 1. DevHunt Submission
- **Name**: AI Bookmark Manager
- **Tagline**: Local-first Chrome bookmark organizer with built-in MCP server
- **Description**: An open-source Chrome extension that tags, summarizes, and sorts bookmarks into native folders using Gemini, OpenAI, or local Ollama/LM Studio models, syncing across machines via Chrome sync without cloud lock-in.
- **Link**: https://github.com/serguei9090/AI-Bookmark-Manager

---

## 2. Peerlist Spotlight
- **Headline**: Built an AI Bookmark Manager with Native Chrome Sync & MCP Server
- **Summary**: Solved messy browser bookmarks with a local-first service worker that auto-sorts bookmarks from a staging folder (`ToSort`) into categorized Chrome folders. Features cross-device sync via Chrome's native account sync and an MCP server for AI coding assistants.

---

## 3. Awesome-Lists Submissions
### `awesome-mcp-servers` Pull Request:
```markdown
- [ai-bookmarks-mcp](https://github.com/serguei9090/AI-Bookmark-Manager) - Expose your Chrome bookmarks (search over AI summaries and tags) to Claude Desktop, Cursor, and Antigravity.
```

### `awesome-chrome-extensions` Pull Request:
```markdown
- [AI Bookmark Manager](https://github.com/serguei9090/AI-Bookmark-Manager) - Intelligent bookmark organizer that summarizes, tags, and categorizes bookmarks using local or cloud LLMs.
```

---

## 4. Twitter / X Announcement Thread

**Tweet 1:**
I built AI Bookmark Manager — a local-first Chrome extension that automatically organizes your bookmarks using AI, without any proprietary cloud or subscription.

Here is how it works under the hood 🧵👇

**Tweet 2:**
1/ Staging Pipeline (`ToSort`)
Star any bookmark into "ToSort". The background service worker automatically analyzes the page, extracts tags, writes a concise summary, and files it into the right category folder.

**Tweet 3:**
2/ Native Chrome Sync (Zero Cloud Lock-in)
Instead of forcing you onto a hosted database, it chunks metadata into a managed `.ai_bookmark_metadata` folder. Chrome syncs it across all your computers for free.

**Tweet 4:**
3/ Built-in MCP Server
Your bookmarks are now accessible to your AI coding agents. Run `npx -y ai-bookmarks-mcp` to let Claude Desktop or Cursor search and reference your bookmarks offline directly from disk.

Check it out on GitHub (100% open-source under MIT):
https://github.com/serguei9090/AI-Bookmark-Manager
