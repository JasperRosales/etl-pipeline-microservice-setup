// S.A.L.S.A. sales dashboard: reads GET /report/summary and renders it.
// One filter row (date range) scopes every number on the page. The page
// refreshes every 30 seconds, like the pipeline, and keeps its frame while
// it reloads.

import { peso, peso2, int, pct, pesoTick, day, rangeText, hour, ago, addDays, el, table } from "./format.js";
import { lineChart, columns, barList, segmented } from "./charts.js";

const REFRESH_MS = 30_000;
// Color follows the entity, never its rank (validated slots 1-4).
const PAYMENT_COLORS = { CASH: "var(--series-1)", GCASH: "var(--series-2)", MAYA: "var(--series-3)", CARD: "var(--series-4)" };
const STORE_COLORS = { Batangas: "var(--series-1)", Lipa: "var(--series-2)", Nasugbu: "var(--series-3)" };
const state = { preset: "30", from: null, to: null, data: null };
const $ = (id) => document.getElementById(id);

// ---------- data ----------
async function load() {
  const main = $("main");
  main.classList.add("loading");
  main.setAttribute("aria-busy", "true");
  const q = new URLSearchParams();
  if (state.from) q.set("from", state.from);
  if (state.to) q.set("to", state.to);
  try {
    const res = await fetch(`/report/summary?${q}`);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ? body.error.message : `HTTP ${res.status}`);
    state.data = body;
    render(body);
  } catch (err) {
    $("trust").className = "trust critical";
    $("trust").replaceChildren(el("span", { class: "icon" }, "!"), `Cannot load data: ${err.message}`);
  } finally {
    main.classList.remove("loading");
    main.setAttribute("aria-busy", "false");
  }
}

function applyPreset(preset) {
  const d = state.data;
  const last = (d && d.data_range.last) || new Date().toISOString().slice(0, 10);
  const first = (d && d.data_range.first) || last;
  state.preset = preset;
  state.to = last;
  if (preset === "all") state.from = first;
  else if (preset === "mtd") state.from = `${last.slice(0, 7)}-01`;
  else state.from = addDays(last, -(Number(preset) - 1));
  load();
}

// ---------- pieces ----------
function delta(cur, prev, upIsGood, previous) {
  if (!previous.complete || !prev) return el("div", { class: "delta" }, "no full previous period to compare");
  const change = (cur - prev) / prev;
  if (Math.abs(change) < 0.005) return el("div", { class: "delta" }, `same as ${rangeText(previous.from, previous.to)}`);
  const up = change > 0;
  return el("div", { class: "delta" }, el("span", { class: up === upIsGood ? "good" : "bad" }, `${up ? "▲" : "▼"} ${pct(Math.abs(change))}`), ` vs ${rangeText(previous.from, previous.to)}`);
}

function kpi(label, value, deltaNode) {
  return el("div", { class: "kpi" }, el("div", { class: "label" }, label), el("div", { class: "value" }, value), deltaNode);
}

function trust(p) {
  const node = $("trust");
  if (p.held) {
    node.className = "trust warning";
    node.replaceChildren(el("span", { class: "icon" }, "!"), `${p.held} batch${p.held > 1 ? "es" : ""} waiting for review: newest sales not shown yet`);
  } else if (p.last_batch && (p.last_batch.status === "FAILED" || p.last_batch.status === "REJECTED")) {
    node.className = "trust critical";
    node.replaceChildren(el("span", { class: "icon" }, "✕"), `Last batch ${p.last_batch.status.toLowerCase()}: showing the last good load`);
  } else if (p.last_published_at) {
    node.className = "trust good";
    node.replaceChildren(el("span", { class: "icon" }, "✓"), `Numbers checked · updated ${ago(p.last_published_at)}`);
  } else {
    node.className = "trust warning";
    node.replaceChildren(el("span", { class: "icon" }, "!"), "No data loaded yet: start the pipeline");
  }
}

// ---------- sections ----------
function renderTrend(d) {
  const dates = d.daily.map((r) => r.date);
  const revenue = d.daily.map((r) => r.revenue_minor);
  const smooth = d.daily.length >= 14;
  const series = smooth
    ? [
        { name: "Daily revenue", color: "var(--muted-mark)", values: revenue, thin: true },
        { name: "7-day average", color: "var(--series-1)", values: d.daily.map((r) => r.avg7_minor), wash: "var(--accent-wash)" },
      ]
    : [{ name: "Daily revenue", color: "var(--series-1)", values: revenue, wash: "var(--accent-wash)" }];
  lineChart($("trend"), {
    dates,
    series,
    legend: smooth ? series.map((s) => ({ name: s.name, color: s.color })) : null,
    yFormat: pesoTick,
    tipValue: peso,
    tipExtra: (i) => [{ name: "Sales", value: int(d.daily[i].sales) }],
    label: "Daily revenue",
  });
  $("trend-table").replaceChildren(table(
    [{ label: "Date", value: (r) => day(r.date, true) }, { label: "Sales", num: true, value: (r) => int(r.sales) }, { label: "Revenue", num: true, value: (r) => peso2(r.revenue_minor) }],
    d.daily
  ));
}

function renderStores(d) {
  const rows = d.by_store.map((s) => ({ name: s.store_name, value: s.revenue_minor, tip: [{ name: "Revenue", value: peso(s.revenue_minor) }, { name: "Share", value: pct(s.share) }, { name: "Sales", value: int(s.sales) }, { name: "Avg ticket", value: peso(s.revenue_minor / s.sales) }] }));
  barList($("stores"), rows, peso);
  $("stores-table").replaceChildren(table(
    [{ label: "Store", value: (r) => r.store_name }, { label: "Sales", num: true, value: (r) => int(r.sales) }, { label: "Revenue", num: true, value: (r) => peso2(r.revenue_minor) }, { label: "Share", num: true, value: (r) => pct(r.share, 1) }, { label: "Avg ticket", num: true, value: (r) => peso2(r.revenue_minor / r.sales) }],
    d.by_store
  ));

  // Store trend: stable colors by store name, 7-day average when the range allows.
  const names = Object.keys(d.store_series).filter((n) => n !== "Unknown store").sort();
  const dates = d.daily.map((r) => r.date);
  const smooth = dates.length >= 14;
  // Line charts read all pairs at once, so at most three validated hues; a
  // fourth store would fold into the table rather than take a new color.
  const series = names.filter((n) => STORE_COLORS[n]).map((name) => {
    const src = d.store_series[name];
    return { name, color: STORE_COLORS[name], values: dates.map((dt) => (smooth ? src.avg7[dt] : src.revenue[dt])) };
  });
  $("store-trend").previousElementSibling.textContent = smooth ? "7-day average revenue per day, by store" : "Revenue per day, by store";
  if (!series.length) return $("store-trend").replaceChildren(el("p", { class: "empty" }, "No data in this range"));
  lineChart($("store-trend"), { dates, series, legend: series.map((s) => ({ name: s.name, color: s.color })), endLabels: true, yFormat: pesoTick, tipValue: peso, label: "Store trend", height: 220 });
  $("store-trend-table").replaceChildren(table(
    [{ label: "Date", value: (r) => day(r.date, true) }, ...series.map((s) => ({ label: s.name, num: true, value: (r) => (s.values[r.i] === null ? "–" : peso(s.values[r.i])) }))],
    dates.map((date, i) => ({ date, i }))
  ));
}

function renderTime(d) {
  const open = d.by_hour.filter((h) => h.sales > 0);
  const lo = open.length ? Math.min(...open.map((h) => h.hour)) : 8;
  const hi = open.length ? Math.max(...open.map((h) => h.hour)) : 21;
  const hours = d.by_hour.slice(lo, hi + 1);
  let best = 0;
  for (let i = 1; i < hours.length - 1; i++) if (hours[i].sales + hours[i + 1].sales > hours[best].sales + (hours[best + 1]?.sales || 0)) best = i;
  columns($("hours"), {
    labels: hours.map((h) => hour(h.hour).replace(" ", "")),
    values: hours.map((h) => h.sales),
    emphasis: new Set(hours.length > 1 ? [best, best + 1] : [0]),
    format: int,
    tick: (v) => int(v),
    labelEvery: hours.length > 10 ? 2 : 1,
    tip: (i) => ({ title: `${hour(hours[i].hour)} – ${hour(hours[i].hour + 1)}`, rows: [{ name: "Sales", value: int(hours[i].sales) }, { name: "Revenue", value: peso(hours[i].revenue_minor) }] }),
    label: "Sales by hour",
  });
  $("hours-table").replaceChildren(table([{ label: "Hour", value: (r) => `${hour(r.hour)} – ${hour(r.hour + 1)}` }, { label: "Sales", num: true, value: (r) => int(r.sales) }, { label: "Revenue", num: true, value: (r) => peso2(r.revenue_minor) }], hours));

  const wd = d.by_weekday;
  const top = wd.reduce((b, r, i) => (r.avg_revenue_minor > wd[b].avg_revenue_minor ? i : b), 0);
  columns($("weekdays"), {
    labels: wd.map((r) => r.name.slice(0, 3)),
    values: wd.map((r) => r.avg_revenue_minor),
    emphasis: new Set([top]),
    format: peso,
    tick: pesoTick,
    tip: (i) => ({ title: wd[i].name, rows: [{ name: "Avg revenue", value: peso(wd[i].avg_revenue_minor) }, { name: "Avg sales", value: wd[i].avg_sales.toFixed(1) }, { name: "Days in range", value: int(wd[i].days) }] }),
    label: "Average revenue by weekday",
  });
  $("weekdays-table").replaceChildren(table([{ label: "Day", value: (r) => r.name }, { label: "Days", num: true, value: (r) => int(r.days) }, { label: "Avg sales", num: true, value: (r) => r.avg_sales.toFixed(1) }, { label: "Avg revenue", num: true, value: (r) => peso2(r.avg_revenue_minor) }], wd));
}

function renderMix(d) {
  barList($("products"), d.products.map((p) => ({ name: p.product_name, value: p.revenue_minor, tip: [{ name: "Revenue", value: peso(p.revenue_minor) }, { name: "Units sold", value: int(p.qty) }, { name: "In sales", value: int(p.sales) }] })), peso);
  $("products-table").replaceChildren(table([{ label: "Product", value: (r) => r.product_name }, { label: "SKU", value: (r) => r.product_id }, { label: "Units", num: true, value: (r) => int(r.qty) }, { label: "Revenue", num: true, value: (r) => peso2(r.revenue_minor) }], d.products));

  const parts = d.by_payment.map((p) => ({
    name: p.name,
    value: p.revenue_minor,
    color: PAYMENT_COLORS[p.code] || "var(--series-5)",
    darkInk: p.code === "CARD",
    tip: [{ name: "Share", value: pct(p.share) }, { name: "Revenue", value: peso(p.revenue_minor) }, { name: "Sales", value: int(p.sales) }],
  }));
  if (parts.length) segmented($("payments"), parts, (x) => pct(x));
  else $("payments").replaceChildren(el("p", { class: "empty" }, "No data in this range"));
  $("payments-table").replaceChildren(table([{ label: "Method", value: (r) => r.name }, { label: "Sales", num: true, value: (r) => int(r.sales) }, { label: "Revenue", num: true, value: (r) => peso2(r.revenue_minor) }, { label: "Share", num: true, value: (r) => pct(r.share, 1) }], d.by_payment));
  $("cashiers").replaceChildren(table([{ label: "Cashier", value: (r) => r.cashier_id }, { label: "Sales", num: true, value: (r) => int(r.sales) }, { label: "Revenue", num: true, value: (r) => peso(r.revenue_minor) }, { label: "Avg ticket", num: true, value: (r) => peso(r.avg_ticket) }], d.cashiers));
}

function renderPipeline(p) {
  const b = p.last_batch;
  const tone = !b ? "warning" : b.status === "SUCCESS" ? "good" : b.status === "HELD" ? "warning" : "critical";
  const item = (label, value) => el("div", {}, el("div", { class: "label" }, label), el("div", { class: "value" }, value));
  const grid = el("div", { class: "pipe-grid" },
    item("Latest batch", b ? b.batch_id : "none yet"),
    item("Status", el("span", { class: `chip ${tone}` }, el("span", { class: "dot" }), b ? `${b.status} · ${b.decision || "-"}` : "waiting")),
    item("Sales covered", b && b.window_start ? rangeText(b.window_start.slice(0, 10), b.window_end.slice(0, 10)) : "–"),
    item("Rows received / loaded / rejected", b ? `${int(b.records_received)} / ${int(b.records_loaded)} / ${int(b.records_rejected)}` : "–"),
    item("Batches loaded · held · failed · rejected", `${p.loaded} · ${p.held} · ${p.failed} · ${p.rejected}`),
    item("Last published", p.last_published_at ? ago(p.last_published_at) : "never"));
  const nodes = [grid];
  if (b && b.reason) nodes.push(el("p", { class: "sub" }, b.reason));
  if (p.last_load.length) {
    nodes.push(table([
      { label: "Table", value: (r) => r.table_name },
      { label: "Received", num: true, value: (r) => int(r.records_received) },
      { label: "Inserted", num: true, value: (r) => int(r.records_inserted) },
      { label: "Updated", num: true, value: (r) => int(r.records_updated) },
      { label: "Unchanged", num: true, value: (r) => int(r.records_unchanged) },
      { label: "Rejected", num: true, value: (r) => int(r.records_rejected) },
      { label: "Status", value: (r) => r.status },
      { label: "Checks before / after", value: (r) => `${r.pre_load_result} / ${r.post_load_result || "–"}` },
    ], p.last_load));
  }
  $("pipeline").replaceChildren(...nodes);
}

function render(d) {
  state.from = d.range.from;
  state.to = d.range.to;
  $("from").value = d.range.from;
  $("to").value = d.range.to;
  if (d.data_range.first) ($("from").min = d.data_range.first, $("to").max = d.data_range.last);
  for (const b of document.querySelectorAll("#presets button")) b.setAttribute("aria-pressed", String(b.dataset.preset === state.preset));
  $("range-note").textContent = d.data_range.last ? `Latest sale: ${day(d.data_range.last, true)} · business day ${d.tz}` : "";

  const k = d.kpis;
  const pk = d.previous_kpis;
  $("hero").textContent = peso(k.revenue_minor);
  $("hero-delta").replaceWith(Object.assign(delta(k.revenue_minor, pk.revenue_minor, true, d.previous), { id: "hero-delta" }));
  $("kpis").replaceChildren(
    kpi("Sales", int(k.sales), delta(k.sales, pk.sales, true, d.previous)),
    kpi("Average ticket", peso(k.avg_ticket_minor), delta(k.avg_ticket_minor, pk.avg_ticket_minor, true, d.previous)),
    kpi("Items sold", int(k.items), delta(k.items, pk.items, true, d.previous)),
    kpi("Discounts given", `${peso(k.discount_minor)} (${pct(k.discount_rate, 1)})`, delta(k.discount_minor, pk.discount_minor, false, d.previous))
  );
  $("insights").replaceChildren(...d.insights.map((i) => el("li", { class: i.kind }, el("div", { class: "kind" }, el("span", { class: "mark" }), { up: "Going up", down: "Going down", action: "Do this", alert: "Needs attention", info: "Good to know" }[i.kind]), el("strong", {}, i.title), el("p", {}, i.text))));
  trust(d.pipeline);
  renderTrend(d);
  renderStores(d);
  renderTime(d);
  renderMix(d);
  renderPipeline(d.pipeline);
}

// ---------- wiring ----------
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("salsa-theme", theme);
}
const saved = localStorage.getItem("salsa-theme");
if (saved) document.documentElement.dataset.theme = saved;
$("theme").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  setTheme(dark ? "light" : "dark");
});
for (const b of document.querySelectorAll("#presets button")) b.addEventListener("click", () => applyPreset(b.dataset.preset));
for (const id of ["from", "to"]) {
  $(id).addEventListener("change", () => {
    if (!$("from").value || !$("to").value) return;
    state.preset = null;
    state.from = $("from").value;
    state.to = $("to").value;
    load();
  });
}
let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.data && render(state.data), 150);
});
setInterval(() => (state.preset ? applyPreset(state.preset) : load()), REFRESH_MS);
load();
