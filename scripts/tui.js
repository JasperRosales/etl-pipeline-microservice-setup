// Terminal UI for the local ETL stack. Four tabs:
//
//   1 Services  start/stop services, watch health and what each did last,
//               tail logs, run the pipeline, tests and DB scripts
//   2 Batches   every batch the loader has seen; approve or reject HELD ones
//   3 Checks    one batch's pre-load checks, per-table load log, post-load
//               checks and rejected rows
//   4 Sales     the warehouse in numbers: KPIs, trend, stores, payments,
//               products and plain-language insights (o opens the web dashboard)
//
//   npm run tui
//
// Works on Windows, Linux and macOS with no extra dependencies. Services are
// started and stopped the same way as start-etl.ps1 / stop-etl.ps1
// (scripts/tui/services.js), so either can stop what the other started.

"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

let config;
try {
  config = require("../services/shared/config");
} catch (err) {
  console.error(`[tui] ${err.message}`);
  process.exit(1);
}

const t = require("./tui/term");
const { createServices, openUrl, NODE } = require("./tui/services");
const { createData, RANGES } = require("./tui/data");
const { servicesView } = require("./tui/view-services");
const { batchesView, checksView, salesView } = require("./tui/view-data");
const { reviewerName, review } = require("./lib/review");
const logs = require("./lib/logs");
const { createLayout, TABS } = require("./tui/layout");

const { c, ESC } = t;
const ROOT = config.projectRoot;
fs.mkdirSync(config.logDir, { recursive: true });
fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

const DASHBOARD = `http://${config.host}:${config.services.reporter.port}/dashboard/`;
const REVIEWER = reviewerName();

const state = {
  tab: "services",
  sel: 0, // selected service
  batchSel: 0, // selected batch (Batches and Checks tabs)
  batchId: null, // follows the selected batch when new batches arrive
  rangeIdx: 1, // Sales tab range, index into RANGES
  sample: -1, // index into sampleCsvs() of the last test CSV run with v
  health: {}, // name -> { ok, uptime }
  out: "log", // services tab output pane: "log" (selected service) | "job"
  job: null, // { title, lines, proc, code }
  scroll: 0,
  scrollMax: 0,
  msg: "",
  busy: new Set(), // services being started/stopped
  dbReady: false,
  help: false,
  prompt: null, // { label, value, submit(value) } - one line of text input
  confirm: null, // { text, yes() } - y confirms, any other key cancels
};

const svc = createServices(config, state, () => render());
const data = createData(config);
const { header, tabBar, footer, helpView } = createLayout({ config, state, svc, data, reviewer: REVIEWER });

// ---------- data ----------
function refreshData() {
  const snap = data.refresh({ view: state.tab, batchId: state.batchId, range: RANGES[state.rangeIdx] });
  const i = state.batchId ? snap.batches.findIndex((b) => b.batch_id === state.batchId) : -1;
  if (i >= 0) state.batchSel = i;
  else if (snap.batches.length) {
    state.batchSel = Math.min(state.batchSel, snap.batches.length - 1);
    state.batchId = snap.batches[state.batchSel].batch_id;
    if (state.tab === "checks") data.refresh({ view: "checks", batchId: state.batchId, range: RANGES[state.rangeIdx] });
  }
}

function selectBatch(step) {
  const list = data.snap.batches;
  if (!list.length) return;
  state.batchSel = (state.batchSel + step + list.length) % list.length;
  state.batchId = list[state.batchSel].batch_id;
  state.scroll = 0;
  refreshData();
}

function setTab(tab) {
  state.tab = tab;
  state.help = false;
  state.scroll = 0;
  refreshData();
}

// ---------- jobs (pipeline, tests, scripts) ----------
function runJob(title, args) {
  if (state.job && state.job.proc) {
    state.msg = "a job is already running (c to cancel)";
    return;
  }
  const job = { title, lines: [], proc: null, code: null };
  const proc = spawn(NODE, args, { cwd: ROOT, windowsHide: true, env: { ...process.env, FORCE_COLOR: "0" } });
  job.proc = proc;
  let partial = "";
  const onData = (d) => {
    const parts = (partial + d.toString("utf8")).split(/\r?\n/);
    partial = parts.pop();
    job.lines.push(...parts);
    if (job.lines.length > 3000) job.lines.splice(0, job.lines.length - 3000);
    render();
  };
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);
  proc.on("close", (code) => {
    if (partial) job.lines.push(partial);
    job.proc = null;
    job.code = code;
    state.msg = code === 0 ? c.green(`${title}: done`) : c.red(`${title}: exit ${code}`);
    refreshData();
    render();
  });
  state.job = job;
  state.tab = "services";
  state.out = "job";
  state.help = false;
  state.scroll = 0;
  state.msg = `${title}: running...`;
}

const SAMPLE_DIR = path.join(ROOT, "data", "samples", "csv");
const sampleCsvs = () => {
  try {
    return fs.readdirSync(SAMPLE_DIR).filter((f) => f.endsWith(".csv")).sort();
  } catch {
    return [];
  }
};
const testFiles = () =>
  fs.readdirSync(path.join(ROOT, "test")).filter((f) => f.endsWith(".test.js")).map((f) => path.join("test", f));

// ---------- batch review ----------
async function decide(action, body) {
  state.msg = c.yellow(`${action === "approve" ? "approving" : "rejecting"} ${body.batch_id}...`);
  render();
  try {
    const { via, result } = await review(config, action, body);
    const how = via === "loader" ? "" : c.dim(" (loader not running: ran here)");
    state.msg = `${action === "approve" ? "approved" : "rejected"} ${body.batch_id}: ${t.status(result.status)}${result.reason ? c.dim(` ${result.reason}`) : ""}${how}`;
  } catch (err) {
    state.msg = c.red(`${action} failed: ${err.message}`);
  }
  refreshData();
}

function approveSelected() {
  const b = data.snap.batches[state.batchSel];
  if (!b) return;
  if (b.status !== "HELD") return void (state.msg = `${b.batch_id} is ${b.status}; only HELD batches can be approved`);
  state.confirm = {
    text: `Approve ${b.batch_id} as ${REVIEWER}? It loads now with its warnings accepted. y/n`,
    yes: () => decide("approve", { batch_id: b.batch_id, reviewer: REVIEWER }),
  };
}

function rejectSelected() {
  const b = data.snap.batches[state.batchSel];
  if (!b) return;
  if (!["HELD", "FAILED"].includes(b.status)) return void (state.msg = `${b.batch_id} is ${b.status}; only HELD or FAILED batches can be rejected`);
  state.prompt = {
    label: `Why reject …${b.batch_id.slice(-10)}?`,
    value: "",
    submit: (reason) => decide("reject", { batch_id: b.batch_id, reviewer: REVIEWER, reason }),
  };
}

async function openDashboard() {
  if (!(state.health.reporter && state.health.reporter.ok)) {
    state.msg = c.yellow(`the reporter is not running (start it on tab 1); dashboard: ${DASHBOARD}`);
    return;
  }
  const ok = await openUrl(DASHBOARD);
  state.msg = ok ? `opened ${DASHBOARD}` : `open ${DASHBOARD} in a browser`;
}

function render() {
  const W = process.stdout.columns || 80;
  const H = process.stdout.rows || 24;
  const top = [...header(W, H), ...tabBar(W)];
  const bottom = footer(W);
  const height = Math.max(6, H - top.length - bottom.length);
  const ctx = { state, svc, config, snap: data.snap, range: RANGES[state.rangeIdx], W, height };
  let main;
  if (state.help) main = helpView(W, height);
  else if (state.tab === "batches") main = batchesView(ctx);
  else if (state.tab === "checks") main = checksView(ctx);
  else if (state.tab === "sales") main = salesView(ctx);
  else main = servicesView(ctx);
  main = main.slice(0, height);
  while (main.length < height) main.push("");
  const frame = [...top, ...main, ...bottom].slice(0, H).map((r) => t.fit(r, W));
  process.stdout.write(`${ESC}H` + frame.join("\r\n") + `${ESC}J`);
}

// Animate spinners only while something is in progress.
setInterval(() => {
  if ((state.job && state.job.proc) || state.busy.size) render();
}, 120).unref();

// ---------- input ----------
let quitting = false;
function exit(code = 0) {
  process.stdout.write(`${ESC}?25h${ESC}?1049l`);
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  data.close();
  const running = svc.SERVICES.filter((n) => state.health[n] && state.health[n].ok).length;
  if (running) console.log(`${running} service(s) still running. Stop them with: npm run tui (z) or stop-etl.ps1`);
  process.exit(code);
}

function onPromptKey(key) {
  const p = state.prompt;
  if (key === "\x1b") state.prompt = null;
  else if (key === "\r" || key === "\n") {
    const value = p.value.trim();
    if (!value) return;
    state.prompt = null;
    return p.submit(value.slice(0, 500));
  } else if (key === "\x7f" || key === "\b") p.value = p.value.slice(0, -1);
  else if (key === "\x03") state.prompt = null;
  else if (key.length === 1 && key >= " ") p.value += key;
}

const TAB_KEYS = { 1: "services", 2: "batches", 3: "checks", 4: "sales" };

async function onKey(key) {
  if (quitting) return;
  if (state.prompt) {
    await onPromptKey(key);
    return render();
  }
  if (state.confirm) {
    const { yes } = state.confirm;
    state.confirm = null;
    if (key === "y" || key === "Y") await yes();
    else state.msg = "cancelled";
    return render();
  }
  const name = svc.SERVICES[state.sel];
  const up = key === "\x1b[A";
  const down = key === "\x1b[B";
  if (TAB_KEYS[key]) setTab(TAB_KEYS[key]);
  else if (key === "\t") setTab(TABS[(TABS.findIndex(([k]) => k === state.tab) + 1) % TABS.length][0]);
  else if (key === "\x1b[Z") setTab(TABS[(TABS.findIndex(([k]) => k === state.tab) + TABS.length - 1) % TABS.length][0]);
  else if (key === "?") state.help = !state.help;
  else if (key === "\x1b" && state.help) state.help = false;
  else if ((up || down) && state.tab === "services") {
    state.sel = (state.sel + (up ? svc.SERVICES.length - 1 : 1)) % svc.SERVICES.length;
    state.out = "log";
    state.scroll = 0;
  } else if ((up || down) && (state.tab === "batches" || state.tab === "checks")) selectBatch(up ? -1 : 1);
  else if ((key === "\x1b[C" || key === "\x1b[D") && state.tab === "sales") {
    state.rangeIdx = (state.rangeIdx + (key === "\x1b[C" ? 1 : RANGES.length - 1)) % RANGES.length;
    state.scroll = 0;
    refreshData();
  } else if (key === "k" || key === "\x1b[5~") state.scroll = state.tab === "services" ? state.scroll + 5 : Math.max(0, state.scroll - 5);
  else if (key === "j" || key === "\x1b[6~") state.scroll = state.tab === "services" ? Math.max(0, state.scroll - 5) : Math.min(state.scrollMax, state.scroll + 5);
  else if ((key === "\r" || key === "\n") && state.tab === "batches") setTab("checks");
  else if (key === "A" && state.tab === "batches") approveSelected();
  else if (key === "R" && state.tab === "batches") rejectSelected();
  else if (key === "p") runJob("pipeline", ["scripts/run-pipeline.js"]);
  else if (key === "f") runJob("pipeline --force", ["scripts/run-pipeline.js", "--force"]);
  else if (key === "o") await openDashboard();
  else if (key === "c") {
    if (state.job && state.job.proc) {
      state.job.proc.kill();
      state.msg = "job cancelled";
    }
  } else if (key === "Q") {
    quitting = true;
    await svc.stopAll();
    return exit(0);
  } else if (key === "q" || key === "\x03") {
    quitting = true;
    return exit(0);
  } else if (state.tab === "services") await serviceKey(key, name);
  render();
}

async function serviceKey(key, name) {
  switch (key) {
    case "l":
      state.out = state.out === "log" && state.job ? "job" : "log";
      state.scroll = 0;
      break;
    case "s":
      svc.startService(name);
      state.out = "log";
      break;
    case "x":
      state.msg = `stopping ${name}...`;
      render();
      await svc.stopService(name);
      state.msg = `stopped ${name}`;
      break;
    case "r":
      await svc.restart(name);
      break;
    case "a":
      svc.startAll();
      break;
    case "z":
      await svc.stopAll();
      break;
    case "v": {
      const files = sampleCsvs();
      if (!files.length) return void (state.msg = "no test CSVs (run npm run samples)");
      state.sample = (state.sample + 1) % files.length;
      const file = files[state.sample];
      runJob(`csv ${state.sample + 1}/${files.length}: ${file}`, ["scripts/run-pipeline.js", "--csv", path.join("data", "samples", "csv", file)]);
      break;
    }
    case "b":
      runJob("pipeline (bad data)", ["scripts/run-pipeline.js", "--input", "data/samples/bad-transactions.json"]);
      break;
    case "h":
      runJob("health", ["scripts/health-check.js"]);
      break;
    case "t":
      runJob("tests", ["--test", ...testFiles()]);
      break;
    case "i":
      runJob("db init", ["scripts/init-db.js"]);
      break;
    case "e":
      runJob("db seed", ["scripts/seed-db.js"]);
      break;
    case "L":
      state.confirm = {
        text: `Clear the service logs (.out.log, .err.log, .jsonl in ${path.relative(ROOT, config.logDir) || config.logDir})? y/n`,
        yes: () => {
          if (state.job && !state.job.proc) state.job = null;
          state.out = "log";
          state.scroll = 0;
          state.msg = logs.summary(logs.clearLogs(config.logDir), config.logDir);
        },
      };
      break;
    case "d":
      state.confirm = {
        text: `Clear the warehouse (${path.relative(ROOT, config.dbPath)})? Every loaded sale, batch and audit row is deleted. y/n`,
        yes: () => runJob("db clear", ["scripts/clear-db.js", "--yes"]),
      };
      break;
  }
}

if (!process.stdin.isTTY) {
  console.error("[tui] needs an interactive terminal");
  process.exit(1);
}

process.stdout.write(`${ESC}?1049h${ESC}?25l${ESC}2J`);
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  // Split pasted/batched input into single keys and escape sequences.
  const keys = d.match(/\x1b\[[0-9;]*[~A-Za-z]|[\s\S]/g) || [];
  keys.reduce((p, k) => p.then(() => onKey(k)), Promise.resolve());
});
process.stdout.on("resize", render);
process.on("SIGTERM", () => exit(0));
process.on("uncaughtException", (err) => {
  process.stdout.write(`${ESC}?25h${ESC}?1049l`);
  console.error(err);
  process.exit(1);
});

async function poll() {
  await svc.pollHealth();
  refreshData();
  render();
}

refreshData();
render();
poll();
setInterval(poll, 2000);
