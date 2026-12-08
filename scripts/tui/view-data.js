// Batches, Checks and Sales tabs: what the warehouse says about the loads
// and the sales they published. Each view returns its rows; long views
// scroll with j/k through state.scroll.

"use strict";

const { c, accent, box, fit, pad, padStart, words, sideBySide, sparkline, bar, status, ago, peso, int, short, visible } = require("./term");
const { parseTz, localDate } = require("../../services/shared/time");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (ymd) => (ymd ? `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${Number(ymd.slice(8, 10))}` : "–");
const pct = (x) => `${Math.round(x * 100)}%`;

function windowText(b, tz) {
  if (!b.window_start) return "–";
  const off = parseTz(tz);
  const a = day(localDate(b.window_start, off));
  const z = day(localDate(b.window_end, off));
  return a === z ? a : `${a} – ${z}`;
}

// Fixed-height scrolling: clamps state.scroll and returns the visible slice.
function scrolled(state, lines, height) {
  state.scrollMax = Math.max(0, lines.length - height);
  state.scroll = Math.min(state.scroll, state.scrollMax);
  const view = lines.slice(state.scroll, state.scroll + height);
  while (view.length < height) view.push("");
  return view;
}

const empty = (title, text, W, height) => box(title, "", [c.dim(text), ...Array(Math.max(0, height - 3)).fill("")], W);

// ---------- Batches ----------
function batchesView({ state, snap, config, W, height }) {
  if (snap.error) return empty("Batches", snap.error, W, height);
  const list = snap.batches;
  if (!list.length) return empty("Batches", "No batches yet. Press p to run the pipeline.", W, height);
  state.batchSel = Math.min(state.batchSel, list.length - 1);
  const wide = W >= 104;
  const head = c.dim(
    wide
      ? `  ${pad("STATUS", 13)}${pad("DECISION", 17)}${pad("BATCH", 29)}${pad("SALES COVERED", 16)}${padStart("RECV / LOADED / REJ", 20)}  TRIES  UPDATED`
      : `  ${pad("STATUS", 13)}${pad("BATCH", 13)}${padStart("RECV/LOAD/REJ", 16)}  UPDATED`
  );
  const rowsFor = (b, i) => {
    const sel = i === state.batchSel;
    const mark = sel ? accent("▶ ") : "  ";
    const counts = wide ? `${int(b.records_received)} / ${int(b.records_loaded)} / ${int(b.records_rejected)}` : `${b.records_received}/${b.records_loaded}/${b.records_rejected}`;
    const line = wide
      ? `${mark}${status(b.status, 13)}${status(b.decision, 17)}${pad(b.batch_id, 29)}${pad(windowText(b, config.businessTz), 16)}${padStart(counts, 20)}  ${pad(`×${b.attempts}`, 5)}  ${ago(b.updated_at)}`
      : `${mark}${status(b.status, 13)}${pad(`…${b.batch_id.slice(-10)}`, 13)}${padStart(counts, 16)}  ${ago(b.updated_at)}`;
    return sel ? c.bold(line) : line;
  };

  // Detail of the selected batch below the list.
  const b = list[state.batchSel];
  const actions =
    b.status === "HELD"
      ? `${c.bold(accent("A"))} approve and load   ${c.bold(accent("R"))} reject   ${c.bold(accent("⏎"))} see checks`
      : b.status === "FAILED"
        ? `${c.bold(accent("R"))} reject (stop retrying)   ${c.bold(accent("⏎"))} see checks`
        : `${c.bold(accent("⏎"))} see checks`;
  const detail = [
    `${c.bold(b.batch_id)}  ${status(b.status)} · ${status(b.decision)}`,
    `${c.dim("sales covered")} ${windowText(b, config.businessTz)}   ${c.dim("handover")} ${status(b.handover_status)}   ${c.dim("published")} ${b.published_at ? ago(b.published_at) : "–"}`,
    ...(b.reviewed_by ? [`${c.dim("reviewed by")} ${b.reviewed_by} ${c.dim(ago(b.reviewed_at))}`] : []),
    ...(b.reason ? words(`${c.dim("reason")} ${b.reason}`, W - 6, "  ") : []),
    actions,
  ];
  const detailBox = box("Selected batch", "", detail, W);

  // The list box fits its rows (header + batches), up to the space left.
  const listH = Math.max(3, Math.min(list.length + 1, height - detailBox.length - 2));
  const held = list.filter((x) => x.status === "HELD").length;
  const note = held ? c.yellow(`⏸ ${held} waiting for review`) : c.dim(`${list.length} batch${list.length > 1 ? "es" : ""}`);
  // Keep the selection on screen.
  const bodyH = listH - 1;
  const first = Math.max(0, Math.min(state.batchSel - bodyH + 1, list.length - bodyH));
  const start = Math.max(0, Math.min(first, state.batchSel));
  const body = [head, ...list.slice(start, start + bodyH).map((x, k) => rowsFor(x, start + k))];
  while (body.length < listH) body.push("");
  const more = list.length > bodyH ? c.dim(` ↑↓ ${state.batchSel + 1}/${list.length}`) : "";
  return [...box("Batches", note + more, body, W), ...detailBox];
}

// ---------- Checks ----------
function checkRows(checks, W) {
  const wide = W >= 90;
  return checks.map((k) => `${status(k.result, 12)}${pad(k.check, 24)}${wide ? c.dim(pad(k.severity, 14)) : ""}${k.detail}`);
}

function checksView({ state, snap, config, W, height }) {
  if (snap.error) return empty("Checks", snap.error, W, height);
  const d = snap.detail;
  if (!d) return empty("Checks", "Pick a batch on the Batches tab (2) and press Enter.", W, height);
  const b = d.batch;
  const L = [];
  const section = (title, note = "") => L.push("", `${c.bold(accent(title))} ${note}`);
  L.push(`${c.bold(b.batch_id)}  ${status(b.status)} · ${status(b.decision)}  ${c.dim(`attempts ${b.attempts}`)}`);
  L.push(`${c.dim("sales covered")} ${windowText(b, config.businessTz)}  ${c.dim(`(${b.window_start || "?"} .. ${b.window_end || "?"})`)}`);
  L.push(`${c.dim("handover")} ${status(b.handover_status)} ${c.dim("from")} ${b.transformation_run_id || "–"} ${c.dim("· extraction")} ${b.extraction_run_id || "–"}`);
  const rowsNote = b.status === "HELD" ? c.yellow("  nothing written until approved") : b.status === "SUCCESS" ? "" : c.dim("  rolled back: nothing kept");
  L.push(`${c.dim("rows")} received ${int(b.records_received)} = loaded ${int(b.records_loaded)} + rejected ${int(b.records_rejected)}${rowsNote}   ${c.dim("run")} ${b.last_run_id || "–"}`);
  if (b.reviewed_by) L.push(`${c.dim("reviewed by")} ${b.reviewed_by} ${c.dim(b.reviewed_at)}`);
  if (b.reason) L.push(...words(`${c.dim("reason")} ${b.reason}`, W - 6, "  "));

  const issues = d.handover.issues || [];
  if (issues.length) {
    section("Stage 2 handover issues", c.dim(`(${issues.length})`));
    L.push(...checkRows(issues, W));
  }
  const pre = d.checks.pre_load || [];
  if (pre.length) {
    section("Pre-load checks", c.dim("before anything is written"));
    L.push(...checkRows(pre, W));
  }
  if (d.loadLog.length) {
    section("Load by table", c.dim(`${d.loadLog[0].load_type.toLowerCase()} · ${d.loadLog[0].load_duration_ms} ms · code ${d.loadLog[0].load_code_version}`));
    const n = (v) => padStart(int(v), 7);
    L.push(c.dim(`${pad("table", 20)}${padStart("recv", 7)}${padStart("new", 7)}${padStart("upd", 7)}${padStart("same", 7)}${padStart("del", 7)}${padStart("rej", 7)}  status`));
    for (const l of d.loadLog) {
      L.push(`${pad(l.table_name, 20)}${n(l.records_received)}${n(l.records_inserted)}${n(l.records_updated)}${n(l.records_unchanged)}${n(l.records_deleted)}${n(l.records_rejected)}  ${status(l.status)}`);
    }
  }
  if (d.checks.post_load) {
    section("Post-load checks", c.dim("inside the load transaction"));
    L.push(...checkRows(d.checks.post_load, W));
  }
  if (d.rejects.length) {
    section("Rejected rows", c.dim(`(${d.rejects.length} of ${d.rejectCount})`));
    for (const r of d.rejects) L.push(`${r.table_name} #${r.row_no} ${c.dim(r.natural_key || "")} ${c.red(r.error_code)} ${r.error_message}`);
  }
  const body = scrolled(state, L, height - 2);
  const note = state.scrollMax ? c.dim(`j/k scroll ${state.scroll}/${state.scrollMax}`) : "";
  return box(`Checks · …${b.batch_id.slice(-10)}`, note, body, W);
}

// ---------- Sales ----------
function delta(cur, prev, upIsGood, complete) {
  if (!complete || !prev) return "";
  const ch = (cur - prev) / prev;
  if (Math.abs(ch) < 0.005) return c.dim(" =");
  const up = ch > 0;
  const text = `${up ? "▲" : "▼"}${pct(Math.abs(ch))}`;
  return " " + (up === upIsGood ? c.green(text) : c.red(text));
}

function barList(title, rows, W, max = Math.max(1, ...rows.map((r) => r.value))) {
  const nameW = Math.min(22, Math.max(...rows.map((r) => r.name.length), 4));
  const valW = Math.max(...rows.map((r) => visible(r.label)), 4);
  const barW = Math.max(4, W - 4 - nameW - valW - 3);
  const body = rows.length ? rows.map((r) => `${pad(short(r.name, nameW), nameW)} ${bar(r.value, max, barW)} ${padStart(r.label, valW)}`) : [c.dim("no sales in this range")];
  return box(title, "", body, W);
}

const INSIGHT = { up: c.green("▲"), down: c.red("▼"), action: accent("→"), alert: c.yellow("!"), info: c.dim("·") };

function salesView({ state, snap, range, W, height }) {
  if (snap.error) return empty("Sales", snap.error, W, height);
  const s = snap.summary;
  if (!s) return empty("Sales", "No sales loaded yet. Press p to run the pipeline.", W, height);
  const k = s.kpis;
  const pk = s.previous_kpis;
  const ok = s.previous.complete;
  const L = [];

  const chips = [
    `${c.dim("Revenue")} ${c.bold(peso(k.revenue_minor))}${delta(k.revenue_minor, pk.revenue_minor, true, ok)}`,
    `${c.dim("Sales")} ${c.bold(int(k.sales))}${delta(k.sales, pk.sales, true, ok)}`,
    `${c.dim("Avg ticket")} ${c.bold(peso(k.avg_ticket_minor))}${delta(k.avg_ticket_minor, pk.avg_ticket_minor, true, ok)}`,
    `${c.dim("Items")} ${c.bold(int(k.items))}${delta(k.items, pk.items, true, ok)}`,
    `${c.dim("Discounts")} ${c.bold(peso(k.discount_minor))}${delta(k.discount_minor, pk.discount_minor, false, ok)}`,
  ];
  let line = "";
  for (const chip of chips) {
    if (line && visible(line) + 4 + visible(chip) > W - 4) (L.push(line), (line = ""));
    line += (line ? "    " : "") + chip;
  }
  L.push(line);
  L.push(c.dim(ok ? `vs ${day(s.previous.from)} – ${day(s.previous.to)}` : "no full previous period to compare"));

  const rev = s.daily.map((r) => r.revenue_minor);
  const sparkW = Math.max(8, Math.min(rev.length, W - 30));
  const hi = Math.max(...rev);
  const lo = Math.min(...rev);
  const spread = c.dim(`low ${peso(lo)} · high ${peso(hi)}`);
  const sameLine = 15 + sparkW + 2 + visible(spread) <= W - 4;
  L.push("", `${c.dim("Daily revenue")}  ${accent(sparkline(rev, sparkW))}${sameLine ? `  ${spread}` : ""}`);
  L.push(c.dim(`${" ".repeat(15)}${pad(day(s.range.from), Math.max(0, sparkW - 6))}${day(s.range.to)}`));
  if (!sameLine) L.push(`${" ".repeat(15)}${spread}`);
  const top = box(`Sales · ${range.label}`, c.dim(`${day(s.range.from)} – ${day(s.range.to)} · ←/→ range`), L, W);

  const stores = s.by_store.map((r) => ({ name: r.store_name, value: r.revenue_minor, label: `${peso(r.revenue_minor)} ${c.dim(pct(r.share))}` }));
  const pays = s.by_payment.map((r) => ({ name: r.name, value: r.revenue_minor, label: `${pct(r.share)}` }));
  const products = s.products.slice(0, 6).map((r) => ({ name: r.product_name, value: r.revenue_minor, label: `${peso(r.revenue_minor)} ${c.dim(`×${r.qty}`)}` }));

  const rows = [...top];
  if (W >= 100) {
    const half = Math.floor((W - 1) / 2);
    rows.push(...sideBySide(barList("Stores", stores, half), barList("Payment mix", pays, W - half - 1), half));
  } else rows.push(...barList("Stores", stores, W), ...barList("Payment mix", pays, W));
  rows.push(...barList("Top products", products, W));

  const ins = s.insights.flatMap((i) => words(`${INSIGHT[i.kind] || "·"} ${c.bold(i.title)}: ${i.text}`, W - 6, "  "));
  rows.push(...box("What the numbers say", c.dim("o opens the web dashboard"), ins.length ? ins : [c.dim("nothing to say yet")], W));

  return scrolled(state, rows, height).map((r) => fit(r, W));
}

module.exports = { batchesView, checksView, salesView };
