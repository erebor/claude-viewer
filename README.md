# Claude Code Viewer

Watch a Claude Code session live in your browser. One person (the "driver") uses Claude Code normally. Everyone else opens a URL and sees the full conversation — prompts, responses, tool calls — rendered with proper formatting in real time. Viewers can chat alongside the session and share images.

## Quick Start

```bash
npm install
node server.js
```

Open `http://localhost:3200` in your browser.

## How It Works

The relay server reads the JSONL transcript files that Claude Code writes to `~/.claude/projects/` and pushes updates to connected browsers over WebSocket. It polls the file every 1.5 seconds, or responds instantly if you configure [Claude Code hooks](#hooks).

```
Claude Code ──writes──> transcript.jsonl
                              │
                        Relay Server ──WebSocket──> Browser(s)
                              │
                        serves web UI
                        relays viewer chat
                        stores shared images
```

## Usage

```bash
# Auto-detect the most recently active CLI/IDE session
node server.js

# List available sessions
node server.js --list                       # all sessions (CLI + Desktop)
node server.js --list projects              # CLI/IDE projects only
node server.js --list desktop               # Desktop app sessions only

# Target a specific CLI/IDE project (fuzzy match on directory name)
node server.js --project my-app

# Claude Desktop app sessions (Code or Cowork)
node server.js --desktop                    # most recent desktop session
node server.js --desktop "car wash"         # fuzzy match on session title

# Explicit transcript file
node server.js --transcript ~/.claude/projects/-Users-me-src-my-app/SESSION-ID.jsonl

# Limit how much history new viewers receive
node server.js --scrollback 50

# Custom port
node server.js --port 8080
```

The `--project` flag does case-insensitive fuzzy matching against project directory names. The `--desktop` flag searches Claude Desktop's Code and Cowork sessions by title (labeled `[Code]` or `[Cowork]` in listings). If either can't find a match, they list what's available.

Auto-detect (no flags) only looks at CLI/IDE sessions — Desktop sessions require the explicit `--desktop` flag, since they may contain personal conversations you didn't intend to share.

## Sharing with Teammates

Viewers need to reach the driver's machine. Two options:

### Tailscale (recommended)

Everyone installs [Tailscale](https://tailscale.com/download/mac), signs in, and joins the same tailnet. Then viewers open:

```
http://<driver-tailscale-hostname>:3200
```

See the in-app setup guide at `/help` for detailed instructions.

### ngrok (no install for viewers)

The driver runs:

```bash
ngrok http 3200
```

Share the generated URL. Viewers open it in any browser — no install needed.

## Features

- **Live transcript** — user prompts, assistant responses (with full markdown + syntax highlighting), tool calls (collapsible), tool results
- **Viewer chat** — text messages with per-viewer colors, interleaved with the transcript
- **Image sharing** — drag-and-drop or paste images into chat
- **Viewer presence** — see who's connected (click the viewer count in the header)
- **Copy button** — hover over any message to copy its content
- **Auto-scroll** — follows new messages, pauses when you scroll up, "New messages" pill to jump back
- **Scrollback limit** — `--scrollback N` to cap initial history for large sessions

## Hooks

For near-instant updates (instead of 1.5s polling), add this to your Claude Code settings (`~/.claude/settings.json`):

```json
{
  "hooks": {
    "UserPromptSubmit": [{
      "hooks": [{ "type": "http", "url": "http://localhost:3200/api/hook", "timeout": 5 }]
    }],
    "PostToolUse": [{
      "hooks": [{ "type": "http", "url": "http://localhost:3200/api/hook", "timeout": 5 }]
    }],
    "Stop": [{
      "hooks": [{ "type": "http", "url": "http://localhost:3200/api/hook", "timeout": 5 }]
    }]
  }
}
```

The server works fine without hooks — they're an optimization, not a requirement.

## Project Structure

```
claude-viewer/
├── server.js              # Relay server (Node.js)
├── package.json           # Single dependency: ws
├── public/
│   ├── index.html         # Web viewer (self-contained SPA)
│   └── help.html          # Tailscale/ngrok setup guide
└── shared-claude-viewer-spec.md  # Full project spec
```
