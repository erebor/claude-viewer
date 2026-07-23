# Claude Code Viewer

Watch a Claude Code session live in your browser. One person (the "driver") uses Claude Code normally. Everyone else opens a URL and sees the full conversation — prompts, responses, tool calls — rendered with proper formatting in real time. Viewers can chat alongside the session and share images.

Also works with Claude Desktop (Code/Cowork) sessions and [GitHub Copilot CLI](#usage) sessions — the server auto-detects the transcript format.

## Quick Start

```bash
npm install
node server.js
```

Open `http://localhost:3200` in your browser.

## How It Works

The relay server reads the JSONL transcript files that Claude Code writes to `~/.claude/projects/` (or the `events.jsonl` that GitHub Copilot CLI writes to `~/.copilot/session-state/`) and pushes updates to connected browsers over WebSocket. It polls the file every 200ms, or responds instantly if you configure [Claude Code hooks](#hooks). Copilot's event stream is normalized into the same internal shape, so tool calls and results render identically.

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
node server.js --list                       # all sessions (CLI + Desktop + Copilot)
node server.js --list projects              # CLI/IDE projects only
node server.js --list desktop               # Desktop app sessions only
node server.js --list copilot               # GitHub Copilot CLI sessions only

# Target a specific CLI/IDE project (fuzzy match on directory name)
node server.js --project my-app

# Claude Desktop app sessions (Code or Cowork)
node server.js --desktop                    # most recent desktop session
node server.js --desktop "car wash"         # fuzzy match on session title

# GitHub Copilot CLI sessions
node server.js --copilot                    # most recent Copilot session
node server.js --copilot my-app             # fuzzy match on cwd or first prompt

# Explicit transcript file
node server.js --transcript ~/.claude/projects/-Users-me-src-my-app/SESSION-ID.jsonl

# Limit how much history new viewers receive
node server.js --scrollback 50

# Custom port
node server.js --port 8080

# Bind only to loopback (recommended when fronting the server with a tunnel)
node server.js --host 127.0.0.1

# Require a viewer password
node server.js -p
node server.js -p team-demo
node server.js --password-file /path/to/password
```

The `--project` flag does case-insensitive fuzzy matching against project directory names. The `--desktop` flag searches Claude Desktop's Code and Cowork sessions by title (labeled `[Code]` or `[Cowork]` in listings). The `--copilot` flag reads GitHub Copilot CLI sessions from `~/.copilot/session-state/` and fuzzy-matches on working directory or first prompt (Copilot sessions have no title). If any of these can't find a match, they list what's available.

Use `-p` or `--password` to protect the viewer. With no value, the server prints a generated secure password when it starts. With a value, that exact password is required before viewers can load the transcript, chat, or shared images. A password supplied with a value (or via `--password-file`) is **not** echoed to the console, so it stays out of your logs — only auto-generated passwords are printed. `--password-file` reads the password from a file, keeping it out of the process list and shell history.

By default the server listens on all interfaces so teammates on your LAN or tailnet can reach it directly. When you instead front the server with a public tunnel (see [ngrok](#ngrok-no-install-for-viewers) below), pass `--host 127.0.0.1` so only the tunnel — not anyone else on the local network — can reach the raw port.

Auto-detect (no flags) picks the most recently active local coding session across Claude CLI/IDE projects and GitHub Copilot CLI. Desktop sessions are excluded from auto-detect and require the explicit `--desktop` flag, since they may contain personal conversations you didn't intend to share.

## Sharing with Teammates

Viewers need to reach the driver's machine. Two options:

### Tailscale (recommended)

Everyone installs [Tailscale](https://tailscale.com/download/mac), signs in, and joins the same tailnet. Then viewers open:

```
http://<driver-tailscale-hostname>:3200
```

See the in-app setup guide at `/help` for detailed instructions.

### ngrok (no install for viewers)

First-time setup for the driver: [install ngrok](https://ngrok.com/download), then create a free account and add your authtoken by following the [ngrok setup guide](https://dashboard.ngrok.com/get-started/setup). This is a one-time step.

Then the driver runs:

```bash
# In one terminal: start the viewer bound to loopback so only the tunnel can reach it
node server.js -p --host 127.0.0.1

# In another terminal: expose it
ngrok http 3200
```

Share the generated URL. Viewers open it in any browser — no install needed.

If you start the server with `-p`, share the password separately from the URL. Use the `https://` ngrok URL (not raw `http://your-ip:3200` over a LAN) so the password stays encrypted in transit. Binding with `--host 127.0.0.1` ensures nobody else on your local network can hit the unencrypted port directly — only the ngrok tunnel can.

## Features

- **Live transcript** — user prompts, assistant responses (with full markdown + syntax highlighting), tool calls (collapsible), tool results
- **Light & dark themes** — follows your system preference, with a manual toggle in the header
- **Session label** — the header shows which project/session you're watching
- **Viewer chat** — markdown messages with per-viewer colors, interleaved with the transcript
- **Image sharing** — drag-and-drop or paste images into chat
- **Viewer presence** — see who's connected (click the viewer count in the header)
- **Copy button** — hover over any message to copy its content
- **Auto-scroll** — follows new messages, pauses when you scroll up, "New messages" pill to jump back
- **Scrollback limit** — `--scrollback N` to cap initial history for large sessions

## Hooks

For instant updates (instead of 200ms polling), add this to your Claude Code settings (`~/.claude/settings.json`):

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
