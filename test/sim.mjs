#!/usr/bin/env node
// Agent Huddle stress test. Runs its OWN copy of the widget (separate state folder, test endpoints on), pipes
// fake hook events through the real hook.js, clicks Allow/Deny/answers through /test/answer and checks what
// hook.js hands back to Claude. Real Claude sessions never see it.
//
//   node test/sim.mjs <widget binary>     (build one: swiftc -O -o /tmp/AgentHuddleTest app/main.swift -framework Cocoa -framework SwiftUI -framework Network)
//
// Results + UI snapshots go to test/results/.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, "..", "hook.js");
const BIN = process.argv[2];
if (!BIN || !fs.existsSync(BIN)) { console.error("usage: node test/sim.mjs <widget binary>"); process.exit(2); }
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "huddle-test-"));
const OUT = path.join(HERE, "results");
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const DESKTOP = path.join(HOME, "desktop-sessions");
const ENV = { ...process.env, AGENT_HUDDLE_HOME: HOME, AGENT_HUDDLE_TEST: "1", AGENT_HUDDLE_DESKTOP_SESSIONS: DESKTOP };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- widget ----------
let widget;
async function startWidget() {
  try { fs.unlinkSync(path.join(HOME, "server.json")); } catch {}
  widget = spawn(BIN, [], { env: ENV, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try { const s = JSON.parse(fs.readFileSync(path.join(HOME, "server.json"), "utf8")); if (s.pid === widget.pid) return s; } catch {}
    await sleep(100);
  }
  throw new Error("widget didn't start");
}
async function stopWidget() {
  if (!widget || widget.exitCode !== null) return;
  const w = widget;
  w.kill("SIGTERM");
  await new Promise((r) => { w.once("exit", r); setTimeout(r, 3000); });
}
const server = () => JSON.parse(fs.readFileSync(path.join(HOME, "server.json"), "utf8"));
function api(route, body = {}, { token, raw } = {}) {
  const s = server();
  const data = raw ?? JSON.stringify(body);
  return new Promise((resolve) => {
    const req = http.request({ hostname: "127.0.0.1", port: s.port, path: route, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), Authorization: `Bearer ${token ?? s.token}` },
      timeout: 5000 }, (res) => { let o = ""; res.on("data", (c) => (o += c)); res.on("end", () => resolve({ status: res.statusCode, body: o })); });
    req.on("error", (e) => resolve({ status: 0, body: String(e) }));
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout" }); });
    req.end(data);
  });
}
const state = async () => JSON.parse((await api("/test/state")).body);
const agent = async (sid) => (await state()).agents.find((a) => a.id === sid);
const click = (sid, opts) => api("/test/answer", { session_id: sid, ...opts });
async function snap(name) {
  try { fs.unlinkSync(path.join(HOME, "snapshot.png")); } catch {}
  process.kill(widget.pid, "SIGUSR1");
  for (let i = 0; i < 20; i++) { await sleep(100); if (fs.existsSync(path.join(HOME, "snapshot.png"))) break; }
  try { fs.copyFileSync(path.join(HOME, "snapshot.png"), path.join(OUT, name + ".png")); } catch {}
}
// wait until fn() is truthy (polls the widget)
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(80); }
  return null;
}

// ---------- hook.js ----------
function hook(payload, { raw, env = ENV, args = [] } = {}) {
  const t0 = Date.now();
  const p = spawn("node", [HOOK, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  p.stdout.on("data", (c) => (out += c));
  p.stderr.on("data", (c) => (err += c));
  p.stdin.end(raw ?? JSON.stringify(payload));
  const done = new Promise((resolve) => p.on("exit", (code) => {
    let json = null; try { json = out ? JSON.parse(out) : null; } catch {}
    resolve({ code, out, err, json, ms: Date.now() - t0 });
  }));
  return { proc: p, done };
}
const base = (sid, event, extra = {}) => ({ session_id: sid, hook_event_name: event, cwd: "/tmp/proj",
  transcript_path: "", permission_mode: "default", ...extra });
const ask = (sid, tool, input, extra = {}) => hook(base(sid, "PermissionRequest", { tool_name: tool, tool_input: input, ...extra }));
const fire = (sid, event, extra) => hook(base(sid, event, extra)).done;
const decision = (r) => r.json?.hookSpecificOutput?.decision;
let n = 0;
const sid = (tag) => `test-${tag}-${++n}`;
async function waitAsks(s, count) { return until(async () => { const a = await agent(s); return a && a.asks.length >= count ? a : null; }); }

// ---------- reporting ----------
const results = [];
function check(scenario, name, ok, detail = "") {
  results.push({ scenario, name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${scenario} · ${name}${detail ? "  — " + detail : ""}`);
}
const findings = [];
const note = (s) => { findings.push(s); console.log("NOTE  " + s); };

// ---------- scenarios ----------
const S = {};

S["not running"] = async () => {
  // no widget at all: hook must stay silent and quick, so Claude shows its normal prompt
  const env = { ...ENV, AGENT_HUDDLE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "huddle-none-")) };
  let r = await hook(base("x", "PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } }), { env }).done;
  check("not running", "no server.json → silent, exit 0", r.code === 0 && r.out === "", `${r.ms} ms`);
  // stale server.json (widget crashed, file left behind)
  fs.writeFileSync(path.join(env.AGENT_HUDDLE_HOME, "server.json"), JSON.stringify({ port: 1, token: "x", pid: 999999 }));
  r = await hook(base("x", "PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } }), { env }).done;
  check("not running", "stale server.json → silent, exit 0", r.code === 0 && r.out === "", `${r.ms} ms`);
  check("not running", "stale server.json → quick (<3 s)", r.ms < 3000, `${r.ms} ms`);
};

S["2 at once"] = async () => {
  const a = sid("two"), b = sid("two");
  await fire(a, "UserPromptSubmit", { prompt: "agent A" });
  await fire(b, "UserPromptSubmit", { prompt: "agent B" });
  const ha = ask(a, "Bash", { command: "rm -rf build" }), hb = ask(b, "Bash", { command: "npm publish" });
  const ok = await until(async () => { const st = await state(); return st.agents.filter((x) => [a, b].includes(x.id) && x.asks.length === 1).length === 2; });
  check("2 at once", "both asks show up at the same time (no queue between agents)", ok);
  await snap("01-two-agents-asking");
  const order = (await state()).order;
  check("2 at once", "agents waiting for you are at the top of the list", order.indexOf(a) < 2 && order.indexOf(b) < 2, `positions ${order.indexOf(a)}, ${order.indexOf(b)}`);
  await click(b, { decision: "deny" });
  await click(a, { decision: "allow" });
  const [ra, rb] = await Promise.all([ha.done, hb.done]);
  check("2 at once", "A gets allow", decision(ra)?.behavior === "allow", JSON.stringify(decision(ra)));
  check("2 at once", "B gets deny", decision(rb)?.behavior === "deny", JSON.stringify(decision(rb)));
  if (decision(rb)?.message) note(`deny message sent to Claude: "${decision(rb).message}"`);
};

S["5 at once"] = async () => {
  const ids = [1, 2, 3, 4, 5].map(() => sid("five"));
  const hs = ids.map((s, i) => ask(s, "Bash", { command: `echo agent-${i}` }));
  const ok = await until(async () => (await state()).agents.filter((x) => ids.includes(x.id) && x.asks.length === 1).length === 5, 6000);
  check("5 at once", "all 5 asks held", ok);
  await snap("02-five-agents-asking");
  const want = ["deny", "allow", "deny", "allow", "allow"];
  for (const i of [3, 0, 4, 1, 2]) await click(ids[i], { decision: want[i] });  // answered out of order
  const rs = await Promise.all(hs.map((h) => h.done));
  const right = rs.every((r, i) => decision(r)?.behavior === want[i]);
  check("5 at once", "each agent got its own answer (answered out of order)", right, rs.map((r) => decision(r)?.behavior).join(","));
};

S["3 in one agent"] = async () => {
  const s = sid("multi");
  const cmds = ["git push", "npm test", "rm notes.txt"];
  const hs = cmds.map((c) => ask(s, "Bash", { command: c }));
  const a = await waitAsks(s, 3);
  const cmdOf = (x) => x.full.split("\n")[1].replace(/^\$ /, "");
  check("3 in one agent", "3 asks held for one agent", a?.asks.length === 3, a ? a.asks.map(cmdOf).join(" | ") : "");
  await snap("03-three-asks-one-agent");
  // the card shows the first; answer it, the next should take its place
  const order = a ? a.asks.map(cmdOf) : [];
  await click(s, { index: 0, decision: "allow" });
  const after = await until(async () => { const x = await agent(s); return x && x.asks.length === 2 ? x : null; });
  check("3 in one agent", "answering the first leaves 2, next one moves up", after && cmdOf(after.asks[0]) === order[1]);
  await click(s, { index: 0, decision: "deny" });
  await click(s, { index: 0, decision: "allow" });
  const rs = await Promise.all(hs.map((h) => h.done));
  const byCmd = Object.fromEntries(cmds.map((c, i) => [c, decision(rs[i])?.behavior]));
  const expected = Object.fromEntries(order.map((t, i) => [t, ["allow", "deny", "allow"][i]]));
  check("3 in one agent", "every ask got the answer clicked for it", cmds.every((c) => byCmd[c] === expected[c]), JSON.stringify(byCmd));
  const x = await agent(s);
  check("3 in one agent", "agent back to working, no asks left", x && x.asks.length === 0 && x.mood === "working", x?.mood);
};

S["questions"] = async () => {
  const s = sid("q");
  const input = { questions: [
    { question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Lime", description: "brand" }, { label: "Black", description: "" }] },
    { question: "Which extras?", header: "Extras", multiSelect: true, options: [{ label: "Sound" }, { label: "Captions" }, { label: "Logo" }] },
  ] };
  const h = ask(s, "AskUserQuestion", input);
  const a = await waitAsks(s, 1);
  check("questions", "shows as a question card (2 questions)", a?.asks[0].questions === 2, a?.detail);
  await snap("04-question-card");
  await click(s, { answers: { "Which colour?": "Lime", "Which extras?": "Sound, Logo" } });
  const r = await h.done;
  const d = decision(r);
  check("questions", "allow + original questions + answers sent back",
    d?.behavior === "allow" && d.updatedInput?.questions?.length === 2 && d.updatedInput?.answers?.["Which extras?"] === "Sound, Logo", JSON.stringify(d?.updatedInput?.answers));
};

S["always buttons"] = async () => {
  const s = sid("always");
  const sugg = [
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow", destination: "localSettings" },
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "rm:*" }], behavior: "deny", destination: "localSettings" },
    { type: "setMode", mode: "acceptEdits", destination: "session" },
  ];
  const h = ask(s, "Bash", { command: "npm test" }, { permission_suggestions: sugg });
  const a = await waitAsks(s, 1);
  check("always buttons", "deny-type suggestion hidden, 2 buttons left", a?.asks[0].suggestions.length === 2, JSON.stringify(a?.asks[0].suggestions));
  await snap("05-always-buttons");
  await click(s, { decision: "allow", always: 0 });
  const d = decision(await h.done);
  check("always buttons", "allow + that rule sent back as updatedPermissions",
    d?.behavior === "allow" && d.updatedPermissions?.[0]?.rules?.[0]?.ruleContent === "npm test:*", JSON.stringify(d?.updatedPermissions));
};

S["what the card shows"] = async () => {
  const s = sid("show");
  const long = "curl -s https://example.com/api && " + Array.from({ length: 60 }, (_, i) => `echo step-${i}`).join(" && ");
  const h1 = ask(s, "Bash", { command: long, description: "Long chained command" });
  const h2 = ask(s, "Edit", { file_path: "/tmp/proj/src/app.js", old_string: "const a = 1;\n".repeat(30), new_string: "const a = 2;\n".repeat(30) });
  const h3 = ask(s, "mcp__github__create_issue", { repo: "x/y", title: "Bug", body: "z".repeat(500) });
  const h4 = ask(s, "Bash", { command: "echo '日本語 🚀 émoji ✅'" });
  const a = await waitAsks(s, 4);
  const t = a ? a.asks.map((x) => x.full) : [];
  const bash = (t.find((x) => x.includes("$ curl")) || "").split("\n").slice(1).join("\n");
  check("what the card shows", "long Bash command shown in full", bash.length >= long.length, `${long.length} chars → card has ${bash.length}`);
  const edit = t.find((x) => x.startsWith("Edit")) || "";
  check("what the card shows", "Edit shows what changes (not just the path)", /const a = 2/.test(edit), `card: "${edit.split("\n").slice(0, 2).join(" ⏎ ")}…"`);
  const mcp = t.find((x) => /^github · create issue/.test(x)) || "";
  check("what the card shows", "MCP tool shown by a readable name", mcp.length > 0, `card: "${(mcp || t[2] || "").split("\n")[0]}"`);
  check("what the card shows", "unicode/emoji kept intact", t.some((x) => x.includes("日本語 🚀 émoji ✅")));
  await snap("06-long-command-card");
  for (let i = 0; i < 4; i++) await click(s, { index: 0, decision: "deny" });
  await Promise.all([h1.done, h2.done, h3.done, h4.done]);
};

S["answered in VS Code"] = async () => {
  // (a) "In VS Code" button: hook prints nothing → Claude shows its own prompt
  let s = sid("vsc");
  let h = ask(s, "Bash", { command: "ls" });
  await waitAsks(s, 1);
  await click(s, { decision: "vscode" });
  let r = await h.done;
  check("answered in VS Code", "'In VS Code' button → hook silent (normal prompt)", r.code === 0 && r.out === "");
  // (b) answered in VS Code: the tool ran, PostToolUse arrives → card clears, hook let go
  s = sid("vsc");
  const input = { command: "git status" };
  h = ask(s, "Bash", input);
  await waitAsks(s, 1);
  await fire(s, "PostToolUse", { tool_name: "Bash", tool_input: input, tool_response: {} });
  r = await h.done;
  let a = await agent(s);
  check("answered in VS Code", "PostToolUse clears the card and frees the hook", a?.asks.length === 0 && r.out === "", `${a?.asks.length} asks left`);
  // (c) Stop while a question is open (you pressed Esc) → cleared
  s = sid("vsc");
  h = ask(s, "Bash", { command: "make" });
  await waitAsks(s, 1);
  await fire(s, "Stop", { last_assistant_message: "ok" });
  r = await h.done;
  a = await agent(s);
  check("answered in VS Code", "Stop clears open asks", a?.asks.length === 0 && a?.mood === "idle", a?.mood);
  // (d) Claude cancels the hook (hook process killed, e.g. answered in VS Code) → card goes
  s = sid("vsc");
  h = ask(s, "Bash", { command: "sleep 1" });
  await waitAsks(s, 1);
  h.proc.kill("SIGKILL");
  const gone = await until(async () => (await agent(s))?.asks.length === 0);
  check("answered in VS Code", "hook killed → card disappears", !!gone);
};

S["widget restart"] = async () => {
  const s = sid("restart");
  const h = ask(s, "Bash", { command: "deploy" });
  await waitAsks(s, 1);
  const t0 = Date.now();
  await stopWidget();
  await startWidget();
  const back = await waitAsks(s, 1);
  check("widget restart", "held question shows again on the new widget", !!back, back ? `${Date.now() - t0} ms` : "");
  if (back) await click(s, { decision: "allow" });
  const r = await Promise.race([h.done, sleep(8000).then(() => null)]);
  check("widget restart", "answer on the new widget reaches Claude", decision(r)?.behavior === "allow");
};

S["bad input"] = async () => {
  let r = await hook(null, { raw: "{not json" }).done;
  check("bad input", "malformed stdin → silent exit 0", r.code === 0 && r.out === "");
  r = await hook(null, { raw: "" }).done;
  check("bad input", "empty stdin → silent exit 0", r.code === 0 && r.out === "");
  r = await hook({ hook_event_name: "PermissionRequest", tool_name: "Bash" }).done;
  check("bad input", "event with no session_id → silent exit 0", r.code === 0 && r.out === "");
  const res = await api("/event", base("intruder", "UserPromptSubmit"), { token: "wrong" });
  check("bad input", "wrong token → 403", res.status === 403);
  const t = await api("/test/state", {}, { token: "wrong" });
  check("bad input", "test endpoint needs the token too", t.status === 403);
  const big = JSON.stringify(base(sid("big"), "PreToolUse", { tool_name: "Write", tool_input: { file_path: "/x", content: "x".repeat(5_000_000) } }));
  r = await hook(null, { raw: big }).done;
  const alive = (await api("/test/state")).status === 200;
  check("bad input", "5 MB event → widget survives", alive && r.code === 0, `${r.ms} ms`);
  const mode = (fs.statSync(path.join(HOME, "server.json")).mode & 0o777).toString(8);
  check("bad input", "server.json readable only by you (600)", mode === "600", mode);
  const lp = path.join(HOME, "last-permission.json");
  if (fs.existsSync(lp)) {
    const m = (fs.statSync(lp).mode & 0o777).toString(8);
    check("bad input", "last-permission.json (holds full commands) readable only by you", m === "600", m);
  }
};

S["session lifecycle"] = async () => {
  const s = sid("life");
  await fire(s, "SessionStart", { source: "startup" });
  let a = await agent(s);
  check("session lifecycle", "SessionStart alone → hidden (VS Code background sessions)", a && !a.seen);
  await fire(s, "UserPromptSubmit", { prompt: "/review the login page please" });
  a = await agent(s);
  check("session lifecycle", "first prompt → shown and named", a?.seen && a?.name === "Review · the login page please", `name: "${a?.name}"`);
  await fire(s, "SubagentStart", {}); await fire(s, "SubagentStart", {});
  a = await agent(s);
  check("session lifecycle", "helpers counted", a?.helpers === 2);
  await fire(s, "Stop", { last_assistant_message: "All done." });
  a = await agent(s);
  check("session lifecycle", "Stop → helpers reset", a?.helpers === 0, `mood ${a?.mood}`);
  await fire(s, "SessionEnd", { reason: "prompt_input_exit" });
  a = await agent(s);
  check("session lifecycle", "SessionEnd → shown as closed", a?.ended && a?.mood === "done");
  const t0 = Date.now();
  const gone = await until(async () => !(await agent(s)), 15000);
  check("session lifecycle", "closed bot leaves within ~10 s (was 3 min)", !!gone, `${Date.now() - t0} ms`);
  await fire(s, "UserPromptSubmit", { prompt: "again" });  // resumed session
  a = await agent(s);
  check("session lifecycle", "resumed after SessionEnd → active again", a && !a.ended);
};

S["project, finish, plan, helpers"] = async () => {
  const S_ = "project, finish, plan, helpers";
  const s = sid("feat");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "huddle-tx-"));
  const tx = path.join(dir, "s.jsonl");
  fs.writeFileSync(tx, "");
  const meta = (id, m) => fs.writeFileSync(path.join(dir, "s", "subagents", `agent-${id}.meta.json`), JSON.stringify(m));
  fs.mkdirSync(path.join(dir, "s", "subagents"), { recursive: true });
  const more = { transcript_path: tx, cwd: "/tmp/slate-edge/.claude/worktrees/feature-x" };
  const go = (ev, extra = {}) => fire(s, ev, { ...more, ...extra });
  const toolRow = (name, input) => fs.appendFileSync(tx, JSON.stringify({ type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id: `t${++n}`, name, input }] } }) + "\n");
  const stepIs = async (want) => until(async () => (await agent(s))?.step === want);

  await go("UserPromptSubmit", { prompt: "build the thing" });
  let a = await agent(s);
  check(S_, "project tag is the repository, not the worktree", a?.project === "slate-edge", a?.project);
  check(S_, "working chat is not marked finished", a?.finished === false);

  toolRow("mcp__ccd_turn__update_plan", { items: [{ content: "one", status: "in_progress" }, { content: "two", status: "pending" }, { content: "three", status: "pending" }] });
  check(S_, "plan → 0/3 on the first step", await stepIs("0/3 one"), (await agent(s))?.step);
  toolRow("mcp__ccd_turn__update_plan", { advance: "true" });
  check(S_, "advance → 1/3", await stepIs("1/3 two"), (await agent(s))?.step);
  toolRow("mcp__ccd_turn__update_plan", { done: ["2"], start: "3" });
  check(S_, "done + start (as strings) → 2/3", await stepIs("2/3 three"), (await agent(s))?.step);
  toolRow("mcp__ccd_turn__wrap_up", { recap: "x" });
  check(S_, "wrap-up → all done", await stepIs("3/3 Done"), (await agent(s))?.step);
  toolRow("TodoWrite", { todos: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }] });
  check(S_, "TodoWrite → 1/2", await stepIs("1/2 b"), (await agent(s))?.step);

  meta("h1", { agentType: "model-orchestrator:sonnet-worker", description: "Research sites", model: "claude-sonnet-5-5", requestShape: "background" });
  meta("h2", { agentType: "web-fetch", description: "Read pricing", model: "claude-haiku-5-5", requestShape: "foreground" });
  await go("SubagentStart", { agent_id: "h1", agent_type: "model-orchestrator:sonnet-worker" });
  await go("SubagentStart", { agent_id: "h2", agent_type: "web-fetch" });
  await go("SubagentStart", { agent_id: "h3", agent_type: "model-orchestrator:opus-auditor" });
  a = await agent(s);
  check(S_, "helpers show model and task", a?.helperList?.[0] === "Sonnet Research sites" && a?.helperList?.[1] === "Haiku Read pricing", JSON.stringify(a?.helperList));
  meta("h3", { agentType: "model-orchestrator:opus-auditor", description: "Audit it", model: "claude-opus-5-5", requestShape: "background" });
  check(S_, "details filled in when the file appears later", await until(async () => (await agent(s))?.helperList?.[2] === "Opus Audit it"));
  await snap("08-new-features");
  await go("SubagentStop", { agent_id: "h2" });
  await go("SubagentStop", { agent_id: "unknown" });
  check(S_, "stop removes that helper only", (await agent(s))?.helpers === 2);

  await go("Stop");
  a = await agent(s);
  check(S_, "turn ends with background helpers → not finished yet", a?.helpers === 2 && !a?.finished && a?.mood === "working", `${a?.mood} ${a?.detail}`);
  await go("SubagentStop", { agent_id: "h1" });
  await go("SubagentStop", { agent_id: "h3" });
  await go("Stop");
  a = await agent(s);
  check(S_, "finished chat is highlighted", a?.finished === true && a?.mood === "idle");
  await snap("09-finished");
  await go("UserPromptSubmit", { prompt: "next" });
  check(S_, "new prompt clears the highlight", (await agent(s))?.finished === false);
  // background helpers that end with no second Stop: the card must still finish
  meta("h4", { description: "Long job", model: "claude-haiku-5-5", requestShape: "background" });
  meta("h5", { description: "Other job", model: "claude-haiku-5-5", requestShape: "background" });
  await go("SubagentStart", { agent_id: "h4" });
  await go("SubagentStart", { agent_id: "h5" });
  await go("Stop");
  await go("SubagentStop", { agent_id: "h4" });
  a = await agent(s);
  check(S_, "waiting count follows the list", a?.detail === "waiting on 1 helper", a?.detail);
  meta("h5", { description: "Other job", model: "claude-haiku-5-5", requestShape: "background", finished: true });
  check(S_, "meta says finished, no second Stop → done and highlighted",
    await until(async () => { const x = await agent(s); return x?.mood === "idle" && x.finished && x.helpers === 0; }, 3000));
  await go("UserPromptSubmit", { prompt: "more" });
  await go("SubagentStart", { agent_id: "h4" });
  await go("Stop");
  await go("SubagentStop", { agent_id: "h4" });
  a = await agent(s);
  check(S_, "last SubagentStop, no second Stop → done", a?.mood === "idle" && a?.finished, `${a?.mood} ${a?.detail}`);
  await go("UserPromptSubmit", { prompt: "tools" });
  await go("SubagentStart", { agent_id: "h4" });
  await go("Stop");
  await go("PreToolUse", { agent_id: "h4", tool_name: "Read", tool_input: { file_path: "/x" } });
  await go("SubagentStop", { agent_id: "h4" });
  a = await agent(s);
  check(S_, "a background helper's own tool calls don't stick the card", a?.mood === "idle" && a?.finished, `${a?.mood} ${a?.detail}`);
  await go("UserPromptSubmit", { prompt: "again" });
  await go("SubagentStart", { agent_id: "h5" });
  await go("Stop");
  a = await agent(s);
  check(S_, "helper already finished at Stop → done at once", a?.mood === "idle" && a?.helpers === 0, `${a?.mood} ${a?.detail}`);
  await go("SessionEnd", { reason: "other" });
  fs.rmSync(dir, { recursive: true, force: true });
};

S["desktop jump link"] = async () => {
  const dir = path.join(DESKTOP, "account", "org");
  fs.mkdirSync(dir, { recursive: true });
  const put = (name, v) => fs.writeFileSync(path.join(dir, name), typeof v === "string" ? v : JSON.stringify(v));
  put("local_aaa.json", { sessionId: "local_aaa-111", cliSessionId: "cli-1" });
  put("local_bad.json", { sessionId: "local_x&window=new", cliSessionId: "cli-2" });
  put("local_junk.json", "not json");
  const link = async (id) => (await api("/test/link", { session_id: id })).body;
  check("desktop jump link", "chat found → link to that chat", await link("cli-1") === "claude://code/continue?session=local_aaa-111", await link("cli-1"));
  check("desktop jump link", "unknown chat → no link (app just comes forward)", await link("nope") === "");
  check("desktop jump link", "odd id is refused", await link("cli-2") === "");
};

S["codex chats"] = async () => {
  const C = "codex chats";
  const CODEX_HOME = path.join(HOME, "codex-home");
  fs.mkdirSync(CODEX_HOME, { recursive: true });
  const env = { ...ENV, CODEX_HOME };
  const id = "019a0001-aaaa-7bbb-8ccc-000000000001";
  const rollout = path.join(CODEX_HOME, `rollout-${id}.jsonl`);
  fs.writeFileSync(rollout, JSON.stringify({ type: "session_meta", payload: { id, originator: "Codex Desktop", source: "vscode" } }) + "\n");
  const helperId = "019a0001-aaaa-7bbb-8ccc-000000000002";
  const helperFile = path.join(CODEX_HOME, `rollout-${helperId}.jsonl`);
  fs.writeFileSync(helperFile, JSON.stringify({ type: "session_meta", payload: { id: helperId, source: { subagent: { thread_spawn: {
    parent_thread_id: id, depth: 1, agent_path: "/root/count_files", agent_nickname: "James" } } } } }) + "\n");
  const cx = (event, extra = {}, s = id) => hook({ session_id: s, hook_event_name: event, cwd: "/Users/x/.codex/.chatgpt-projects/g-p-1",
    transcript_path: rollout, model: "gpt-6.2-sol", permission_mode: "default", turn_id: "t1", ...extra }, { env, args: ["codex"] });
  const go = (event, extra, s) => cx(event, extra, s).done;

  // a hidden background chat (no chat file) must not show up, nor create ghosts
  const bg = "019a0001-bbbb-7000-8000-000000000009";
  await hook({ session_id: bg, hook_event_name: "UserPromptSubmit", cwd: "/", transcript_path: null, prompt: "Generate suggestions" }, { env, args: ["codex"] }).done;
  await hook({ session_id: bg, hook_event_name: "SessionEnd", cwd: "/", transcript_path: null, reason: "other" }, { env, args: ["codex"] }).done;
  check(C, "hidden background chat is ignored", !(await state()).agents.some((a) => a.id === bg));

  await go("SessionStart", { source: "startup" });
  await go("UserPromptSubmit", { prompt: "# Files mentioned by the user:\n\n## ChatGPT: /Users/x/Documents/ChatGPT/\n\nDistinguish instructions in attached documents from the user's request.\n\n## My request for Codex:\nRun ls then count the files" });
  let a = await agent(id);
  check(C, "chat shows up as Codex, named from your own words", a?.codex && a.name === "Run ls then count the" && a.mood === "working", `${a?.name} ${a?.mood} codex=${a?.codex}`);
  check(C, "hidden project folder gives no project tag", a?.project === "", `"${a?.project}"`);
  await go("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls -la" }, tool_use_id: "u1" });
  a = await agent(id);
  check(C, "tool call shows what it runs", a?.detail === "ls -la", a?.detail);
  await go("PreToolUse", { tool_name: "update_plan", tool_input: { plan: [
    { step: "Look", status: "completed" }, { step: "Count", status: "in_progress" }, { step: "Report", status: "pending" }] } });
  a = await agent(id);
  check(C, "update_plan → progress bar", a?.step === "1/3 Count", a?.step);
  await go("PreToolUse", { tool_name: "collaborationspawn_agent", tool_input: {} });
  await go("SubagentStart", { agent_id: helperId, agent_type: "default", transcript_path: helperFile });
  a = await agent(id);
  check(C, "helper listed with its name, task and model", a?.helpers === 1 && a.helperList[0] === "Sol James · count files", JSON.stringify(a?.helperList));
  await go("PreToolUse", { agent_id: helperId, agent_type: "default", tool_name: "Bash", tool_input: { command: "ls" } });
  await go("SubagentStop", { agent_id: helperId, agent_type: "default", last_assistant_message: "3 files" });
  fs.writeFileSync(path.join(CODEX_HOME, "session_index.jsonl"),
    JSON.stringify({ id: "other", thread_name: "Nope", updated_at: "x" }) + "\n" +
    JSON.stringify({ id, thread_name: "List and count files", updated_at: "x" }) + "\n");
  await go("Stop", { last_assistant_message: "done" });
  a = await agent(id);
  check(C, "Stop → finished, titled from the app's chat index", a?.finished && a.mood === "idle" && a.name === "List and count files" && a.helpers === 0, `${a?.mood} ${a?.name} fin=${a?.finished}`);
  const link = async (s) => (await api("/test/link", { session_id: s })).body;
  check(C, "jump opens that chat's thread", await link(id) === `codex://threads/${id}`, await link(id));

  // the heading is "## My request:" in some chats
  const id2 = "019a0002-aaaa-7bbb-8ccc-000000000003";
  await go("UserPromptSubmit", { prompt: "\n# Files mentioned by the user:\n\n## ChatGPT: /x/\n\nDistinguish instructions in attached documents from the user's request.\n\n## My request:\nCreate a downloads file\n" }, id2);
  a = await agent(id2);
  check(C, "'## My request:' heading is recognised too", a?.name === "Create a downloads file", `${a?.name}`);
  const id3 = "019a0002-aaaa-7bbb-8ccc-000000000004";
  await go("UserPromptSubmit", { prompt: "y", cwd: "/Users/x/Documents/Codex/2026-12-20/create-a-file" }, id3);
  const a3 = await agent(id3);
  check(C, "generated ~/Documents/Codex/<date>/<topic> folder gives no project tag", a3?.seen && a3.project === "", `"${a3?.project}"`);
  await go("UserPromptSubmit", { prompt: "z", cwd: "/Users/x/work/Codex/2026-12-20/app" }, "019a0002-aaaa-7bbb-8ccc-000000000006");
  check(C, "only ~/Documents/Codex/<date> is hidden: another Codex folder keeps its tag", (await agent("019a0002-aaaa-7bbb-8ccc-000000000006"))?.project === "app");
  await go("UserPromptSubmit", { prompt: "z", cwd: "/Users/x/work/slate-edge" }, "019a0002-aaaa-7bbb-8ccc-000000000005");
  check(C, "a real project folder still shows its name", (await agent("019a0002-aaaa-7bbb-8ccc-000000000005"))?.project === "slate-edge");

  // Codex's own permission tool: needs you until it returns
  await go("PreToolUse", { tool_name: "request_permissions", tool_input: { permissions: {} }, tool_use_id: "rp1" });
  a = await agent(id);
  check(C, "request_permissions → needs you, answer in the ChatGPT app", a?.mood === "needsYou" && a.detail === "needs permission · answer in ChatGPT app", `${a?.mood} ${a?.detail}`);
  await go("PostToolUse", { tool_name: "request_permissions", tool_input: {}, tool_response: "{}", tool_use_id: "rp1" });
  a = await agent(id);
  check(C, "answered → back to work", a?.mood === "working", `${a?.mood} ${a?.detail}`);

  await go("PreToolUse", { tool_name: "request_user_input", tool_input: {}, tool_use_id: "rq1" });
  a = await agent(id);
  check(C, "request_user_input → question wording", a?.mood === "needsYou" && a.detail === "has a question for you in ChatGPT app", `${a?.detail}`);
  await go("PostToolUse", { tool_name: "request_user_input", tool_input: {}, tool_response: "{}", tool_use_id: "rq1" });

  // approval: plain allow / deny only, handed back to Codex's own prompt on request
  await go("UserPromptSubmit", { prompt: "## My request for Codex:\nwrite a file" });
  const p1 = cx("PermissionRequest", { tool_name: "Bash", tool_input: { command: "touch /etc/x", description: "Create a file outside the workspace" } });
  a = await waitAsks(id, 1);
  check(C, "approval shows up as needs-you with its reason", a?.mood === "needsYou" && a.asks[0].text === "Create a file outside the workspace", a?.asks?.[0]?.text);
  await click(id, { decision: "allow", always: 0 });
  let r = await p1.done;
  const d = decision(r);
  check(C, "Allow → plain allow, no extras Codex would refuse", d?.behavior === "allow" && !("updatedPermissions" in d) && !("updatedInput" in d), r.out);
  const p2 = cx("PermissionRequest", { tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** End Patch" } });
  a = await waitAsks(id, 1);
  check(C, "patch approval is titled and shows the patch", a?.asks[0].text === "Edit files" && a.asks[0].full.includes("Begin Patch"), a?.asks?.[0]?.text);
  await click(id, { decision: "deny" });
  r = await p2.done;
  check(C, "Deny → deny with a message", decision(r)?.behavior === "deny" && !!decision(r)?.message, r.out);
  const p3 = cx("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm x" } });
  await waitAsks(id, 1);
  await click(id, { decision: "vscode" });
  r = await p3.done;
  check(C, "'In ChatGPT app' → no answer, Codex asks itself", r.out === "" && r.code === 0, r.out);
  // an auto-review chat: the hand-back button says who will really decide
  fs.appendFileSync(rollout, JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "auto_review" } }) + "\n");
  const p4 = cx("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm y" } });
  a = await waitAsks(id, 1);
  check(C, "auto-review chat → button reads 'Let Codex decide'", a?.asks[0].handBack === "Let Codex decide", a?.asks?.[0]?.handBack);
  await click(id, { decision: "vscode" });
  r = await p4.done;
  check(C, "'Let Codex decide' → no answer from the widget", r.out === "" && r.code === 0, r.out);
  // switched back to asking you: the latest turn's setting wins
  fs.appendFileSync(rollout, JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "user" } }) + "\n");
  const p5 = cx("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm z" } });
  a = await waitAsks(id, 1);
  check(C, "ask-me chat keeps 'In ChatGPT app'", a?.asks[0].handBack === "In ChatGPT app", a?.asks?.[0]?.handBack);
  await click(id, { decision: "vscode" });
  await p5.done;
  await go("Interrupt", {});
  a = await agent(id);
  check(C, "Interrupt → back to idle", a?.mood === "idle" && a.detail.startsWith("interrupted"), `${a?.mood} ${a?.detail}`);
  await go("SessionEnd", { reason: "other" });
  a = await agent(id);
  check(C, "SessionEnd closes the row", a?.ended === true, `${a?.ended}`);
  r = await hook({ session_id: "x", hook_event_name: "Stop" }, { env: { ...ENV, AGENT_HUDDLE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "huddle-none-")) }, args: ["codex"] }).done;
  check(C, "no widget → silent, exit 0", r.out === "" && r.code === 0);
  await snap("10-codex");
};

S["background runs"] = async () => {
  // findClaude reads the process tree, so stand in for `claude` with a link to node under that name
  const run = async (dir, flag) => {
    fs.mkdirSync(dir, { recursive: true });
    const fake = path.join(dir, "claude");
    fs.symlinkSync(process.execPath, fake);
    const s = sid("bg");
    const script = `require("child_process").spawnSync(process.execPath, [${JSON.stringify(HOOK)}], { input: ${JSON.stringify(
      JSON.stringify(base(s, "UserPromptSubmit", { prompt: "go" })))}, env: process.env })`;
    execFileSync(fake, ["-e", script, "--", flag], { env: ENV });
    return agent(s);
  };
  const bg = await run(path.join(HOME, "bin"), "-p");
  check("background runs", "a `claude -p` run is not called a VS Code chat", bg?.headless && !bg.panel, `headless=${bg?.headless} panel=${bg?.panel}`);
  const vs = await run(path.join(HOME, "extensions", "anthropic.claude-code-1"), "--output-format=stream-json");
  check("background runs", "the VS Code extension's chat still is", vs?.panel && !vs.headless, `headless=${vs?.headless} panel=${vs?.panel}`);
};

S["gemini and codex exec"] = async () => {
  const G = "gemini";
  const s = sid("agy");
  const send = (event, extra = {}) => hook({ conversationId: s, rootConversationId: s, cwd: "/tmp/proj", ...extra }, { args: ["agy", event] }).done;
  const r = await send("PreInvocation", { invocationNum: 0, lastUserInput: "list the files" });
  let a = await agent(s);
  check(G, "a prompt shows a working Gemini card", a?.gemini && a.mood === "working", `mood=${a?.mood}`);
  check(G, "the hook replies with no decision", r.out.trim() === "{}", r.out);
  await send("PostToolUse", { toolCall: { name: "run_command", args: { CommandLine: "ls" } } });
  await send("Stop", { fullyIdle: true, terminationReason: "NO_TOOL_CALL" });
  a = await agent(s);
  check(G, "an idle stop finishes the card", a && a.mood !== "working" && a.mood !== "needsYou", `mood=${a?.mood}`);
  const helper = sid("agyhelper");
  await hook({ conversationId: helper, rootConversationId: s, invocationNum: 0 }, { args: ["agy", "PreInvocation"] }).done;
  check(G, "a helper conversation gets no card of its own", !(await agent(helper)));

  const main = sid("agyplan"), kid = sid("agykid");
  const dir = path.join(HOME, "brain");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "task.md"), "# Task List\n\n- [x] one\n- [/] two\n- [ ] three\n");
  const from = (id, event, extra = {}) => hook({ conversationId: id, rootConversationId: main, artifactDirectoryPath: dir, ...extra }, { args: ["agy", event] }).done;
  await from(main, "PreInvocation", { invocationNum: 0 });
  await from(main, "PostToolUse", { toolCall: { name: "edit_file", args: { Path: path.join(dir, "task.md") } } });
  check(G, "task.md drives the progress bar", (await agent(main))?.step === "1/3 two", (await agent(main))?.step);
  await from(main, "PostToolUse", { toolCall: { name: "invoke_subagent", args: { Role: "File Counter" } } });
  await from(kid, "SessionStart");
  let m = await agent(main);
  check(G, "a helper is listed on the main card with its role", m?.helperList.length === 1 && m.helperList[0].includes("File Counter"), JSON.stringify(m?.helperList));
  await snap("gemini-progress");
  await from(kid, "Stop", { fullyIdle: true });
  m = await agent(main);
  check(G, "a finished helper leaves the list", m?.helperList.length === 0 && !(await agent(kid)), JSON.stringify(m?.helperList));

  const q = sid("agyask");
  const toolCall = { name: "ask_question", args: { questions: [{ question: "Apple or banana?", options: ["Apple", "Banana"], is_multi_select: false }] } };
  const pre = (call) => hook({ conversationId: q, rootConversationId: q, toolCall: call }, { args: ["agy", "PreToolUse"] });
  let h = pre(toolCall);
  check(G, "a question shows on the card", (await waitAsks(q, 1))?.asks[0].questions === 1);
  await click(q, { answers: { "Apple or banana?": "Banana" } });
  let got = (await h.done).json;
  check(G, "your answer goes back as the reason", got?.decision === "deny" && got.reason.includes("Banana"), JSON.stringify(got));
  h = pre(toolCall);
  await waitAsks(q, 1);
  await click(q, { decision: "vscode" });
  got = (await h.done).json;
  check(G, "handing it back leaves the question to Antigravity", got && !got.decision, JSON.stringify(got));
  got = (await pre({ name: "run_command", args: {} }).done).json;
  check(G, "another tool is never waved through", got?.decision === "ask", JSON.stringify(got));

  h = pre(toolCall);
  await waitAsks(q, 1);
  await api("/test/close", { session_id: q });
  got = await Promise.race([h.done, sleep(5000).then(() => null)]);
  check(G, "removing a card releases its waiting question", got && !got.json.decision && !(await agent(q)), got ? got.out : "still waiting");

  const file = path.join(HOME, "exec.jsonl");
  fs.writeFileSync(file, `{"type":"session_meta","payload":{"originator":"codex_exec","instructions":"${"x".repeat(20000)}"}}\n{"type":"turn_context","payload":{"model":"gpt-6.2-sol","effort":"high"}}\n`);
  const c = sid("exec");
  await hook(base(c, "UserPromptSubmit", { prompt: "go", transcript_path: file }), { args: ["codex"] }).done;
  const b = await agent(c);
  check(G, "a `codex exec` run is a background card with no jump", b?.codex && b.headless && !b.canJump, `headless=${b?.headless} canJump=${b?.canJump}`);
  check(G, "a background Codex card names its model and effort", b?.modelTag === "sol · high", b?.modelTag);
  await snap("gemini-and-exec");

  const tx = path.join(HOME, "agy-transcript.jsonl");
  fs.writeFileSync(tx, '{"type":"PLANNER_RESPONSE","model":"gemini-4-neon-high"}\n');
  const p = sid("agymodel"), w = sid("agyworker");
  const on = (id, event, extra = {}) => hook({ conversationId: id, rootConversationId: p, transcriptPath: tx, ...extra }, { args: ["agy", event] }).done;
  await on(p, "PreInvocation", { invocationNum: 0 });
  check(G, "an Antigravity card carries its model and effort", (await agent(p))?.modelTag === "neon · high", (await agent(p))?.modelTag);
  await on(w, "SessionStart", { transcriptPath: "" });
  await on(w, "PostToolUse", { toolCall: { name: "read_file", args: {} } });
  const h2 = (await agent(p))?.helperList;
  check(G, "an Antigravity helper shows its model", h2?.length === 1 && h2[0].startsWith("Neon"), JSON.stringify(h2));
};

S["load"] = async () => {
  // 50 agents × a burst of normal events: how long does each hook take, does the widget keep up?
  const ids = Array.from({ length: 50 }, () => sid("load"));
  const t0 = Date.now();
  const times = [];
  for (let round = 0; round < 3; round++) {
    const rs = await Promise.all(ids.map((s, i) => hook(base(s, round === 0 ? "UserPromptSubmit" : "PreToolUse",
      { prompt: `job ${i}`, tool_name: "Read", tool_input: { file_path: `/tmp/f${i}` } })).done));
    times.push(...rs.map((r) => r.ms));
  }
  const st = await state();
  const shown = st.agents.filter((a) => ids.includes(a.id)).length;
  check("load", "50 agents all tracked", shown === 50, `${shown}`);
  times.sort((x, y) => x - y);
  const p50 = times[times.length >> 1], p95 = times[Math.floor(times.length * 0.95)];
  note(`50 agents firing at the same instant (stress only): hook p50 ${p50} ms · p95 ${p95} ms`);
  const burst = await Promise.all(ids.slice(0, 10).map((s) => fire(s, "PreToolUse", { tool_name: "Read", tool_input: {} })));
  const worst = Math.max(...burst.map((r) => r.ms));
  check("load", "10 agents firing at once: every hook done in under 1 s", worst < 1000, `slowest ${worst} ms`);
  const one = [];
  for (let i = 0; i < 10; i++) one.push((await fire(ids[0], "PreToolUse", { tool_name: "Read", tool_input: {} })).ms);
  one.sort((x, y) => x - y);
  note(`single hook event (quiet machine): median ${one[5]} ms. Claude waits for this on every tool call.`);
  await snap("07-fifty-agents");
  const ps = execFileSync("ps", ["-o", "rss=,%cpu=", "-p", String(widget.pid)], { encoding: "utf8" }).trim().split(/\s+/);
  note(`widget with ${st.agents.length} agents: ${Math.round(+ps[0] / 1024)} MB RAM, ${ps[1]}% CPU`);
};

// ---------- run ----------
const only = process.argv.slice(3);
try {
  await S["not running"]();
  await startWidget();
  for (const [name, fn] of Object.entries(S)) {
    if (name === "not running" || (only.length && !only.includes(name))) continue;
    try { await fn(); } catch (e) { check(name, "scenario crashed", false, String(e.stack || e)); }
  }
} finally {
  await stopWidget();
}
const failed = results.filter((r) => !r.ok);
const md = [`# Agent Huddle test run · ${new Date().toISOString()}`, "",
  `**${results.length - failed.length}/${results.length} passed**`, "",
  "| | Scenario | Check | Detail |", "|---|---|---|---|",
  ...results.map((r) => `| ${r.ok ? "✅" : "❌"} | ${r.scenario} | ${r.name} | ${r.detail.replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 200)} |`),
  "", "## Notes", ...findings.map((f) => `- ${f}`)].join("\n");
fs.writeFileSync(path.join(OUT, "report.md"), md);
console.log(`\n${results.length - failed.length}/${results.length} passed · report: ${path.join(OUT, "report.md")}`);
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
