// Number and date formatting for the dashboard. Amounts arrive as centavos.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const peso = (minor) => `₱${Math.round(minor / 100).toLocaleString("en-US")}`;
export const peso2 = (minor) => `₱${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const int = (n) => Math.round(n).toLocaleString("en-US");
export const pct = (x, digits = 0) => `${(x * 100).toFixed(digits)}%`;

// Axis ticks: in full under 10,000, compact above (₱10K, ₱1.2M).
export function pesoTick(minor, max) {
  const v = minor / 100;
  if (max / 100 < 10_000) return `₱${Math.round(v).toLocaleString("en-US")}`;
  if (Math.abs(v) >= 1_000_000) return `₱${+(v / 1_000_000).toFixed(1)}M`;
  return `₱${+(v / 1000).toFixed(1)}K`;
}

// "2026-11-08" -> "Nov 8"; with year -> "Nov 8, 2026".
export function day(ymd, withYear = false) {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}${withYear ? `, ${y}` : ""}`;
}

export function rangeText(from, to) {
  return from === to ? day(from, true) : `${day(from, from.slice(0, 4) !== to.slice(0, 4))} – ${day(to, true)}`;
}

// 0 -> "12 AM", 13 -> "1 PM".
export const hour = (h) => `${((h + 11) % 12) + 1} ${h % 24 < 12 ? "AM" : "PM"}`;

export function ago(iso) {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

export function addDays(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// Round axis maximum and step for about `count` ticks.
export function niceTicks(max, count = 4) {
  if (max <= 0) return { max: 1, step: 1 };
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((f) => f * mag).find((s) => s >= raw);
  return { max: Math.ceil(max / step) * step, step };
}

// Small DOM helper: el("div", { class: "x" }, child, "text"). Text is always
// set as text nodes, never parsed as HTML.
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "style" && typeof v === "object") Object.assign(node.style, v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

export function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  for (const c of children.flat()) if (c !== null && c !== undefined) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

export function table(columns, rows) {
  return el(
    "table",
    {},
    el("thead", {}, el("tr", {}, columns.map((c) => el("th", { class: c.num ? "num" : null }, c.label)))),
    el("tbody", {}, rows.map((r) => el("tr", {}, columns.map((c) => el("td", { class: c.num ? "num" : null }, c.value(r))))))
  );
}
