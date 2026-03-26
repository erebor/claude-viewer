const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const os = require("os");

// --- CLI args ---
const args = process.argv.slice(2);
let transcriptPath = null;
let projectFilter = null;
let port = 3200;
let scrollback = 0; // 0 = unlimited

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--transcript" && args[i + 1]) {
    transcriptPath = args[++i];
  } else if (args[i] === "--project" && args[i + 1]) {
    projectFilter = args[++i];
  } else if (args[i] === "--port" && args[i + 1]) {
    port = parseInt(args[++i], 10);
  } else if (args[i] === "--scrollback" && args[i + 1]) {
    scrollback = parseInt(args[++i], 10);
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log(`Usage: node server.js [options]

Options:
  --project <name>       Find latest session for a project (fuzzy match on directory name)
                         e.g. --project ProjectA
                              --project "my-app"
  --transcript <path>    Use a specific .jsonl transcript file
  --port <number>        Port to listen on (default: 3200)
  --scrollback <number>  Only send the last N entries to new viewers (default: all)

Examples:
  node server.js                                    # auto-detect most recent session anywhere
  node server.js --project ProjectA                 # latest session in a project matching "ProjectA"
  node server.js --scrollback 50                    # new viewers only see the last 50 messages
  node server.js --transcript ~/.claude/projects/-Users-rew-src-ProjectA/abc123.jsonl
`);
    process.exit(0);
  }
}

// --- Find transcript ---
const claudeDir = path.join(os.homedir(), ".claude", "projects");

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

if (!transcriptPath) {
  let searchDir;
  if (projectFilter) {
    searchDir = findProjectDir(projectFilter);
    console.log(`Matched project: ${searchDir}`);
  } else {
    if (!fs.existsSync(claudeDir)) {
      console.error("No ~/.claude/projects directory found");
      process.exit(1);
    }
    searchDir = claudeDir;
  }
  transcriptPath = findLatestJsonl(searchDir);
  if (!transcriptPath) {
    console.error(
      projectFilter
        ? `No .jsonl sessions found for project matching "${projectFilter}"`
        : "No .jsonl transcript files found in ~/.claude/projects/"
    );
    process.exit(1);
  }
}

console.log(`Watching transcript: ${transcriptPath}`);

// --- Chat + Transcript state ---
const chatMessages = []; // viewer chat messages
const entries = [];
const uuidSet = new Set();
let bytesRead = 0;

function parseEntry(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }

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

// --- HTTP server ---
const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/") {
    const html = fs.readFileSync(
      path.join(__dirname, "public", "index.html"),
      "utf-8"
    );
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(html);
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
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        sessionId: entries[0]?.sessionId || null,
        entryCount: entries.length,
        lastTimestamp: entries[entries.length - 1]?.timestamp || null,
        connected: true,
      })
    );
    return;
  }

  // Serve uploaded images
  if (req.method === "GET" && req.url.startsWith("/api/images/")) {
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
const wss = new WebSocketServer({ server, path: "/ws" });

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

// --- File polling (fallback when hooks aren't configured) ---
setInterval(() => {
  const newEntries = readNewLines();
  broadcastEntries(newEntries);
}, 1500);

// --- Start ---
server.listen(port, () => {
  console.log(`Viewer running at http://localhost:${port}`);
});
