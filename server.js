const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const os = require("os");

// --- CLI args ---
const args = process.argv.slice(2);
let transcriptPath = null;
let projectFilter = null;
let desktopMode = false;
let desktopFilter = null;
let copilotMode = false;
let copilotFilter = null;
let listMode = null; // "projects", "desktop", "copilot", or "all"
let port = 3200;
let host = null;
let scrollback = 0; // 0 = unlimited
let viewerPassword = null;
let viewerPasswordGenerated = false;

function generatePassword() {
  return crypto.randomBytes(18).toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--transcript" && args[i + 1]) {
    transcriptPath = args[++i];
  } else if (args[i] === "--project" && args[i + 1]) {
    projectFilter = args[++i];
  } else if (args[i] === "--desktop") {
    desktopMode = true;
    // Optional filter after --desktop
    if (args[i + 1] && !args[i + 1].startsWith("--")) {
      desktopFilter = args[++i];
    }
  } else if (args[i] === "--copilot") {
    copilotMode = true;
    // Optional filter after --copilot
    if (args[i + 1] && !args[i + 1].startsWith("--")) {
      copilotFilter = args[++i];
    }
  } else if (args[i] === "--list") {
    const next = args[i + 1];
    if (next === "desktop" || next === "projects" || next === "copilot" || next === "all") {
      listMode = args[++i];
    } else {
      listMode = "all";
    }
  } else if (args[i] === "--port" && args[i + 1]) {
    port = parseInt(args[++i], 10);
  } else if (args[i] === "--host" && args[i + 1]) {
    host = args[++i];
  } else if (args[i] === "--scrollback" && args[i + 1]) {
    scrollback = parseInt(args[++i], 10);
  } else if (args[i] === "-p" || args[i] === "--password") {
    if (args[i + 1] && !args[i + 1].startsWith("-")) {
      viewerPassword = args[++i];
    } else {
      viewerPassword = generatePassword();
      viewerPasswordGenerated = true;
    }
  } else if (args[i] === "--password-file" && args[i + 1]) {
    const passwordFile = args[++i];
    try {
      viewerPassword = fs.readFileSync(passwordFile, "utf-8").trim();
    } catch (error) {
      console.error(`Could not read viewer password file: ${error.message}`);
      process.exit(1);
    }
    if (!viewerPassword) {
      console.error("Viewer password file is empty");
      process.exit(1);
    }
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log(`Usage: node server.js [options]

Options:
  --project <name>       Find latest session for a project (fuzzy match on directory name)
                         e.g. --project ProjectA
                              --project "my-app"
  --desktop [filter]     Use a Claude Desktop app Code mode session
                         With no filter: picks the most recent desktop session
                         With a filter: fuzzy match on session title
                         e.g. --desktop
                              --desktop "humidifier"
  --copilot [filter]     Use a GitHub Copilot CLI session
                         With no filter: picks the most recent Copilot session
                         With a filter: fuzzy match on cwd or first prompt
                         e.g. --copilot
                              --copilot "my-app"
  --list [group]         List available sessions and exit
                         --list             all sessions (projects + desktop + copilot)
                         --list projects    CLI/IDE projects only
                         --list desktop     Desktop app sessions only
                         --list copilot     GitHub Copilot CLI sessions only
  --transcript <path>    Use a specific .jsonl transcript file
  --port <number>        Port to listen on (default: 3200)
  --host <address>       Address to listen on (default: all interfaces).
                         Use 127.0.0.1 to bind loopback only when fronting
                         the server with a tunnel (e.g. ngrok).
  --scrollback <number>  Only send the last N entries to new viewers (default: all)
  -p, --password [value] Require a viewer password
                         With no value: generates a secure password
                         With a value: uses that password
  --password-file <path> Read the viewer password from a file (keeps it out
                         of the process list and shell history)

Examples:
  node server.js                                    # auto-detect most recent session anywhere
  node server.js --list                             # see all available sessions
  node server.js --list desktop                     # see desktop sessions only
  node server.js --project ProjectA                 # latest session in a project matching "ProjectA"
  node server.js --desktop                          # most recent Claude Desktop session
  node server.js --desktop "car wash"               # desktop session matching title
  node server.js --copilot                          # most recent GitHub Copilot CLI session
  node server.js --copilot "my-app"                 # copilot session matching cwd/first prompt
  node server.js --scrollback 50                    # new viewers only see the last 50 messages
  node server.js -p                                 # generate a secure viewer password
  node server.js -p team-demo                       # require "team-demo" to view
  node server.js --transcript ~/.claude/projects/-Users-rew-src-ProjectA/abc123.jsonl
`);
    process.exit(0);
  }
}

// --- Find transcript ---
const claudeDir = path.join(os.homedir(), ".claude", "projects");
const desktopDirs = [
  path.join(os.homedir(), "Library", "Application Support", "Claude", "local-agent-mode-sessions"),
  path.join(os.homedir(), "Library", "Application Support", "Claude", "claude-code-sessions"),
];
// GitHub Copilot CLI stores one events.jsonl per session under here.
const copilotDir = path.join(os.homedir(), ".copilot", "session-state");

function findLatestJsonl(dir) {
  let newest = null;
  let newestTime = 0;

  function scanDir(d) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        scanDir(full);
      } else if (entry.name.endsWith(".jsonl")) {
        try {
          const stat = fs.statSync(full);
          if (stat.mtimeMs > newestTime) {
            newestTime = stat.mtimeMs;
            newest = full;
          }
        } catch {}
      }
    }
  }

  scanDir(dir);
  return newest;
}

// --- Desktop session discovery ---
function findDesktopSessions() {
  const sessions = [];

  for (const baseDir of desktopDirs) {
    if (!fs.existsSync(baseDir)) continue;

    // Walk: baseDir/<accountId>/<orgId>/
    let accountDirs;
    try {
      accountDirs = fs.readdirSync(baseDir, { withFileTypes: true }).filter(e => e.isDirectory() && e.name !== "skills-plugin");
    } catch { continue; }

    for (const acct of accountDirs) {
      const acctPath = path.join(baseDir, acct.name);
      let orgDirs;
      try {
        orgDirs = fs.readdirSync(acctPath, { withFileTypes: true }).filter(e => e.isDirectory());
      } catch { continue; }

      for (const org of orgDirs) {
        const orgPath = path.join(acctPath, org.name);
        let entries;
        try {
          entries = fs.readdirSync(orgPath);
        } catch { continue; }

        for (const name of entries) {
          // Look for local_<id>.json metadata files
          if (!name.startsWith("local_") || !name.endsWith(".json")) continue;
          const sessionId = name.replace(/^local_/, "").replace(/\.json$/, "");
          const metaPath = path.join(orgPath, name);
          const auditPath = path.join(orgPath, `local_${sessionId}`, "audit.jsonl");

          if (!fs.existsSync(auditPath)) continue;

          let meta = {};
          try {
            meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
          } catch {}

          let mtime = 0;
          try {
            mtime = fs.statSync(auditPath).mtimeMs;
          } catch {}

          // Distinguish Code vs Cowork: Cowork sessions have cwd starting with /sessions/
          const cwd = meta.cwd || "";
          const mode = cwd.startsWith("/sessions/") ? "Cowork" : "Code";

          sessions.push({
            title: meta.title || "(untitled)",
            mode,
            model: meta.model || "",
            lastActivity: meta.lastActivityAt || mtime,
            created: meta.createdAt || 0,
            auditPath,
            metaPath,
            mtime,
          });
        }
      }
    }
  }

  sessions.sort((a, b) => b.mtime - a.mtime);
  return sessions;
}

function findDesktopTranscript(filter) {
  const sessions = findDesktopSessions();

  if (sessions.length === 0) {
    console.error("No Claude Desktop sessions found.");
    console.error("Looked in:");
    for (const d of desktopDirs) console.error(`  ${d}`);
    process.exit(1);
  }

  function formatSession(s) {
    const date = new Date(s.mtime).toLocaleDateString();
    return `[${s.mode}] "${s.title}" (${date})`;
  }

  if (!filter) {
    // Return most recent
    const s = sessions[0];
    console.log(`Desktop session: ${formatSession(s)}`);
    return s.auditPath;
  }

  // Fuzzy match on title
  const lower = filter.toLowerCase();
  let match = sessions.find(s => s.title.toLowerCase().includes(lower));

  if (!match) {
    // Try matching words
    const words = lower.split(/\s+/).filter(Boolean);
    match = sessions.find(s => words.every(w => s.title.toLowerCase().includes(w)));
  }

  if (!match) {
    console.error(`No desktop session matching "${filter}"`);
    console.error("\nAvailable desktop sessions:");
    for (const s of sessions.slice(0, 10)) {
      console.error(`  ${formatSession(s)}`);
    }
    process.exit(1);
  }

  console.log(`Desktop session: ${formatSession(match)}`);
  return match.auditPath;
}

// --- Copilot session discovery ---
// Read light metadata (cwd, first user prompt) from a Copilot events.jsonl
// without loading the whole file into the entry list.
function readCopilotMeta(eventsPath) {
  const meta = { cwd: "", firstPrompt: "", startTime: 0 };
  let raw;
  try {
    raw = fs.readFileSync(eventsPath, "utf-8");
  } catch {
    return meta;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const d = obj.data || {};
    if (obj.type === "session.start") {
      meta.cwd = d.context?.cwd || meta.cwd;
      if (d.startTime) meta.startTime = Date.parse(d.startTime) || meta.startTime;
    } else if (obj.type === "user.message" && !meta.firstPrompt) {
      meta.firstPrompt = (d.content || "").replace(/\s+/g, " ").trim().slice(0, 80);
    }
    if (meta.cwd && meta.firstPrompt) break;
  }
  return meta;
}

function findCopilotSessions() {
  const sessions = [];
  if (!fs.existsSync(copilotDir)) return sessions;

  let dirs;
  try {
    dirs = fs.readdirSync(copilotDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return sessions;
  }

  for (const dir of dirs) {
    const eventsPath = path.join(copilotDir, dir.name, "events.jsonl");
    if (!fs.existsSync(eventsPath)) continue; // dirs without a transcript aren't viewable

    let mtime = 0;
    try {
      mtime = fs.statSync(eventsPath).mtimeMs;
    } catch {}

    const meta = readCopilotMeta(eventsPath);
    sessions.push({
      id: dir.name,
      cwd: meta.cwd,
      firstPrompt: meta.firstPrompt,
      auditPath: eventsPath,
      mtime,
    });
  }

  sessions.sort((a, b) => b.mtime - a.mtime);
  return sessions;
}

function formatCopilotSession(s) {
  const date = new Date(s.mtime).toLocaleDateString();
  const dir = s.cwd ? path.basename(s.cwd) : s.id.slice(0, 8);
  const prompt = s.firstPrompt ? `  "${s.firstPrompt}"` : "";
  return `${dir}${prompt}  (${date})`;
}

function findCopilotTranscript(filter) {
  const sessions = findCopilotSessions();

  if (sessions.length === 0) {
    console.error("No GitHub Copilot CLI sessions found.");
    console.error(`Looked in: ${copilotDir}`);
    process.exit(1);
  }

  if (!filter) {
    const s = sessions[0];
    console.log(`Copilot session: ${formatCopilotSession(s)}`);
    return s.auditPath;
  }

  const lower = filter.toLowerCase();
  const haystack = (s) => `${s.cwd} ${s.firstPrompt} ${s.id}`.toLowerCase();
  let match = sessions.find((s) => haystack(s).includes(lower));

  if (!match) {
    const words = lower.split(/\s+/).filter(Boolean);
    match = sessions.find((s) => words.every((w) => haystack(s).includes(w)));
  }

  if (!match) {
    console.error(`No Copilot session matching "${filter}"`);
    console.error("\nAvailable Copilot sessions:");
    for (const s of sessions.slice(0, 10)) {
      console.error(`  ${formatCopilotSession(s)}`);
    }
    process.exit(1);
  }

  console.log(`Copilot session: ${formatCopilotSession(match)}`);
  return match.auditPath;
}

function findProjectDir(filter) {
  if (!fs.existsSync(claudeDir)) {
    console.error("No ~/.claude/projects directory found");
    process.exit(1);
  }

  // The project dirs are slugs like "-Users-rew-src-ProjectA"
  // We match the filter against both the slug and the decoded path
  const projectDirs = fs.readdirSync(claudeDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({
      name: e.name,
      full: path.join(claudeDir, e.name),
      // Decode slug back to a path-like string for matching
      decoded: e.name.replace(/^-/, "/").replace(/-/g, "/"),
    }));

  const lower = filter.toLowerCase();

  // Try exact slug match first
  let match = projectDirs.find((d) => d.name === filter);

  // Then try: filter appears in the decoded path (case-insensitive)
  if (!match) {
    match = projectDirs.find((d) => d.decoded.toLowerCase().includes(lower));
  }

  // Then try: filter appears in the slug itself
  if (!match) {
    match = projectDirs.find((d) => d.name.toLowerCase().includes(lower));
  }

  // Then try: any word in the filter matches any segment
  if (!match) {
    const words = lower.split(/[\s\/\\-]+/).filter(Boolean);
    match = projectDirs.find((d) =>
      words.every((w) => d.decoded.toLowerCase().includes(w))
    );
  }

  if (!match) {
    console.error(`No project found matching "${filter}"`);
    console.error("\nAvailable projects:");
    // Sort by most recently modified
    const withMtime = projectDirs.map((d) => {
      try {
        const stat = fs.statSync(d.full);
        return { ...d, mtime: stat.mtimeMs };
      } catch {
        return { ...d, mtime: 0 };
      }
    });
    withMtime.sort((a, b) => b.mtime - a.mtime);
    for (const d of withMtime.slice(0, 10)) {
      console.error(`  ${d.decoded}`);
    }
    process.exit(1);
  }

  return match.full;
}

// --- List mode ---
if (listMode) {
  function listProjects() {
    if (!fs.existsSync(claudeDir)) return [];
    return fs.readdirSync(claudeDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        const full = path.join(claudeDir, e.name);
        const decoded = e.name.replace(/^-/, "/").replace(/-/g, "/");
        const latest = findLatestJsonl(full);
        let mtime = 0;
        if (latest) {
          try { mtime = fs.statSync(latest).mtimeMs; } catch {}
        }
        return { decoded, mtime, path: latest };
      })
      .filter((d) => d.path)
      .sort((a, b) => b.mtime - a.mtime);
  }

  if (listMode === "projects" || listMode === "all") {
    const projects = listProjects();
    if (projects.length > 0) {
      console.log("CLI/IDE Projects:");
      for (const p of projects.slice(0, 15)) {
        const date = new Date(p.mtime).toLocaleDateString();
        console.log(`  ${p.decoded}  (${date})`);
      }
    } else {
      console.log("CLI/IDE Projects: (none found)");
    }
  }

  if (listMode === "desktop" || listMode === "all") {
    const sessions = findDesktopSessions();
    if (listMode === "all" && sessions.length > 0) console.log("");
    if (sessions.length > 0) {
      console.log("Desktop Sessions:");
      for (const s of sessions.slice(0, 15)) {
        const date = new Date(s.mtime).toLocaleDateString();
        console.log(`  [${s.mode}] "${s.title}"  (${date})`);
      }
    } else {
      console.log("Desktop Sessions: (none found)");
    }
  }

  if (listMode === "copilot" || listMode === "all") {
    const sessions = findCopilotSessions();
    if (listMode === "all") console.log("");
    if (sessions.length > 0) {
      console.log("GitHub Copilot CLI Sessions:");
      for (const s of sessions.slice(0, 15)) {
        console.log(`  ${formatCopilotSession(s)}`);
      }
    } else {
      console.log("GitHub Copilot CLI Sessions: (none found)");
    }
  }

  process.exit(0);
}

if (!transcriptPath) {
  if (desktopMode) {
    transcriptPath = findDesktopTranscript(desktopFilter);
  } else if (copilotMode) {
    transcriptPath = findCopilotTranscript(copilotFilter);
  } else if (projectFilter) {
    const searchDir = findProjectDir(projectFilter);
    console.log(`Matched project: ${searchDir}`);
    transcriptPath = findLatestJsonl(searchDir);
    if (!transcriptPath) {
      console.error(`No .jsonl sessions found for project matching "${projectFilter}"`);
      process.exit(1);
    }
  } else {
    // Auto-detect: pick the most recent local coding session across Claude
    // CLI/IDE projects and Copilot CLI (both are dev transcripts, unlike
    // Desktop sessions which may contain personal content — those need --desktop).
    const claudeLatest = fs.existsSync(claudeDir) ? findLatestJsonl(claudeDir) : null;
    let claudeMtime = 0;
    if (claudeLatest) {
      try { claudeMtime = fs.statSync(claudeLatest).mtimeMs; } catch {}
    }

    const copilotSessions = findCopilotSessions();
    const copilotLatest = copilotSessions[0] || null;
    const copilotMtime = copilotLatest ? copilotLatest.mtime : 0;

    if (!claudeLatest && !copilotLatest) {
      console.error("No local sessions found.");
      console.error("Looked in ~/.claude/projects/ and ~/.copilot/session-state/");
      console.error("(Use --desktop to view Claude Desktop app sessions.)");
      process.exit(1);
    }

    if (copilotLatest && copilotMtime > claudeMtime) {
      console.log(`Copilot session: ${formatCopilotSession(copilotLatest)}`);
      transcriptPath = copilotLatest.auditPath;
    } else {
      transcriptPath = claudeLatest;
    }
  }
}

// Detect transcript format (Claude JSONL vs Copilot events.jsonl) so the
// right parser is used for the initial read, polling, and hook updates.
let transcriptFormat = detectFormat(transcriptPath);
let copilotSessionId =
  transcriptFormat === "copilot" ? path.basename(path.dirname(transcriptPath)) : null;

// Human-readable label for the session, shown in the viewer header.
// Claude transcript lines carry the exact cwd; the encoded project dir name
// is ambiguous (dashes in dir names are indistinguishable from separators).
function sessionLabel() {
  if (transcriptFormat === "claude") {
    try {
      const raw = fs.readFileSync(transcriptPath, "utf-8");
      for (const line of raw.split("\n").slice(0, 50)) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.cwd) return path.basename(obj.cwd);
        } catch {}
      }
    } catch {}
  }
  const dir = path.basename(path.dirname(transcriptPath));
  if (dir.startsWith("-")) {
    const decoded = dir.replace(/^-/, "/").replace(/-/g, "/");
    return decoded.split("/").filter(Boolean).pop() || decoded;
  }
  return dir;
}

console.log(`Watching transcript: ${transcriptPath} [${transcriptFormat}]`);
if (viewerPasswordGenerated) {
  console.log(`Viewer password: ${viewerPassword}`);
} else if (viewerPassword && viewerPassword.length < 12) {
  console.log(`  note: short passwords are easier to guess over a public tunnel — consider \`-p\` (no value) to auto-generate a strong one`);
}

// --- Chat + Transcript state ---
const chatMessages = []; // viewer chat messages
const entries = [];
const uuidSet = new Set();
let bytesRead = 0;

// Sniff whether a transcript is Claude's per-message JSONL or Copilot CLI's
// per-event events.jsonl. Copilot events look like {type:"x.y", data, id,
// timestamp, parentId}; Claude entries look like {type:"user", message, uuid}.
function detectFormat(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return "claude";
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj.type === "string" && obj.type.includes(".") && "data" in obj && "id" in obj) {
      return "copilot";
    }
    return "claude";
  }
  return "claude";
}

function parseClaudeEntry(obj) {
  if (obj.type !== "user" && obj.type !== "assistant") return null;
  if (obj.isSidechain) return null;
  if (uuidSet.has(obj.uuid)) return null;

  uuidSet.add(obj.uuid);

  // Normalize content to always be an array
  let content = obj.message?.content;
  if (typeof content === "string") {
    content = [{ type: "text", text: content }];
  }
  if (!content) return null;

  return {
    uuid: obj.uuid,
    timestamp: obj.timestamp,
    type: obj.type,
    sessionId: obj.sessionId,
    content,
  };
}

// Map one Copilot CLI event onto the viewer's internal entry shape
// ({uuid, timestamp, type, sessionId, content:[blocks]}). Most event types
// (session.*, system.message, permission.*, tool.execution_start,
// assistant.turn_*) carry no viewer-visible content and return null.
function parseCopilotEntry(obj) {
  if (uuidSet.has(obj.id)) return null;
  const d = obj.data || {};
  const base = {
    uuid: obj.id,
    timestamp: obj.timestamp,
    sessionId: copilotSessionId,
  };

  if (obj.type === "user.message") {
    const text = d.content || "";
    if (!text.trim()) return null;
    uuidSet.add(obj.id);
    return { ...base, type: "user", content: [{ type: "text", text }] };
  }

  if (obj.type === "assistant.message") {
    const content = [];
    if (d.content && d.content.trim()) {
      content.push({ type: "text", text: d.content });
    }
    for (const req of d.toolRequests || []) {
      content.push({
        type: "tool_use",
        id: req.toolCallId,
        name: req.name,
        input: req.arguments || {},
      });
    }
    if (content.length === 0) return null; // empty turn (e.g. reasoning-only)
    uuidSet.add(obj.id);
    return { ...base, type: "assistant", content };
  }

  if (obj.type === "tool.execution_complete") {
    // Tool results are attached to their tool_use block on the front-end by id,
    // mirroring how Claude records results as a following user message.
    const result = d.result || {};
    let text = result.content || result.detailedContent || "";
    if (!text && d.success === false) text = "(tool failed)";
    uuidSet.add(obj.id);
    return {
      ...base,
      type: "user",
      content: [{ type: "tool_result", tool_use_id: d.toolCallId, content: text }],
    };
  }

  return null;
}

function parseEntry(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  return transcriptFormat === "copilot" ? parseCopilotEntry(obj) : parseClaudeEntry(obj);
}

function readNewLines() {
  const stat = fs.statSync(transcriptPath);
  if (stat.size <= bytesRead) return [];

  const fd = fs.openSync(transcriptPath, "r");
  const buf = Buffer.alloc(stat.size - bytesRead);
  fs.readSync(fd, buf, 0, buf.length, bytesRead);
  fs.closeSync(fd);
  bytesRead = stat.size;

  const text = buf.toString("utf-8");
  const lines = text.split("\n").filter((l) => l.trim());
  const newEntries = [];

  for (const line of lines) {
    const entry = parseEntry(line);
    if (entry) {
      entries.push(entry);
      newEntries.push(entry);
    }
  }

  return newEntries;
}

// Initial read
readNewLines();
console.log(`Loaded ${entries.length} existing entries`);

// --- Image uploads ---
const imgDir = path.join(__dirname, ".tmp-images");
if (fs.existsSync(imgDir)) {
  // Clean slate on restart
  for (const f of fs.readdirSync(imgDir)) {
    try { fs.unlinkSync(path.join(imgDir, f)); } catch {}
  }
} else {
  fs.mkdirSync(imgDir);
}

const MIME_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10MB
const authCookieName = "claude_viewer_auth";
const authSessions = new Set();

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(value);
  }
  return cookies;
}

function getAuthToken(req) {
  return parseCookies(req.headers.cookie || "")[authCookieName] || null;
}

function isAuthenticated(req) {
  if (!viewerPassword) return true;
  const token = getAuthToken(req);
  return !!token && authSessions.has(token);
}

function unauthorizedJson(res) {
  res.writeHead(401, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Password required" }));
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// --- HTTP server ---
const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/") {
    const html = fs.readFileSync(
      path.join(__dirname, "public", "index.html"),
      "utf-8"
    );
    const marker = "<!-- CLAUDE_VIEWER_CONFIG -->";
    if (!html.includes(marker)) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`index.html is missing the ${marker} marker — cannot inject viewer config`);
      return;
    }
    const configScript = `<script>window.CLAUDE_VIEWER_CONFIG=${JSON.stringify({
      passwordRequired: !!viewerPassword,
      authenticated: isAuthenticated(req),
      sessionLabel: sessionLabel(),
    })};</script>`;
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(html.replace(marker, configScript));
    return;
  }

  if (req.method === "GET" && req.url === "/help") {
    const html = fs.readFileSync(
      path.join(__dirname, "public", "help.html"),
      "utf-8"
    );
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(html);
    return;
  }

  if (req.method === "GET" && req.url === "/api/status") {
    if (!isAuthenticated(req)) {
      unauthorizedJson(res);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        sessionId: entries[0]?.sessionId || null,
        entryCount: entries.length,
        lastTimestamp: entries[entries.length - 1]?.timestamp || null,
        connected: true,
        passwordRequired: !!viewerPassword,
      })
    );
    return;
  }

  if (req.method === "POST" && req.url === "/api/auth") {
    readRequestBody(req)
      .then((buf) => {
        let body = {};
        try {
          body = JSON.parse(buf.toString("utf-8") || "{}");
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }

        if (!viewerPassword) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, passwordRequired: false }));
          return;
        }

        if (typeof body.password !== "string") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Password is required" }));
          return;
        }

        const provided = Buffer.from(body.password, "utf8");
        const expected = Buffer.from(viewerPassword, "utf8");
        const matches = provided.length === expected.length && crypto.timingSafeEqual(provided, expected);

        if (!matches) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Incorrect password" }));
          return;
        }

        const token = crypto.randomBytes(24).toString("hex");
        authSessions.add(token);
        const isHttps = req.socket.encrypted || req.headers["x-forwarded-proto"] === "https";
        const cookieParts = [
          `${authCookieName}=${encodeURIComponent(token)}`,
          "HttpOnly",
          "SameSite=Lax",
          "Path=/",
        ];
        if (isHttps) cookieParts.push("Secure");
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": cookieParts.join("; "),
        });
        res.end(JSON.stringify({ ok: true, passwordRequired: true }));
      })
      .catch(() => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Authentication failed" }));
      });
    return;
  }

  // Serve uploaded images
  if (req.method === "GET" && req.url.startsWith("/api/images/")) {
    if (!isAuthenticated(req)) {
      res.writeHead(401);
      res.end("Password required");
      return;
    }
    const filename = path.basename(req.url.slice("/api/images/".length));
    if (filename.includes("..") || filename.includes("/")) {
      res.writeHead(400);
      res.end("Bad request");
      return;
    }
    const filePath = path.join(imgDir, filename);
    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filename).toLowerCase();
    const mime = MIME_TYPES[ext] || "application/octet-stream";
    const data = fs.readFileSync(filePath);
    res.writeHead(200, { "Content-Type": mime, "Cache-Control": "max-age=3600" });
    res.end(data);
    return;
  }

  // Upload image
  if (req.method === "POST" && req.url === "/api/upload") {
    if (!isAuthenticated(req)) {
      unauthorizedJson(res);
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_IMAGE_SIZE) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Image too large (max 10MB)" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_IMAGE_SIZE) return;
      const buf = Buffer.concat(chunks);
      // Detect extension from content-type header
      const ct = req.headers["content-type"] || "";
      let ext = ".png";
      if (ct.includes("jpeg") || ct.includes("jpg")) ext = ".jpg";
      else if (ct.includes("gif")) ext = ".gif";
      else if (ct.includes("webp")) ext = ".webp";

      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const filename = `${id}${ext}`;
      fs.writeFileSync(path.join(imgDir, filename), buf);

      const url = `/api/images/${filename}`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ url, filename }));
    });
    return;
  }

  if (req.method === "POST" && req.url === "/api/hook") {
    // Hook notification — read new lines and broadcast
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const newEntries = readNewLines();
      broadcastEntries(newEntries);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, newEntries: newEntries.length }));
    });
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

// --- WebSocket ---
const wss = new WebSocketServer({ noServer: true });

const COLORS = [
  "#e11d48", "#db2777", "#c026d3", "#9333ea", "#7c3aed",
  "#4f46e5", "#0284c7", "#0891b2", "#059669", "#65a30d",
  "#ca8a04", "#ea580c", "#dc2626",
];

let colorIndex = 0;
let nextViewerId = 1;

function getViewerList() {
  const viewers = [];
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      viewers.push({
        id: client.viewerId,
        name: client.viewerName || "Anonymous",
        color: client.viewerColor,
      });
    }
  }
  return viewers;
}

function broadcastViewers() {
  const viewers = getViewerList();
  const msg = JSON.stringify({ type: "viewers", viewers });
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(msg);
    }
  }
}

function broadcastEntries(newEntries) {
  if (newEntries.length === 0) return;
  for (const entry of newEntries) {
    const msg = JSON.stringify({ type: "update", entry });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(msg);
      }
    }
  }
}

function broadcast(data, exclude) {
  const msg = JSON.stringify(data);
  for (const client of wss.clients) {
    if (client.readyState === 1 && client !== exclude) {
      client.send(msg);
    }
  }
}

wss.on("connection", (ws) => {
  const color = COLORS[colorIndex % COLORS.length];
  colorIndex++;
  ws.viewerId = nextViewerId++;
  ws.viewerColor = color;
  ws.viewerName = null;

  console.log("Viewer connected");
  const historyEntries = scrollback > 0 ? entries.slice(-scrollback) : entries;
  ws.send(JSON.stringify({ type: "history", entries: historyEntries, chatMessages, assignedColor: color }));

  // Broadcast updated viewer list after connection is fully set up
  setTimeout(() => broadcastViewers(), 50);

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === "chat") {
      // Use client-chosen color if provided, otherwise server-assigned
      const chatColor = (msg.color && /^#[0-9a-fA-F]{6}$/.test(msg.color)) ? msg.color : ws.viewerColor;
      // Validate imageUrl if present — must be a local /api/images/ path
      let imageUrl = null;
      if (msg.imageUrl && typeof msg.imageUrl === "string" && msg.imageUrl.startsWith("/api/images/")) {
        imageUrl = msg.imageUrl;
      }
      const chatEntry = {
        type: "chat",
        name: (msg.name || "Anonymous").slice(0, 30),
        text: (msg.text || "").slice(0, 2000),
        color: chatColor,
        imageUrl,
        timestamp: new Date().toISOString(),
        id: `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      };
      chatMessages.push(chatEntry);
      // Broadcast to ALL clients including sender
      const payload = JSON.stringify({ type: "chat", message: chatEntry });
      for (const client of wss.clients) {
        if (client.readyState === 1) {
          client.send(payload);
        }
      }
    } else if (msg.type === "set-name") {
      ws.viewerName = (msg.name || "").slice(0, 30);
      broadcastViewers();
    }
  });

  ws.on("close", () => {
    console.log("Viewer disconnected");
    broadcastViewers();
  });
});

server.on("upgrade", (req, socket, head) => {
  const pathname = (req.url || "").split("?")[0];
  if (pathname !== "/ws") {
    socket.destroy();
    return;
  }

  if (!isAuthenticated(req)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});

// --- File polling (fallback when hooks aren't configured) ---
setInterval(() => {
  const newEntries = readNewLines();
  broadcastEntries(newEntries);
}, 200);

// --- Start ---
server.listen(port, host, () => {
  const displayHost = host || "localhost";
  console.log(`Viewer running at http://${displayHost}:${port}`);
});
