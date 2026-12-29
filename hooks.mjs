#!/usr/bin/env node
// Adds or removes Agent Huddle's hooks in ~/.claude/settings.json (Claude Code) or ~/.codex/hooks.json (the
// Codex chats in the ChatGPT app) without touching anything else in the file.
//   node hooks.mjs add "<node binary>" [claude|codex]   (install.sh; default claude)
//   node hooks.mjs remove [claude|codex]                (uninstall.sh)
// Our entries are the ones whose command runs .agent-huddle/hook.js, so running it twice never duplicates them.
// Before the first install, a copy of your original file is saved as <file>.agent-huddle-backup
// (never overwritten by a reinstall); uninstall deletes it once the hooks are out.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MARK = ".agent-huddle/hook.js";
// Every event the widget listens to. PermissionRequest waits for your click, so it gets 10 minutes.
// Codex's SessionEnd and Interrupt hooks may take 3 seconds at most.
const TARGETS = {
  claude: {
    file: process.env.CLAUDE_SETTINGS || path.join(os.homedir(), ".claude", "settings.json"),
    events: ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
             "Notification", "Stop", "SubagentStart", "SubagentStop", "PermissionRequest"],
    arg: "", matcher: "", short: { SessionEnd: 5 },
  },
  codex: {
    file: process.env.CODEX_HOOKS || path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "hooks.json"),
    events: ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest",
             "SubagentStart", "SubagentStop", "Stop", "Interrupt"],
    arg: " codex", matcher: null, short: { SessionEnd: 3, Interrupt: 3 },
  },
};

const args = process.argv.slice(2);
const mode = args[0];

// Antigravity CLI (Gemini) takes hooks from a plugin folder of its own, so there is no file of yours to merge
// into. PreToolUse is for ask_question alone: a hook there that states no decision allows the tool.
if (args[mode === "add" ? 2 : 1] === "agy") {
  const dir = path.join(process.env.AGY_PLUGINS || path.join(os.homedir(), ".gemini", "config", "plugins"), "agent-huddle");
  if (mode === "remove") {
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`removed ${dir}`);
    process.exit(0);
  }
  const hook = (event, timeout = 5) => ({ type: "command", command: `"${args[1].replace(/(["\\$`])/g, "\\$1")}" "$HOME/${MARK}" agy ${event}`, timeout });
  const hooks = Object.fromEntries(["SessionStart", "PreInvocation", "Stop"].map((e) => [e, [hook(e)]]));
  hooks.PostToolUse = [{ matcher: "*", hooks: [hook("PostToolUse")] }];
  hooks.PreToolUse = [{ matcher: "ask_question", hooks: [hook("PreToolUse", 600)] }];  // waits for your click
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "agent-huddle", version: "1.0.0" }, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "hooks.json"), JSON.stringify({ "agent-huddle": hooks }, null, 2) + "\n");
  console.log(`added the Agent Huddle plugin to ${dir}`);
  process.exit(0);
}
const target = TARGETS[args[mode === "add" ? 2 : 1] ?? "claude"];
const nodeBin = mode === "add" ? args[1] ?? "node" : "node";
if ((mode !== "add" && mode !== "remove") || !target) {
  console.error('usage: node hooks.mjs add "<node binary>" [claude|codex] | remove [claude|codex]');
  process.exit(2);
}
const { file: FILE, events: EVENTS } = target;
const BACKUP_FILE = `${FILE}.agent-huddle-backup`;
if (mode === "remove" && !fs.existsSync(FILE)) {  // nothing to take out (e.g. Codex was never installed): don't create the file
  console.log(`no ${FILE}; nothing to remove`);
  process.exit(0);
}

let settings = {};
let raw = "";
if (fs.existsSync(FILE)) {
  raw = fs.readFileSync(FILE, "utf8");
  try { settings = raw.trim() ? JSON.parse(raw) : {}; }
  catch (e) {
    console.error(`error: ${FILE} isn't valid JSON (${e.message}). Fix it first; nothing was changed.`);
    process.exit(1);
  }
}
if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
  console.error(`error: ${FILE} isn't a JSON object; nothing was changed.`);
  process.exit(1);
}

const isOurs = (h) => typeof h?.command === "string" && h.command.includes(MARK);
const hooks = settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {};

// Take out any earlier Agent Huddle entries (keeps the file clean on reinstall, and is all "remove" does).
let removed = 0;
for (const [event, groups] of Object.entries(hooks)) {
  if (!Array.isArray(groups)) continue;
  const kept = [];
  for (const g of groups) {
    if (!Array.isArray(g?.hooks)) { kept.push(g); continue; }
    const inner = g.hooks.filter((h) => !isOurs(h));
    removed += g.hooks.length - inner.length;
    if (inner.length) kept.push({ ...g, hooks: inner });
  }
  if (kept.length) hooks[event] = kept; else delete hooks[event];
}

if (mode === "add") {
  const q = (s) => `"${s.replace(/(["\\$`])/g, "\\$1")}"`;
  const command = `${q(nodeBin)} "$HOME/${MARK}"${target.arg}`;
  for (const event of EVENTS) {
    const handler = { type: "command", command, timeout: event === "PermissionRequest" ? 600 : target.short[event] ?? 5 };
    // Claude's entries keep their old shape (matcher first) so a reinstall shows no reorder in settings.json
    (hooks[event] ||= []).push(target.matcher === null ? { hooks: [handler] } : { matcher: target.matcher, hooks: [handler] });
  }
}

if (Object.keys(hooks).length) settings.hooks = hooks; else delete settings.hooks;

// A Codex hooks file that only ever held our hooks goes away with them (Claude's settings.json stays, even if empty).
if (mode === "remove" && args[1] === "codex" && Object.keys(settings).length === 0) {
  const kept = fs.existsSync(BACKUP_FILE);  // the file existed before us (even as "{}"): put it back as it was
  if (kept) fs.renameSync(BACKUP_FILE, FILE); else fs.rmSync(FILE, { force: true });
  console.log(`removed ${removed} Agent Huddle hook entr${removed === 1 ? "y" : "ies"}${kept ? "; restored your original " : " and the empty "}${FILE}`);
  process.exit(0);
}

fs.mkdirSync(path.dirname(FILE), { recursive: true });
const BACKUP = `${FILE}.agent-huddle-backup`;
// Back up only a file that has none of our hooks yet, so the backup always holds your settings from before Agent Huddle.
if (mode === "add" && raw && removed === 0) fs.writeFileSync(BACKUP, raw);
const tmp = `${FILE}.agent-huddle-tmp`;
const fileMode = raw ? fs.statSync(FILE).mode & 0o777 : 0o600;  // keep the file's own permissions
fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: fileMode });
fs.chmodSync(tmp, fileMode);
fs.renameSync(tmp, FILE);
// After uninstall the backup is out of date (and restoring an old one with our hooks would point at a deleted hook.js).
if (mode === "remove") fs.rmSync(BACKUP, { force: true });
console.log(mode === "add"
  ? `added Agent Huddle hooks to ${FILE} (${EVENTS.length} events)`
  : `removed ${removed} Agent Huddle hook entr${removed === 1 ? "y" : "ies"} from ${FILE}`);
