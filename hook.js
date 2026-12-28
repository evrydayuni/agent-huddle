#!/usr/bin/env node
// Agent Huddle hook: forwards every Claude Code hook event to the floating widget (app/main.swift).
// install.sh copies it to ~/.agent-huddle/hook.js and registers it in ~/.claude/settings.json, so every
// session on this Mac reports. If the widget isn't running, it does nothing and exits 0.
//
// PermissionRequest is the one event that waits: the widget holds the request open until you click
// Allow or Deny, and this script prints that decision. No answer (or widget closed) = print nothing, so
// Claude falls back to its normal prompt in VS Code.
//
// `node hook.js codex` is the same hook for the Codex chats in the ChatGPT desktop app (registered in
// ~/.codex/hooks.json). Codex sends nearly the same events, so this only tidies them up first (see codexEvent).
"use strict";
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const HOME_DIR = process.env.AGENT_HUDDLE_HOME || path.join(os.homedir(), ".agent-huddle");
const SERVER_JSON = path.join(HOME_DIR, "server.json");
const WAIT_MS = 9.5 * 60 * 1000;  // just under the 600s PermissionRequest hook timeout install.sh sets

// Walk up the parent processes to the `claude` binary. Terminal tabs run the CLI (~/.local/share/claude/...),
// the VS Code chat panel runs the extension's native binary with --output-format stream-json.
// Any other -p / stream-json run is a background one (a script or another chat started it): nowhere to type.
function findClaude() {
  let pid = process.ppid;
  for (let i = 0; i < 8 && pid > 1; i++) {
    let line;
    try { line = execFileSync("ps", ["-o", "ppid=,args=", "-p", String(pid)], { encoding: "utf8" }).trim(); }
    catch { return {}; }
    const m = line.match(/^(\d+)\s+(.*)$/);
    if (!m) return {};
    const [, ppid, args] = m;
    const bin = args.split(" ")[0];
    // the path before the first flag, for installs under folders with spaces (desktop app: ~/Library/Application Support/…)
    const exe = args.split(" -")[0];
    // bare "claude" = typed by hand in a terminal (shows up without its path)
    if (bin === "claude" || /\/claude$/.test(bin) || /\/share\/claude\/versions\//.test(bin) || /\/claude$/.test(exe)) {
      const desktop = /\/Application Support\/Claude\/claude-code\//.test(exe);
      const extension = /\/extensions\/anthropic\.claude-code/.test(exe);
      const piped = args.includes("stream-json") || / (-p|--print)( |$)/.test(args);
      return { claude_pid: pid, claude_ppid: Number(ppid), desktop,
               panel: !desktop && extension && piped, headless: !desktop && !extension && piped };
    }
    pid = Number(ppid);
  }
  return {};
}

const CODEX = process.argv[2] === "codex";
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const CODEX_APP = "com.openai.codex";  // the ChatGPT desktop app

// Reads the end of a file (the chat index grows forever; only the newest lines matter).
function tailOf(file, bytes) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally { fs.closeSync(fd); }
}

// The chat's title, from the app's own index (~/.codex/session_index.jsonl). Newest line wins; "" if none yet.
function codexTitle(sid) {
  try {
    const lines = tailOf(path.join(CODEX_HOME, "session_index.jsonl"), 512 * 1024).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes(sid)) continue;
      const row = JSON.parse(lines[i]);
      if (row.id === sid && typeof row.thread_name === "string") return row.thread_name;
    }
  } catch {}
  return "";
}

// First line of a Codex chat file: which app started it, and for a helper its name ("/root/count_files").
function codexMeta(file) {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(16384);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const first = buf.toString("utf8", 0, n).split("\n")[0];
      return JSON.parse(first).payload || {};
    } finally { fs.closeSync(fd); }
  } catch { return {}; }
}

// Who reviews this chat's approvals, from its latest turn settings. "auto_review" = handing a request back
// never asks you: Codex's own reviewer decides.
function codexReviewer(file) {
  try {
    const lines = tailOf(file, 8 * 1024 * 1024).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"turn_context"')) continue;
      try {
        const row = JSON.parse(lines[i]);
        if (row.type === "turn_context") return row.payload?.approvals_reviewer || "";
      } catch {}
    }
  } catch {}
  return "";
}

// Codex → the shape the widget already understands. Returns null for events to drop.
function codexEvent(data) {
  const event = data.hook_event_name;
  // The app also runs hidden background chats (suggestions, titles…): they have no chat file. Drop them,
  // but let SessionEnd through so a real chat that ends is noticed (the widget ignores ones it never showed).
  if (!data.transcript_path && event !== "SessionEnd") return null;
  const out = { ...data, app: "codex" };
  if (event === "UserPromptSubmit" && typeof data.prompt === "string") {
    // the app wraps what you typed in "# Files mentioned…" blocks; your own words come after a heading
    // like "## My request:" (or "## My request for Codex:")
    const m = data.prompt.split(/^## My request[^\n]*:[ \t]*$/m);
    if (m.length > 1) out.prompt = m[m.length - 1].trim();
  }
  if (event === "PermissionRequest") out.auto_review = codexReviewer(data.transcript_path) === "auto_review";
  if (event === "SubagentStart") {
    const spawn = (codexMeta(data.transcript_path).source || {}).subagent?.thread_spawn || {};
    out.agent_task = String(spawn.agent_path || "").split("/").pop().replace(/_/g, " ");
    out.agent_name = spawn.agent_nickname || "";
  }
  if (event === "Stop" || event === "UserPromptSubmit" || event === "PermissionRequest" || event === "SubagentStop") {
    const t = codexTitle(data.session_id);
    if (t) out.title = t;
  }
  return out;
}

function post(server, body, timeout) {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: "127.0.0.1", port: server.port, path: "/event", method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
                 Authorization: `Bearer ${server.token}` },
      timeout,
    }, (res) => {
      let out = "";
      res.on("data", (c) => (out += c));
      res.on("end", () => resolve(out));
    });
    req.on("error", () => resolve(""));
    req.on("timeout", () => { req.destroy(); resolve(""); });
    req.end(body);
  });
}

async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  let data;
  try { data = JSON.parse(input); } catch { return; }
  let server;
  try { server = JSON.parse(fs.readFileSync(SERVER_JSON, "utf8")); } catch { return; }

  const event = data.hook_event_name;
  if (CODEX) {
    data = codexEvent(data);
    if (!data) return;
  }
  const extra = CODEX ? { app_id: CODEX_APP } : findClaude();
  // The app the session runs in (com.apple.Terminal, com.googlecode.iterm2, com.microsoft.VSCode…): ↗ brings it forward
  if (!CODEX && process.env.__CFBundleIdentifier) extra.app_id = process.env.__CFBundleIdentifier;
  // Debug log: on while ~/.agent-huddle/log-events exists (touch it / rm it). One line per event, no tool input;
  // the last permission request is kept in full (last-permission.json), readable only by you.
  const logging = fs.existsSync(path.join(HOME_DIR, "log-events"));
  if (logging) {
    const line = { t: new Date().toISOString(), event, sid: data.session_id, tool: data.tool_name, reason: data.reason,
                   source: data.source, type: data.notification_type, ...extra };
    try { fs.appendFileSync(path.join(HOME_DIR, "events.log"), JSON.stringify(line) + "\n", { mode: 0o600 }); } catch {}
  }
  const body = JSON.stringify({ ...data, ...extra });
  const waits = event === "PermissionRequest";
  if (waits && logging) {
    const f = path.join(HOME_DIR, "last-permission.json");
    try { fs.writeFileSync(f, JSON.stringify(data, null, 2), { mode: 0o600 }); fs.chmodSync(f, 0o600); } catch {}
  }
  const until = Date.now() + WAIT_MS;
  let reply = await post(server, body, waits ? WAIT_MS : 2000);
  if (!waits) return;

  // Widget quit/restarted while holding the question: wait for the new one and ask it again.
  // Gives up after 30 s with no widget back (closed with ×), so VS Code's own prompt is all that's left.
  let gone = Date.now();
  while (/"retry"\s*:\s*true/.test(reply) && Date.now() < until - 5000 && Date.now() - gone < 30000) {
    await new Promise((r) => setTimeout(r, 3000));
    let next;
    try { next = JSON.parse(fs.readFileSync(SERVER_JSON, "utf8")); } catch { continue; }
    if (next.pid === server.pid) continue;  // still the old one shutting down
    server = next;
    reply = await post(server, body, until - Date.now());
    gone = Date.now();
  }

  let decision, updatedInput, updatedPermissions;
  try { ({ decision, updatedInput, updatedPermissions } = JSON.parse(reply)); } catch { return; }
  if (decision !== "allow" && decision !== "deny") return;
  const out = { behavior: decision };
  // Codex only accepts a plain allow/deny: updatedInput / updatedPermissions make it refuse the answer.
  // AskUserQuestion answered in the widget: original questions + an `answers` map
  if (!CODEX && decision === "allow" && updatedInput && typeof updatedInput === "object") out.updatedInput = updatedInput;
  // "Always …" button: one of Claude Code's own permission_suggestions, echoed back ("Yes, and don't ask again")
  if (!CODEX && decision === "allow" && Array.isArray(updatedPermissions) && updatedPermissions.length) out.updatedPermissions = updatedPermissions;
  if (decision === "deny") out.message = "Denied from the Agent Huddle widget.";
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PermissionRequest", decision: out },
  }));
}

main().catch(() => {}).finally(() => process.exit(0));
