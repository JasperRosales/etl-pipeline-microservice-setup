// Services tab: one row per service (health, uptime, what it did last) and
// an output pane with the selected service's log or the last job's output.

"use strict";

const path = require("path");
const { c, ANSI, accent, box, tail, wrap, short, spin, fmtUptime, ago, status } = require("./term");
const { formatEvent } = require("../../services/shared/log-format");
const { currentSource } = require("../../services/extractor/source");

const shortBatch = (id) => (id ? `…${String(id).slice(-6)}` : "");
// The extractor's counts: "410 loaded · 2 rejected · 0 duplicate".
const tally = (e, color = true) => {
  const paint = (n, fn) => (color && n ? fn(String(n)) : String(n ?? 0));
  return `${paint(e.loaded ?? e.rows, c.green)} loaded · ${paint(e.rejected, c.red)} rejected · ${paint(e.duplicate, c.yellow)} duplicate`;
};

// Turns a service's latest work event (logs/<service>.jsonl) into a short
// indicator: what it produced the last time it was called.
const INDICATORS = {
  extract: (e) => `${tally(e)} · batch ${shortBatch(e.batch_id)}`,
  extract_blocked: (e) => `${c.red("✗ REJECTED")} · ${tally(e)}`,
  extract_duplicate: (e) => c.dim(`= ${tally(e, false)} · ${(e.earlier || "").toLowerCase()} …${String(e.batch_id).slice(-6)}`),
  extract_failed: (e) => c.red(`✗ cannot read source: ${short(e.message || "", 24)}`),
  transform: (e) => `${e.rows_in}→${e.rows_out}${e.rejected ? ` · ${c.yellow(`${e.rejected} rej`)}` : ""} · ${status(e.status)}`,
  load: (e) =>
    e.status === "SKIPPED"
      ? c.dim(`= skipped, already loaded · batch ${shortBatch(e.batch_id)}`)
      : `${status(e.status)}${e.status === "SUCCESS" ? ` +${e.inserted} ~${e.updated} =${e.unchanged}` : ""}${e.rejected ? ` · ${c.yellow(`${e.rejected} rej`)}` : ""}${e.duration_ms !== undefined ? ` · ${e.duration_ms}ms` : ""}`,
  load_approved: (e) => `${status(e.status)} approved · batch ${shortBatch(e.batch_id)}`,
  batch_rejected_by_reviewer: (e) => c.red(`✗ rejected by ${e.reviewed_by} · ${shortBatch(e.batch_id)}`),
  report: (e) => `${e.date}: ${e.transactions_count} sales`,
  notify: (e) => `${e.delivered === false ? c.yellow("undelivered ") : ""}${short(e.subject, 34)}`,
  pipeline_ok: (e) => c.green(`✓ +${e.sales_inserted} new · ${e.sales_updated} upd`) + c.dim(` · ${e.duration_ms}ms`),
  batch_unchanged: (e) => c.dim(`= unchanged · batch ${shortBatch(e.batch_id)}`),
  batch_held: () => c.yellow("⏸ batch held for review (tab 2)"),
  batch_rejected: (e) => c.red(`✗ batch rejected: ${short(e.reason || "", 26)}`),
  batch_failed: (e) => c.red(`✗ failed, rolled back (try ${e.attempts})`),
  cron_scheduled: (e) => c.dim(`waiting · cron ${e.cron}`),
  tick_skipped: () => c.yellow("tick skipped (run busy)"),
  retry: (e) => c.yellow(`retry ${e.attempt}: ${short(e.target, 18)}`),
};
const QUIET = new Set(["startup", "shutdown", "extract_rejected"]);

function indicator(logDir, name) {
  const lines = tail(path.join(logDir, `${name}.jsonl`), 200);
  let errors = 0;
  let found = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    let e;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    // Only this run of the service. The scheduler logs cron_scheduled just
    // before its startup line, so look one line further for it.
    if (e.event === "startup") {
      if (!found && i > 0 && lines[i - 1].includes('"cron_scheduled"')) found = JSON.parse(lines[i - 1]);
      break;
    }
    if (e.level === "error") errors++;
    if (!found && !QUIET.has(e.event)) found = e;
  }
  if (!found) return c.dim("no activity yet");
  let text;
  if (INDICATORS[found.event]) text = INDICATORS[found.event](found);
  else if (found.level === "error") text = c.red(`✗ ${found.event}: ${short(found.message || found.error || "", 28)}`);
  else text = found.event;
  const errText = errors && found.level !== "error" ? c.red(` ${errors} err`) : "";
  return `${text}${errText} ${c.dim(ago(found.ts))}`;
}

// .out.log lines are already readable (services/shared/log-format.js); drop
// the date to save width. Lines from before that format are JSON: format them
// the same way.
const DATED = /^\d{4}-\d{2}-\d{2} (?=\d{2}:\d{2}:\d{2} )/;
function prettyLog(line) {
  if (!line.startsWith("{")) return line.replace(DATED, "");
  try {
    return formatEvent(JSON.parse(line), { withDate: false });
  } catch {
    return line;
  }
}

const GOOD = /\b(PASS|OK|UP|DONE|SUCCESS|APPROVED|ok)\b/;
const BAD = /\b(FAIL|DOWN|FAILED|REJECTED|ROLLED_BACK|not ok)\b/;
const WARN = /\b(WARNING|HELD|HOLD|MANUAL_REVIEW|SKIPPED)\b/;

function outputLines(state, logDir, SERVICES, max, w) {
  if (state.out === "job" && state.job) {
    return wrap(state.job.lines, w).map((l) => (BAD.test(l) ? c.red(l) : WARN.test(l) ? c.yellow(l) : GOOD.test(l) ? c.green(l) : l));
  }
  const name = SERVICES[state.sel];
  const plain = (l) => prettyLog(l).replace(ANSI, "");
  const err = wrap(tail(path.join(logDir, `${name}.err.log`), max).map(plain), w).map(c.red);
  const level = (l) => (/^\d{2}:\d{2}:\d{2} WARN /.test(l) ? c.yellow(l) : /^\d{2}:\d{2}:\d{2} ERROR/.test(l) ? c.red(l) : l);
  const out = wrap(tail(path.join(logDir, `${name}.out.log`), max).map(plain), w).map(level);
  return [...out, ...err];
}

// Returns the rows for the services tab, filling `height` lines.
function servicesView({ state, svc, config, W, height }) {
  const pids = svc.readPids();
  const rows = svc.SERVICES.map((n, i) => {
    const h = state.health[n] || {};
    const pid = pids[n];
    const dot = state.busy.has(n) ? c.yellow(spin()) : h.ok ? c.green("●") : svc.alive(pid) ? c.yellow("◐") : c.red("○");
    const sel = i === state.sel;
    const port = c.dim(`:${config.services[n].port}`);
    const name = sel ? c.bold(accent(`▶ ${n.padEnd(11)}`)) : `  ${n.padEnd(11)}`;
    const wide = W >= 70;
    return `${name} ${dot} ${wide ? `${port} ` : ""}${c.dim(fmtUptime(h.uptime).padEnd(5))} ${indicator(config.logDir, n)}`;
  });
  // The file the extractor reads (key v): highlighted when it is not CSV_PATH.
  const src = currentSource(config);
  const srcText = src.chosen ? c.yellow(`source ${src.rel.replace(/^data\//, "")}`) : c.dim(`source ${src.rel.replace(/^data\//, "")}`);
  const top = box("Services", `${srcText}${c.dim(` · review ≥${Math.round(config.reviewRejectRatio * 100)}% · reject ≥${Math.round(config.maxRejectRatio * 100)}%`)}`, rows, W);

  const selName = svc.SERVICES[state.sel];
  const selPid = pids[selName];
  let title;
  let note;
  if (state.out === "job" && state.job) {
    title = state.job.title;
    note = state.job.proc ? c.yellow(`${spin()} running`) : state.job.code === 0 ? c.green("✓ ok") : c.red(`✗ exit ${state.job.code}`);
  } else {
    title = `${selName} log`;
    note = c.dim(svc.alive(selPid) ? `pid ${selPid}` : state.health[selName] && state.health[selName].ok ? "started elsewhere" : "stopped");
  }
  const paneH = Math.max(3, height - top.length - 2);
  const all = outputLines(state, config.logDir, svc.SERVICES, paneH + 500, W - 4);
  state.scrollMax = Math.max(0, all.length - paneH);
  state.scroll = Math.min(state.scroll, state.scrollMax);
  if (state.scroll) note += c.dim(` ↑${state.scroll}`);
  const end = all.length - state.scroll;
  const pane = all.slice(Math.max(0, end - paneH), end);
  while (pane.length < paneH) pane.push("");
  return [...top, ...box(title, note, pane, W)];
}

module.exports = { servicesView, indicator };
