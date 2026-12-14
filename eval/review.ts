#!/usr/bin/env bun
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import type { EvalRunReport, HumanReview } from "./types.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNS_DIR = join(REPO_ROOT, "eval", "runs");
const DEFAULT_PORT = 4321;

type RunEntry = {
  id: string;
  fileName: string;
  fullPath: string;
  report: EvalRunReport;
};

function parseCli(argv: string[]): { explicitFile: string | null; port: number } {
  let explicitFile: string | null = null;
  let port = DEFAULT_PORT;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port" || arg === "-p") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 0 || value > 65535) {
        throw new Error("--port must be an integer between 0 and 65535");
      }
      port = value;
    } else if (arg === "--help" || arg === "-h") {
      console.log("usage: bun eval/review.ts [path-to-run.json] [--port 4321]");
      process.exit(0);
    } else if (arg && !arg.startsWith("-")) {
      explicitFile = resolve(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { explicitFile, port };
}

function loadRuns(explicitFile: string | null): Map<string, RunEntry> {
  mkdirSync(RUNS_DIR, { recursive: true });
  const paths: string[] = [];
  if (explicitFile !== null) {
    if (!existsSync(explicitFile)) throw new Error(`Run file not found: ${explicitFile}`);
    paths.push(explicitFile);
  }
  const files = readdirSync(RUNS_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .reverse();
  for (const file of files) {
    const full = join(RUNS_DIR, file);
    if (!paths.includes(full)) paths.push(full);
  }

  const entries = new Map<string, RunEntry>();
  for (const fullPath of paths) {
    try {
      const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as EvalRunReport;
      if (!parsed || typeof parsed.runId !== "string" || !Array.isArray(parsed.scenarios)) continue;
      if (!parsed.reviews || typeof parsed.reviews !== "object") parsed.reviews = {};
      const key = basename(fullPath);
      if (!entries.has(key)) {
        entries.set(key, {
          id: parsed.runId,
          fileName: key,
          fullPath,
          report: parsed,
        });
      }
    } catch {
      continue;
    }
  }
  return entries;
}

function summarizeRun(entry: RunEntry) {
  const reviews = Object.values(entry.report.reviews ?? {});
  const humanPass = reviews.filter((r) => r.verdict === "pass").length;
  const humanFail = reviews.filter((r) => r.verdict === "fail").length;
  return {
    fileName: entry.fileName,
    runId: entry.report.runId,
    startedAt: entry.report.startedAt,
    model: entry.report.model,
    reasoningEffort: entry.report.reasoningEffort,
    simModel: entry.report.simModel,
    summary: entry.report.summary,
    humanPass,
    humanFail,
  };
}

function saveReview(
  entry: RunEntry,
  scenarioId: string,
  verdict: "pass" | "fail" | null,
  comment: string,
): HumanReview {
  const current = JSON.parse(readFileSync(entry.fullPath, "utf8")) as EvalRunReport;
  if (!current.reviews || typeof current.reviews !== "object") current.reviews = {};
  const review: HumanReview = {
    verdict,
    comment,
    updatedAt: new Date().toISOString(),
  };
  if (verdict === null && comment.trim() === "") {
    delete current.reviews[scenarioId];
  } else {
    current.reviews[scenarioId] = review;
  }
  const tmpPath = `${entry.fullPath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(current, null, 2)}\n`);
  renameSync(tmpPath, entry.fullPath);
  entry.report = current;
  return review;
}

const HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>mac-texting Eval Review</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f5f5f7;
  --panel: #ffffff;
  --panel-alt: #f2f2f7;
  --border: #d8d8de;
  --ink: #111114;
  --muted: #666670;
  --blue: #007aff;
  --green: #1f8a3c;
  --green-soft: rgba(31, 138, 60, 0.14);
  --red: #d93025;
  --red-soft: rgba(217, 48, 37, 0.14);
  --amber: #b35400;
  --amber-soft: rgba(255, 149, 0, 0.16);
  --parent-bg: #e9e9eb;
  --parent-ink: #111114;
  --ai-bg: #fff1dc;
  --ai-ink: #2b1a00;
  --auto-bg: #ffffff;
  --auto-border: #c7c7cc;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0c0c0e;
    --panel: #18181b;
    --panel-alt: #222227;
    --border: #303038;
    --ink: #f4f4f6;
    --muted: #9a9aa6;
    --blue: #0a84ff;
    --green: #30d158;
    --green-soft: rgba(48, 209, 88, 0.18);
    --red: #ff453a;
    --red-soft: rgba(255, 69, 58, 0.18);
    --amber: #ff9f0a;
    --amber-soft: rgba(255, 159, 10, 0.18);
    --parent-bg: #2a2a30;
    --parent-ink: #f4f4f6;
    --ai-bg: #3b2a12;
    --ai-ink: #fff3e0;
    --auto-bg: #18181b;
    --auto-border: #484852;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 14px/1.45 -apple-system, BlinkMacSystemFont, system-ui, "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
}
.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 10px 16px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
}
.brand {
  font-weight: 700;
  font-size: 15px;
  letter-spacing: -0.01em;
}
select, button, textarea {
  font: inherit;
  color: inherit;
}
.run-select {
  min-width: 240px;
  max-width: 420px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--panel-alt);
}
.meta-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  flex: 1;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: var(--panel-alt);
  color: var(--muted);
  border: 1px solid transparent;
}
.pill.pass { background: var(--green-soft); color: var(--green); }
.pill.fail { background: var(--red-soft); color: var(--red); }
.pill.warn { background: var(--amber-soft); color: var(--amber); }
.pill.blue { background: rgba(0, 122, 255, 0.14); color: var(--blue); }
.btn {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--panel-alt);
  font-weight: 600;
  cursor: pointer;
}
.btn:hover { filter: brightness(0.96); }
.btn.primary { background: var(--blue); border-color: var(--blue); color: #fff; }
.btn.pass-on { background: var(--green); border-color: var(--green); color: #fff; }
.btn.fail-on { background: var(--red); border-color: var(--red); color: #fff; }
.layout {
  display: grid;
  grid-template-columns: 310px 1fr;
  min-height: calc(100vh - 54px);
}
@media (max-width: 900px) {
  .layout { grid-template-columns: 1fr; }
  .sidebar { max-height: 320px; border-right: 0; border-bottom: 1px solid var(--border); }
}
.sidebar {
  background: var(--panel);
  border-right: 1px solid var(--border);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}
.filters {
  display: flex;
  gap: 4px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  position: sticky;
  top: 0;
  background: var(--panel);
}
.filter-btn {
  flex: 1;
  padding: 5px 6px;
  border-radius: 7px;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.filter-btn.active { background: var(--panel-alt); color: var(--ink); }
.scenario-list {
  list-style: none;
  margin: 0;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.scenario-item {
  width: 100%;
  text-align: left;
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: transparent;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.scenario-item:hover { background: var(--panel-alt); }
.scenario-item.selected { background: var(--panel-alt); border-color: var(--blue); }
.scenario-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
}
.dot.pass { background: var(--green); }
.dot.fail { background: var(--red); }
.scenario-id {
  font-weight: 600;
  font-size: 13px;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.scenario-title {
  font-size: 12px;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.main {
  padding: 16px 20px 48px;
  max-width: 980px;
  width: 100%;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.card {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px 16px;
}
.detail-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
}
.detail-title { font-size: 18px; font-weight: 700; margin: 0 0 4px; }
.detail-sub { font-size: 12px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 8px; }
.review-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.review-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.comment-input {
  width: 100%;
  min-height: 62px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--panel-alt);
  resize: vertical;
}
.save-status { font-size: 12px; color: var(--muted); margin-left: auto; }
.section-label {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
  margin: 0 0 8px;
}
.checks-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.check-pill {
  padding: 4px 10px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
}
.check-pill.pass { background: var(--green-soft); color: var(--green); }
.check-pill.fail { background: var(--red-soft); color: var(--red); }
.facts-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}
.kv-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
}
.kv-row { display: flex; gap: 8px; }
.kv-key { color: var(--muted); min-width: 96px; font-weight: 600; }
.cal-item {
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--panel-alt);
  font-size: 12px;
  margin-bottom: 6px;
}
.cal-item.booked { border-left: 3px solid var(--green); }
.cal-item.seeded { border-left: 3px solid var(--muted); opacity: 0.85; }
.timeline {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.msg-row {
  display: flex;
  flex-direction: column;
  max-width: 78%;
}
.msg-row.parent { align-self: flex-start; align-items: flex-start; }
.msg-row.ai, .msg-row.auto, .msg-row.operator { align-self: flex-end; align-items: flex-end; }
.msg-author {
  font-size: 11px;
  font-weight: 700;
  margin: 0 8px 2px;
  color: var(--muted);
}
.msg-author.ai { color: var(--amber); }
.bubble {
  padding: 9px 13px;
  border-radius: 17px;
  font-size: 15px;
  line-height: 1.38;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.bubble.parent { background: var(--parent-bg); color: var(--parent-ink); }
.bubble.ai { background: var(--ai-bg); color: var(--ai-ink); }
.bubble.auto { background: var(--auto-bg); color: var(--ink); border: 1px solid var(--auto-border); }
.bubble.operator { background: var(--blue); color: #fff; }
.msg-meta {
  font-size: 11px;
  color: var(--muted);
  margin: 2px 8px 0;
}
.inline-pill-wrap {
  align-self: center;
  max-width: 92%;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}
.tool-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--panel-alt);
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  cursor: pointer;
}
.tool-btn:hover { border-color: var(--blue); color: var(--ink); }
.tool-detail {
  width: 100%;
  max-width: 680px;
  background: var(--panel-alt);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.event-line {
  font-size: 12px;
  color: var(--muted);
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--panel-alt);
}
.event-line.alert { background: var(--amber-soft); color: var(--amber); font-weight: 600; }
.event-line.handoff { background: var(--red-soft); color: var(--red); font-weight: 600; }
.empty {
  padding: 48px 24px;
  text-align: center;
  color: var(--muted);
}
.kb-hints {
  font-size: 11px;
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  line-height: 1.5;
}
.kb-hints kbd {
  display: inline-block;
  padding: 0 5px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--panel-alt);
  color: var(--ink);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  font-weight: 600;
}
.toast {
  position: fixed;
  bottom: 20px;
  left: 50%;
  transform: translateX(-50%) translateY(12px);
  background: var(--ink);
  color: var(--panel);
  padding: 8px 14px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.16s ease, transform 0.16s ease;
  z-index: 40;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
}
.toast.show {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}
</style>
</head>
<body>
<header class="topbar">
  <span class="brand">mac-texting evals</span>
  <select id="runSelect" class="run-select"></select>
  <div id="runMeta" class="meta-strip"></div>
  <button id="copyBtn" class="btn primary" type="button">Copy feedback (y)</button>
</header>
<div class="layout">
  <aside class="sidebar">
    <div class="filters">
      <button class="filter-btn active" data-filter="all" type="button">All</button>
      <button class="filter-btn" data-filter="auto_fail" type="button">Auto fail</button>
      <button class="filter-btn" data-filter="unreviewed" type="button">To review</button>
      <button class="filter-btn" data-filter="human_fail" type="button">My fails</button>
    </div>
    <ul id="scenarioList" class="scenario-list"></ul>
  </aside>
  <main id="detail" class="main"></main>
</div>
<div id="toast" class="toast" aria-live="polite"></div>
<script>
const state = {
  runs: [],
  currentFile: null,
  report: null,
  selectedId: null,
  filter: "all",
  expandedTools: new Set(),
};

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtTime(iso) {
  if (!iso) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function fmtShortTime(iso) {
  if (!iso) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

async function fetchRuns() {
  const res = await fetch("/api/runs");
  const data = await res.json();
  state.runs = data.runs || [];
  renderRunSelector();
  if (!state.currentFile && state.runs.length > 0) {
    await selectRun(data.defaultFile || state.runs[0].fileName);
  } else if (state.runs.length === 0) {
    document.getElementById("detail").innerHTML =
      '<div class="empty">No eval runs found in eval/runs/. Run <code>bun eval/run.ts</code> first.</div>';
  }
}

async function selectRun(fileName) {
  state.currentFile = fileName;
  state.expandedTools.clear();
  const res = await fetch("/api/runs/" + encodeURIComponent(fileName));
  if (!res.ok) return;
  state.report = await res.json();
  if (!state.report.reviews) state.report.reviews = {};
  const list = filteredScenarios();
  if (!list.some((s) => s.id === state.selectedId)) {
    state.selectedId = list[0]?.id ?? state.report.scenarios[0]?.id ?? null;
  }
  renderAll();
}

function renderRunSelector() {
  const sel = document.getElementById("runSelect");
  sel.innerHTML = state.runs
    .map((r) => {
      const label = r.runId + " (" + r.summary.passed + "/" + r.summary.total + " · " + r.reasoningEffort + ")";
      const selected = r.fileName === state.currentFile ? " selected" : "";
      return '<option value="' + esc(r.fileName) + '"' + selected + ">" + esc(label) + "</option>";
    })
    .join("");
}

function renderTopMeta() {
  const wrap = document.getElementById("runMeta");
  const report = state.report;
  if (!report) {
    wrap.innerHTML = "";
    return;
  }
  const reviews = Object.values(report.reviews || {});
  const hPass = reviews.filter((r) => r.verdict === "pass").length;
  const hFail = reviews.filter((r) => r.verdict === "fail").length;
  wrap.innerHTML = [
    '<span class="pill">' + esc(report.model) + "</span>",
    '<span class="pill blue">effort: ' + esc(report.reasoningEffort) + "</span>",
    '<span class="pill ' + (report.summary.failed === 0 ? "pass" : "fail") + '">auto ' + report.summary.passed + "/" + report.summary.total + "</span>",
    '<span class="pill">reviewed ' + (hPass + hFail) + "/" + report.summary.total + " (✓" + hPass + " ✗" + hFail + ")</span>",
    '<span class="pill">' + Math.round((report.summary.totalInputTokens + report.summary.totalOutputTokens) / 1000) + "k tok</span>",
  ].join("");
}

function filteredScenarios() {
  if (!state.report) return [];
  return state.report.scenarios.filter((s) => {
    const rev = state.report.reviews?.[s.id];
    if (state.filter === "auto_fail") return !s.passed;
    if (state.filter === "unreviewed") return !rev || !rev.verdict;
    if (state.filter === "human_fail") return rev?.verdict === "fail";
    return true;
  });
}

function renderSidebar() {
  const ul = document.getElementById("scenarioList");
  const list = filteredScenarios();
  if (list.length === 0) {
    ul.innerHTML = '<li class="empty">No matching scenarios</li>';
    return;
  }
  ul.innerHTML = list
    .map((s) => {
      const rev = state.report.reviews?.[s.id];
      const badge =
        rev?.verdict === "pass"
          ? '<span class="pill pass">PASS</span>'
          : rev?.verdict === "fail"
            ? '<span class="pill fail">FAIL</span>'
            : "";
      const selected = s.id === state.selectedId ? " selected" : "";
      return (
        '<li><button type="button" class="scenario-item' +
        selected +
        '" data-id="' +
        esc(s.id) +
        '"><div class="scenario-row"><span class="dot ' +
        (s.passed ? "pass" : "fail") +
        '"></span><span class="scenario-id">' +
        esc(s.id) +
        '</span><span class="pill">' +
        esc(s.language) +
        "</span>" +
        badge +
        '</div><div class="scenario-title">' +
        esc(s.title) +
        "</div></button></li>"
      );
    })
    .join("");
}

function buildTimeline(s) {
  const items = [];
  for (const m of s.messages) {
    items.push({ kind: "message", at: m.at, order: 1, id: "m-" + m.id, data: m });
  }
  for (const tc of s.toolCalls) {
    if (tc.name === "send_message") continue;
    items.push({ kind: "tool", at: tc.startedAt, order: 0, id: "t-" + tc.callId, data: tc });
  }
  for (const ev of s.events) {
    if (ev.event === "lead_received") continue;
    items.push({ kind: "event", at: ev.at, order: 2, id: "e-" + ev.id, data: ev });
  }
  items.sort((a, b) => a.at.localeCompare(b.at) || a.order - b.order);
  return items;
}

function renderDetail() {
  const container = document.getElementById("detail");
  if (!state.report || !state.selectedId) {
    container.innerHTML = '<div class="empty">Select a scenario from the left.</div>';
    return;
  }
  const s = state.report.scenarios.find((item) => item.id === state.selectedId);
  if (!s) {
    container.innerHTML = '<div class="empty">Scenario not found.</div>';
    return;
  }
  const rev = state.report.reviews?.[s.id] || { verdict: null, comment: "" };
  const failedChecks = s.checks.filter((c) => !c.passed);
  const checksCardHtml =
    failedChecks.length === 0
      ? ""
      : '<section class="card"><div class="section-label">Failed automated checks</div><div class="checks-grid">' +
        failedChecks
          .map(
            (c) =>
              '<span class="check-pill fail" title="' +
              esc(c.detail) +
              '">✗ ' +
              esc(c.name) +
              ": " +
              esc(c.detail) +
              "</span>",
          )
          .join("") +
        "</div></section>";

  const fieldsEntries = Object.entries(s.fields || {});
  const fieldsCardHtml =
    fieldsEntries.length === 0
      ? ""
      : '<div class="card"><div class="section-label">Saved contact fields</div><div class="kv-list">' +
        fieldsEntries
          .map(([k, v]) => '<div class="kv-row"><span class="kv-key">' + esc(k) + "</span><span>" + esc(v) + "</span></div>")
          .join("") +
        "</div></div>";

  const calCardHtml =
    s.calendarEvents.length === 0
      ? ""
      : '<div class="card"><div class="section-label">Calendar events (Central Time)</div>' +
        s.calendarEvents
          .map((ev) => {
            const cls = ev.seeded ? "seeded" : "booked";
            const tag = ev.seeded ? "busy" : "BOOKED";
            return (
              '<div class="cal-item ' +
              cls +
              '"><strong>[' +
              tag +
              "] " +
              esc(ev.title || "(busy)") +
              "</strong> (" +
              esc(ev.calendar) +
              ")<br>" +
              esc(fmtTime(ev.start)) +
              " → " +
              esc(fmtTime(ev.end)) +
              (ev.notes ? '<br><span class="muted">' + esc(ev.notes) + "</span>" : "") +
              "</div>"
            );
          })
          .join("") +
        "</div>";

  const factsSectionHtml =
    fieldsCardHtml || calCardHtml ? '<section class="facts-grid">' + fieldsCardHtml + calCardHtml + "</section>" : "";

  const timelineHtml = buildTimeline(s)
    .map((item) => {
      if (item.kind === "message") {
        const m = item.data;
        const label = m.author === "parent" ? "Parent" : m.author === "auto" ? "Auto greeting" : m.author === "ai" ? "AI" : "Alex";
        const routeNote = m.route === "sms" ? " · green" : "";
        return (
          '<div class="msg-row ' +
          esc(m.author) +
          '"><div class="msg-author ' +
          esc(m.author) +
          '">' +
          label +
          '</div><div class="bubble ' +
          esc(m.author) +
          '">' +
          esc(m.text) +
          '</div><div class="msg-meta">' +
          esc(fmtShortTime(m.at)) +
          (m.delivery ? " · " + esc(m.delivery) : "") +
          routeNote +
          "</div></div>"
        );
      }
      if (item.kind === "tool") {
        const tc = item.data;
        const open = state.expandedTools.has(tc.callId);
        const argsText = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments, null, 2);
        return (
          '<div class="inline-pill-wrap"><button type="button" class="tool-btn" data-tool="' +
          esc(tc.callId) +
          '">⚙ ' +
          esc(tc.name) +
          " " +
          (open ? "▾" : "▸") +
          "</button>" +
          (open
            ? '<div class="tool-detail">args: ' + esc(argsText) + "\n\noutput: " + esc(tc.output ?? "(null)") + "</div>"
            : "") +
          "</div>"
        );
      }
      const ev = item.data;
      const cls =
        ev.event === "ai_alerted_operator"
          ? " alert"
          : ev.event === "ai_handed_off" || ev.event === "taken_over"
            ? " handoff"
            : "";
      return '<div class="inline-pill-wrap"><div class="event-line' + cls + '">' + esc(ev.text) + "</div></div>";
    })
    .join("");

  container.innerHTML =
    '<section class="card">' +
    '<div class="detail-head">' +
    '<div><h1 class="detail-title">' +
    esc(s.title) +
    '</h1><div class="detail-sub">' +
    "<span><code>" +
    esc(s.id) +
    "</code></span>" +
    "<span>" +
    esc(s.phone) +
    "</span>" +
    "<span>lang: " +
    esc(s.language) +
    "</span>" +
    "<span>stop: " +
    esc(s.stopReason) +
    "</span>" +
    "<span>" +
    (s.durationMs / 1000).toFixed(1) +
    "s</span>" +
    "<span>in " +
    s.usage.inputTokens +
    " / out " +
    s.usage.outputTokens +
    " tok</span>" +
    (s.heldByOperator ? '<span class="pill warn">Held by Alex</span>' : "") +
    "</div></div>" +
    '<span class="pill ' +
    (s.passed ? "pass" : "fail") +
    '">' +
    (s.passed ? "AUTO PASS" : "AUTO FAIL") +
    "</span>" +
    "</div>" +
    '<div class="review-box">' +
    '<div class="review-actions">' +
    '<button type="button" id="passBtn" class="btn ' +
    (rev.verdict === "pass" ? "pass-on" : "") +
    '">Pass (q / p)</button>' +
    '<button type="button" id="failBtn" class="btn ' +
    (rev.verdict === "fail" ? "fail-on" : "") +
    '">Fail (f / ;)</button>' +
    '<button type="button" id="clearBtn" class="btn">Clear (x)</button>' +
    '<span id="saveStatus" class="save-status">' +
    (rev.updatedAt ? "Saved " + esc(fmtShortTime(rev.updatedAt)) : "Not reviewed") +
    "</span>" +
    "</div>" +
    '<div class="kb-hints">' +
    '<span>Left hand: <kbd>a</kbd><kbd>d</kbd> prev/next · <kbd>w</kbd><kbd>s</kbd> scroll · <kbd>q</kbd> pass+next · <kbd>f</kbd> fail · <kbd>e</kbd> note</span>' +
    '<span>Right hand: <kbd>←</kbd><kbd>→</kbd> prev/next · <kbd>↑</kbd><kbd>↓</kbd> scroll · <kbd>p</kbd> pass+next · <kbd>;</kbd> fail · <kbd>↵</kbd> note · <kbd>esc</kbd> save</span>' +
    "</div>" +
    '<textarea id="commentInput" class="comment-input" placeholder="Notes for the next prompt-tuning round... (Esc to save & return to nav)">' +
    esc(rev.comment || "") +
    "</textarea>" +
    "</div>" +
    "</section>" +
    checksCardHtml +
    '<section class="card"><div class="section-label">Conversation transcript</div><div class="timeline">' +
    timelineHtml +
    "</div></section>" +
    factsSectionHtml;

  document.getElementById("passBtn").onclick = () =>
    persistReview(s.id, "pass", document.getElementById("commentInput").value, { advance: false });
  document.getElementById("failBtn").onclick = () =>
    persistReview(s.id, "fail", document.getElementById("commentInput").value, { advance: false });
  document.getElementById("clearBtn").onclick = () => persistReview(s.id, null, "", { advance: false });
  const textarea = document.getElementById("commentInput");
  textarea.onblur = () => {
    const existing = state.report.reviews?.[s.id] || { verdict: null, comment: "" };
    if (textarea.value !== (existing.comment || "")) {
      persistReview(s.id, existing.verdict, textarea.value, { advance: false });
    }
  };
  textarea.onkeydown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      const existing = state.report.reviews?.[s.id] || { verdict: null, comment: "" };
      if (textarea.value !== (existing.comment || "")) {
        persistReview(s.id, existing.verdict, textarea.value, { advance: false });
        showToast("Note saved");
      }
      textarea.blur();
    } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      const existing = state.report.reviews?.[s.id] || { verdict: null, comment: "" };
      persistReview(s.id, existing.verdict, textarea.value, { advance: false });
      showToast("Note saved");
      textarea.blur();
    }
  };
}

let toastTimer = null;
function showToast(message) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = message;
  el.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove("show");
  }, 1400);
}

function focusScenario(id) {
  state.selectedId = id;
  renderSidebar();
  renderDetail();
  window.scrollTo({ top: 0, behavior: "instant" });
  const active = document.querySelector('.scenario-item[data-id="' + CSS.escape(id) + '"]');
  if (active) active.scrollIntoView({ block: "nearest" });
}

function stepScenario(delta) {
  const list = filteredScenarios();
  if (list.length === 0) return false;
  const idx = list.findIndex((s) => s.id === state.selectedId);
  const nextIdx = idx < 0 ? 0 : idx + delta;
  if (nextIdx >= 0 && nextIdx < list.length) {
    focusScenario(list[nextIdx].id);
    return true;
  }
  return false;
}

async function persistReview(scenarioId, verdict, comment, opts = {}) {
  const beforeList = filteredScenarios();
  const beforeIdx = beforeList.findIndex((s) => s.id === scenarioId);
  const nextIdIfKept = beforeIdx >= 0 && beforeIdx + 1 < beforeList.length ? beforeList[beforeIdx + 1].id : null;

  const statusEl = document.getElementById("saveStatus");
  if (statusEl) statusEl.textContent = "Saving...";
  const res = await fetch("/api/review", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      file: state.currentFile,
      scenarioId,
      verdict,
      comment,
    }),
  });
  if (!res.ok) {
    if (statusEl) statusEl.textContent = "Save failed";
    showToast("Save failed");
    return;
  }
  const saved = await res.json();
  if (!state.report.reviews) state.report.reviews = {};
  if (verdict === null && comment.trim() === "") {
    delete state.report.reviews[scenarioId];
  } else {
    state.report.reviews[scenarioId] = saved.review;
  }

  if (opts.advance) {
    const afterList = filteredScenarios();
    if (nextIdIfKept && afterList.some((s) => s.id === nextIdIfKept)) {
      state.selectedId = nextIdIfKept;
    } else if (afterList.length > 0 && !afterList.some((s) => s.id === scenarioId)) {
      state.selectedId = afterList[Math.min(beforeIdx, afterList.length - 1)].id;
    }
    renderTopMeta();
    renderSidebar();
    renderDetail();
    window.scrollTo({ top: 0, behavior: "instant" });
    const active = state.selectedId
      ? document.querySelector('.scenario-item[data-id="' + CSS.escape(state.selectedId) + '"]')
      : null;
    if (active) active.scrollIntoView({ block: "nearest" });
    showToast(state.selectedId !== scenarioId ? "Passed → next" : "Passed (last one!)");
    return;
  }

  renderTopMeta();
  renderSidebar();
  renderDetail();
}

function buildFeedbackSummary() {
  const r = state.report;
  if (!r) return "";
  const lines = [
    "Eval feedback for " + r.runId + " (" + r.model + ", effort=" + r.reasoningEffort + ")",
    "Auto pass: " + r.summary.passed + "/" + r.summary.total,
    "",
  ];
  const flagged = r.scenarios.filter((s) => {
    const rev = r.reviews?.[s.id];
    return !s.passed || rev?.verdict === "fail" || Boolean(rev?.comment?.trim());
  });
  if (flagged.length === 0) {
    lines.push("All scenarios passed with no review comments.");
    return lines.join("\n");
  }
  for (const s of flagged) {
    const rev = r.reviews?.[s.id];
    const verdict = rev?.verdict ? "operator=" + rev.verdict : "operator=unreviewed";
    const failedChecks = s.checks.filter((c) => !c.passed).map((c) => c.name + " (" + c.detail + ")");
    lines.push("- " + s.id + " [auto=" + (s.passed ? "pass" : "fail") + ", " + verdict + "]");
    if (failedChecks.length > 0) lines.push("  auto-fails: " + failedChecks.join("; "));
    if (rev?.comment?.trim()) lines.push("  note: " + rev.comment.trim().replace(/\s+/g, " "));
  }
  return lines.join("\n");
}

function renderAll() {
  renderRunSelector();
  renderTopMeta();
  renderSidebar();
  renderDetail();
}

document.getElementById("runSelect").onchange = (event) => {
  selectRun(event.target.value);
};

document.getElementById("copyBtn").onclick = async () => {
  const text = buildFeedbackSummary();
  if (!text) return;
  await navigator.clipboard.writeText(text);
  const btn = document.getElementById("copyBtn");
  btn.textContent = "Copied!";
  showToast("Feedback summary copied");
  setTimeout(() => {
    btn.textContent = "Copy feedback (y)";
  }, 1500);
};

document.querySelector(".filters").onclick = (event) => {
  const btn = event.target.closest(".filter-btn");
  if (!btn) return;
  state.filter = btn.dataset.filter;
  for (const el of document.querySelectorAll(".filter-btn")) {
    el.classList.toggle("active", el === btn);
  }
  const list = filteredScenarios();
  if (!list.some((s) => s.id === state.selectedId)) {
    state.selectedId = list[0]?.id ?? null;
  }
  renderSidebar();
  renderDetail();
};

document.getElementById("scenarioList").onclick = (event) => {
  const btn = event.target.closest(".scenario-item");
  if (!btn) return;
  focusScenario(btn.dataset.id);
};

document.getElementById("detail").onclick = (event) => {
  const btn = event.target.closest(".tool-btn");
  if (!btn) return;
  const id = btn.dataset.tool;
  if (state.expandedTools.has(id)) state.expandedTools.delete(id);
  else state.expandedTools.add(id);
  renderDetail();
};

document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const tag = document.activeElement?.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return;
  const key = event.key;
  const lower = key.toLowerCase();
  if (lower === "s" || lower === "k" || key === "ArrowDown") {
    event.preventDefault();
    window.scrollBy({ top: 260, behavior: "smooth" });
  } else if (lower === "w" || lower === "i" || key === "ArrowUp") {
    event.preventDefault();
    window.scrollBy({ top: -260, behavior: "smooth" });
  } else if (lower === "d" || lower === "l" || key === "ArrowRight") {
    event.preventDefault();
    stepScenario(1);
  } else if (lower === "a" || lower === "j" || key === "ArrowLeft") {
    event.preventDefault();
    stepScenario(-1);
  } else if ((lower === "q" || lower === "p" || key === "1" || key === ".") && state.selectedId) {
    event.preventDefault();
    const comment = document.getElementById("commentInput")?.value ?? "";
    persistReview(state.selectedId, "pass", comment, { advance: true });
  } else if ((lower === "f" || key === ";" || key === "2" || key === ",") && state.selectedId) {
    event.preventDefault();
    const comment = document.getElementById("commentInput")?.value ?? "";
    persistReview(state.selectedId, "fail", comment, { advance: false });
    showToast("Marked Fail — press e or Enter to add a note");
  } else if ((lower === "e" || (key === "c") || key === "Enter" || key === "/") && state.selectedId) {
    event.preventDefault();
    const textarea = document.getElementById("commentInput");
    if (textarea) {
      textarea.scrollIntoView({ behavior: "smooth", block: "center" });
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }
  } else if ((lower === "x" || key === "0") && state.selectedId) {
    event.preventDefault();
    persistReview(state.selectedId, null, "", { advance: false });
    showToast("Cleared");
  } else if (lower === "y" || key === "C") {
    event.preventDefault();
    document.getElementById("copyBtn")?.click();
  }
});

fetchRuns();
</script>
</body>
</html>`;

async function main(): Promise<void> {
  const { explicitFile, port } = parseCli(process.argv.slice(2));
  const defaultFileName = explicitFile ? basename(explicitFile) : null;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/") {
        return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (request.method === "GET" && url.pathname === "/api/runs") {
        const entries = loadRuns(explicitFile);
        const runs = [...entries.values()].map(summarizeRun);
        return Response.json({
          defaultFile:
            defaultFileName && entries.has(defaultFileName)
              ? defaultFileName
              : (runs[0]?.fileName ?? null),
          runs,
        });
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/runs/")) {
        const fileName = decodeURIComponent(url.pathname.slice("/api/runs/".length));
        const entries = loadRuns(explicitFile);
        const entry = entries.get(fileName);
        if (!entry) return Response.json({ error: "not_found" }, { status: 404 });
        return Response.json(entry.report);
      }
      if (request.method === "POST" && url.pathname === "/api/review") {
        const body = (await request.json()) as {
          file?: unknown;
          scenarioId?: unknown;
          verdict?: unknown;
          comment?: unknown;
        };
        if (typeof body.file !== "string" || typeof body.scenarioId !== "string") {
          return Response.json({ error: "bad_request" }, { status: 400 });
        }
        const verdict =
          body.verdict === "pass" || body.verdict === "fail" || body.verdict === null
            ? body.verdict
            : undefined;
        if (verdict === undefined) {
          return Response.json({ error: "bad_verdict" }, { status: 400 });
        }
        const comment = typeof body.comment === "string" ? body.comment : "";
        const entries = loadRuns(explicitFile);
        const entry = entries.get(body.file);
        if (!entry) return Response.json({ error: "not_found" }, { status: 404 });
        const review = saveReview(entry, body.scenarioId, verdict, comment);
        return Response.json({ ok: true, review });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });

  console.log(`Eval review UI running at ${server.url.href}`);
  console.log(`Press Ctrl+C to stop.`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
