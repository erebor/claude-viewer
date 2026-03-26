# Shared Claude Code Viewer — Project Spec

## What This Is

An app that lets teammates watch a Claude Code session live in their browser and chat alongside it. One person (the "driver") uses Claude Code normally on their Mac. Everyone else opens a URL and sees the full conversation — prompts, responses, tool calls, results — rendered with proper formatting in real time. Viewers can comment via an inline chat and share images.

**This is NOT an API client.** It doesn't call the Anthropic API. It reads the conversation data that Claude Code already writes to disk and relays it to browsers over WebSocket.

## Architecture

```
┌─────────────┐                    ┌──────────────┐    WebSocket    ┌─────────────┐
│ Claude Code  │  writes to disk   │ Relay Server │ ◄────────────→ │  Browser(s) │
│ (driver's    │ ───────────────→  │ (same Mac)   │                │  (viewers)  │
│  Mac)        │  transcript.jsonl │  Port 3200   │                │             │
└─────────────┘                    └──────────────┘                └─────────────┘
                                          │
                                   serves web UI
                                   watches transcript
                                   pushes updates
                                   relays viewer chat
                                   stores uploaded images
```

There are three components:

1. **Relay server** — Node.js process that watches the transcript file, pushes updates via WebSocket, and relays viewer chat messages
2. **Web viewer** — Single-page app served by the relay server, renders the conversation with inline viewer chat
3. **Setup guide** — In-app help page (`/help`) with Tailscale installation and connection instructions

Claude Code hooks are used as a **notification mechanism** to tell the relay "something new happened, go read the transcript." This is more reliable than pure file-watching alone.

## The Transcript File (Data Source)

Claude Code writes conversations to JSONL files at:
```
~/.claude/projects/<project-path-slug>/<session-uuid>.jsonl
```

Each line is a JSON object. The entry types we care about:

### Entry Types

| `type` | What it is | Key fields |
|--------|-----------|------------|
| `user` | User prompt or tool result | `message.role`, `message.content` |
| `assistant` | Claude's response (text and/or tool calls) | `message.role`, `message.content` |
| `progress` | Streaming/hook progress events | `data`, `toolUseID` |
| `queue-operation` | Internal session lifecycle | `operation` (enqueue/dequeue) |

### Message Content Structure

Both `user` and `assistant` entries have `message.content` which is an **array of content blocks**:

**User messages** contain either:
- `{ "type": "text", "text": "the user's prompt" }` — a user prompt
- `{ "type": "tool_result", "tool_use_id": "...", "content": "..." }` — result of a tool call

**Assistant messages** contain either:
- `{ "type": "text", "text": "Claude's response text" }` — Claude's written response (markdown)
- `{ "type": "tool_use", "id": "...", "name": "Read", "input": { "file_path": "/path" } }` — a tool call

**In practice, a single assistant message often contains multiple blocks** — some text, then a tool call, then more text, then another tool call. The viewer needs to render these in order.

### Other Useful Fields on Every Entry

| Field | Example | Use |
|-------|---------|-----|
| `uuid` | `"54029fa1-..."` | Unique ID for deduplication |
| `timestamp` | `"2026-03-17T16:36:17.286Z"` | Display timestamps |
| `sessionId` | `"28055424-..."` | Identify the session |
| `type` | `"user"` / `"assistant"` | Message attribution |
| `parentUuid` | `"abc..."` or `null` | Conversation threading |
| `isSidechain` | `false` | Whether this is a subagent conversation |

### Entries to Ignore

- `queue-operation` — internal lifecycle, skip
- `file-history-snapshot` — file state tracking, skip
- `custom-title` — session title updates, could use for display but not essential
- `last-prompt` — internal, skip
- `progress` entries where `data.type == "hook_progress"` — just noise

## Component 1: Relay Server

**Language:** Node.js (TypeScript optional, plain JS is fine for POC)

### What It Does

1. **Starts up** and serves the web viewer on a configurable port (default 3200)
2. **Finds a session** via `--project` (fuzzy match on CLI projects), `--desktop` (Claude Desktop Code mode sessions by title), `--transcript` (explicit path), or auto-detect (most recently modified session across both CLI and Desktop)
3. **Reads the JSONL file** from the beginning, parses all existing entries, holds them in memory
4. **Polls the file** for new lines appended (every 200ms), or responds instantly to hook notifications via `POST /api/hook`
5. **Pushes updates** to connected WebSocket clients whenever new entries appear
6. **On new WebSocket connection**, sends conversation history (optionally limited by `--scrollback`)
7. **Relays viewer chat** — viewers can send text messages and images that are broadcast to all connected clients
8. **Tracks viewer presence** — maintains a list of connected viewers with names and colors, broadcast on join/leave/rename
9. **Handles image uploads** — viewers can upload images via `POST /api/upload`, stored in `.tmp-images/` (cleaned on restart)

### CLI Interface

```bash
# Auto-detect most recent CLI/IDE session
node server.js

# List available sessions
node server.js --list                       # all sessions (CLI + Desktop)
node server.js --list projects              # CLI/IDE projects only
node server.js --list desktop               # Desktop app sessions only

# Fuzzy match a CLI project by name (case-insensitive, matches path fragments)
node server.js --project ProjectA
node server.js --project "my-app"

# Claude Desktop app sessions (Code or Cowork)
node server.js --desktop                    # most recent desktop session
node server.js --desktop "car wash"         # fuzzy match on session title

# Specific session file
node server.js --transcript ~/.claude/projects/-Users-rew-Documents-Clawdocs-HQ/28055424-c736-4ffc-be35-a3904d63fe44.jsonl

# Limit initial history sent to new viewers
node server.js --scrollback 50

# Custom port
node server.js --port 3200

# Show help
node server.js --help
```

The `--project` flag does fuzzy matching against decoded project directory slugs. The `--desktop` flag searches Claude Desktop's Code and Cowork sessions by title (labeled `[Code]` or `[Cowork]` in listings). If either can't find a match, they list what's available.

**Privacy note:** Auto-detect (no flags) only looks at CLI/IDE sessions. Desktop sessions require the explicit `--desktop` flag, since they may contain personal conversations not intended for sharing.

### API / WebSocket Protocol

**HTTP:**
- `GET /` — serves the web viewer
- `GET /help` — serves the Tailscale/ngrok setup guide
- `GET /api/status` — returns `{ sessionId, entryCount, lastTimestamp, connected: true }`
- `POST /api/hook` — hook notification endpoint; triggers immediate transcript re-read
- `POST /api/upload` — image upload; accepts raw image body with Content-Type header; returns `{ url, filename }`
- `GET /api/images/<filename>` — serves uploaded images from `.tmp-images/`

**WebSocket (`ws://host:3200/ws`):**
- On connect: server sends `{ type: "history", entries: [...], chatMessages: [...], assignedColor: "#..." }`
- On new transcript entry: server sends `{ type: "update", entry: {...} }`
- On viewer chat: server sends `{ type: "chat", message: { name, text, color, imageUrl?, timestamp, id } }`
- On viewer join/leave/rename: server sends `{ type: "viewers", viewers: [{ id, name, color }, ...] }`
- Client can send `{ type: "chat", name, text, color, imageUrl? }` — post a chat message
- Client can send `{ type: "set-name", name }` — update display name in viewer list

### Transcript Parsing Logic

```
For each line in the JSONL file:
  1. Parse JSON
  2. If type is "user" or "assistant":
     - Extract message.content blocks
     - For each content block:
       - "text" block → store as text message
       - "tool_use" block → store as tool call (name, input)
       - "tool_result" block → store as tool result (content, tool_use_id to link back)
     - Assign uuid, timestamp, type for the entry
  3. If type is anything else → skip
  4. Deduplicate by uuid (in case of re-reads)
```

### Hook Integration (Optional Enhancement)

For lower latency, configure Claude Code hooks to notify the relay when something happens. The relay can also work without hooks (just polling the file), but hooks make updates near-instant.

**Hook config** (add to `~/.claude/settings.json` or `.claude/settings.json`):

```json
{
  "hooks": {
    "UserPromptSubmit": [{
      "hooks": [{
        "type": "http",
        "url": "http://localhost:3200/api/hook",
        "timeout": 5
      }]
    }],
    "PostToolUse": [{
      "hooks": [{
        "type": "http",
        "url": "http://localhost:3200/api/hook",
        "timeout": 5
      }]
    }],
    "Stop": [{
      "hooks": [{
        "type": "http",
        "url": "http://localhost:3200/api/hook",
        "timeout": 5
      }]
    }]
  }
}
```

When the relay receives a POST to `/api/hook`, it immediately re-reads the transcript file for new lines. This replaces polling.

**Important:** The relay MUST work without hooks too (fall back to file watching / polling every 1-2 seconds). Hooks are an optimization, not a requirement.

## Component 2: Web Viewer

A single-page web app served by the relay server. Single HTML file with inline CSS and JS, no build step.

### What It Renders

The viewer displays a scrolling conversation with clear visual distinction between:

1. **User prompts** — the text the driver typed
   - Right-aligned blue bubble
   - Show timestamp
   - Copy button on hover
   - System messages (containing `<system-reminder>`) are filtered out

2. **Assistant text responses** — Claude's written output
   - Rendered as **markdown** (headings, bold, lists, code blocks with syntax highlighting, tables, blockquotes)
   - Left-aligned white bubble
   - Copy button on hover

3. **Tool calls** — when Claude uses a tool (Read, Edit, Bash, etc.)
   - Collapsible block: tool name + smart input summary (e.g., "Read `/path/to/file.md`", "Bash `git status`")
   - Collapsed by default
   - Copy button on the header
   - Tool results render inside the same collapsible block, linked by `tool_use_id`
   - Long results truncated to 20 lines with "Show all N lines" expand

4. **Viewer chat messages** — comments from connected viewers
   - Colored bubbles (each viewer gets a unique color)
   - Sender name displayed above message
   - Images displayed inline
   - Interleaved chronologically with transcript entries

### Visual Design

- Clean, readable, light theme
- Monospace font for code, proportional for prose
- Auto-scroll to bottom as new messages arrive (with "New messages" pill if user scrolls up)
- Header bar with: app title, setup guide link, message count, viewer count (clickable dropdown showing names + colors), connection status dot
- Chat input bar at bottom with: name field, color picker, message input, send button

### Key Behaviors

- **Auto-scroll**: Scroll to bottom on new content, unless the viewer has scrolled up. "New messages" pill to jump back down.
- **Copy button**: Every bubble (user, assistant, chat, tool header) has a clipboard icon on hover.
- **Responsive**: Works on phone screens.
- **Viewer presence**: Header shows count of connected viewers; click to see names and color dots. Updates in real time on join/leave/rename.
- **Image sharing**: Viewers can drag-and-drop or paste images into the chat bar. Images upload to the server and display inline for all viewers.
- **Persistent identity**: Viewer name and color choice saved in localStorage across sessions.

### Markdown Rendering

CDN-hosted libraries (no build step):
- `marked` for markdown → HTML
- `highlight.js` for syntax highlighting in code blocks
- CSS for tables, lists, blockquotes

### Tech Stack

- Single `index.html` file with `<style>` and `<script>` tags
- Vanilla JS (no framework)
- WebSocket via native browser API
- `marked` + `highlight.js` from CDN
- No build step, no npm for the frontend

## File Structure

```
claude-viewer/
├── server.js          # Relay server (Node.js)
├── package.json       # Dependencies: ws
├── .gitignore         # Ignores node_modules/ and .tmp-images/
├── .tmp-images/       # Ephemeral uploaded images (created at runtime, cleaned on restart)
├── public/
│   ├── index.html     # Web viewer (self-contained SPA)
│   └── help.html      # Tailscale/ngrok setup guide
└── shared-claude-viewer-spec.md  # This file
```

## Dependencies

**Server (npm):**
- `ws` — WebSocket server for Node.js

**Frontend (CDN, no install):**
- `marked` — markdown rendering
- `highlight.js` — code syntax highlighting

That's it. Single npm dependency.

## How to Run (End User Experience)

### Driver

```bash
# Start the relay — auto-detects the most recent session
cd claude-viewer
node server.js

# Or target a specific project
node server.js --project ProjectA

# Or limit how much history new viewers get
node server.js --project ProjectA --scrollback 50
```

Then use Claude Code normally in another terminal. The relay picks up new transcript entries via polling (1.5s) or instantly if hooks are configured.

### Viewers

**Option A: Tailscale (preferred)** — see the in-app setup guide at `/help`

All machines have Tailscale installed (one-time setup). Viewers open:
```
http://<driver-tailscale-hostname>:3200
```
Private network, no public exposure, stable hostname. The `/help` page has step-by-step Tailscale installation and connection instructions for both driver and viewers.

**Option B: ngrok (zero-install for viewers)**

If viewers don't have Tailscale, the driver can run ngrok to create a temporary public URL:
```bash
ngrok http 3200
```
This gives a URL like `https://abc123.ngrok.app` that anyone can open — no install needed. Downsides: URL changes each restart (unless you pay for a fixed subdomain), and the URL is publicly accessible.

Either way, viewers open a URL, see the full conversation, can scroll back, copy text, chat, and share images.

## Feature Status

### Implemented
- [x] Relay server that reads transcript JSONL and pushes to WebSocket
- [x] Web viewer that renders user/assistant/tool messages with markdown + syntax highlighting
- [x] Auto-detect active session OR accept explicit path
- [x] Fuzzy project matching (`--project` flag with decoded slug matching)
- [x] Claude Desktop session support (`--desktop` flag with title matching, labels Code vs Cowork)
- [x] Session listing (`--list` flag to browse available projects and desktop sessions)
- [x] File polling (1.5s) with optional hook notification for instant updates
- [x] Auto-scroll with "New messages" pill
- [x] Collapsible tool calls with smart input summaries
- [x] Copy button on all entry types (user, assistant, tool, chat)
- [x] Connection status indicator (green/red dot)
- [x] Viewer chat — text messages with per-viewer colors
- [x] Viewer presence — live count + dropdown list of connected viewers with names and colors
- [x] Viewer identity — name and color picker, persisted in localStorage
- [x] Image sharing — drag-and-drop or paste images into chat, uploaded to server, displayed inline
- [x] Scrollback limit (`--scrollback` flag to cap initial history for new viewers)
- [x] Setup guide (`/help` page) with Tailscale and ngrok instructions
- [x] System message filtering (`<system-reminder>` content hidden)
- [x] Sidechain filtering (`isSidechain: true` entries excluded)
- [x] Responsive layout (works on phone screens)
- [x] Image cleanup on server restart (`.tmp-images/` cleared)

### Not Yet Implemented (Future)
- Authentication (Tailscale provides network-level access control for now)
- Suggest-a-prompt feature for viewers
- Multi-session browser / session picker in the UI
- Hosted/cloud deployment
- Streaming partial responses (we get complete entries, not token-by-token)
- Subagent/sidechain conversation threading (currently filtered out)
- Editing/sending prompts from the viewer
- Dark theme toggle

## Testing

1. Start the relay server (`node server.js`)
2. Open the viewer in a browser (`http://localhost:3200`)
3. Start a Claude Code session in the monitored project
4. Type a prompt — it should appear in the viewer within 1-2 seconds
5. Claude responds — response appears with markdown rendering and syntax highlighting
6. Claude uses a tool — tool call appears as a collapsible block with input summary
7. Scroll up — auto-scroll pauses, "New messages" pill appears
8. Open on a second device over Tailscale — full history loads, then live updates
9. Set your name in the chat bar — viewer list in header updates
10. Type a chat message — appears for all viewers in colored bubble
11. Drag an image onto the chat bar — uploads and displays inline for all viewers
12. Hover over any message — copy button appears

## Notes for the Builder

- The transcript JSONL file only grows (append-only) during a session. You don't need to handle deletions or rewrites mid-session.
- `isSidechain: true` entries are from subagent conversations — filter these out for POC to keep the view clean.
- Some user messages have `userType: "external"` (actual human) vs internal (system injections like `<system-reminder>`). You may want to filter or dim system messages.
- Tool results can be very long (e.g., full file contents from a `Read`). Truncate to ~20 lines with expand/collapse.
- The `progress` type entries are streaming updates — skip them for POC. They'd be needed for true real-time streaming display but add complexity.
- `content` in user messages can be a simple string OR an array of content blocks. Handle both.
