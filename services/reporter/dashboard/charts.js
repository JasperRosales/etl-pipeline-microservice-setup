// SVG/HTML chart primitives for the dashboard, following the dataviz mark
// specs: 2px lines, bars <= 24px with 4px rounded data ends, hairline solid
// grid, 2px surface ring on markers, selective direct labels, a crosshair on
// lines and per-mark tooltips on bars (keyboard focus shows the same).

import { el, svg, niceTicks, day } from "./format.js";

// ---------- tooltip ----------
const tip = () => document.getElementById("tip");

export function showTip(x, y, title, rows) {
  const t = tip();
  t.replaceChildren(
    el("div", { class: "title" }, title),
    ...rows.map((r) => el("div", { class: "row" }, el("span", { class: "key" }, r.color ? el("i", { style: { background: r.color } }) : null, r.name), el("strong", {}, r.value)))
  );
  t.hidden = false;
  const w = t.offsetWidth;
  const h = t.offsetHeight;
  t.style.left = `${Math.min(window.innerWidth - w - 8, Math.max(8, x + 14))}px`;
  t.style.top = `${Math.min(window.innerHeight - h - 8, Math.max(8, y - h - 10))}px`;
}

export function hideTip() {
  tip().hidden = true;
}

function tipAtElement(node, title, rows) {
  const r = node.getBoundingClientRect();
  showTip(r.left + r.width / 2, r.top, title, rows);
}

// ---------- legend ----------
export function legend(items) {
  return el("div", { class: "legend" }, items.map((i) => el("span", {}, el("i", { class: i.box ? "box" : null, style: { background: i.color } }), i.name)));
}

function width(container) {
  return Math.max(280, Math.floor(container.clientWidth || container.parentElement.clientWidth || 600));
}

// ---------- line chart with crosshair ----------
// opts: { dates, series: [{ name, color, values, wash?, thin? }], yFormat(v, max), tipValue(v), tipExtra(i) -> rows, endLabels }
export function lineChart(container, opts) {
  const W = width(container);
  const H = opts.height || 240;
  const m = { top: 12, right: opts.endLabels ? 84 : 16, bottom: 26, left: 58 };
  const iw = W - m.left - m.right;
  const ih = H - m.top - m.bottom;
  const n = opts.dates.length;
  const all = opts.series.flatMap((s) => s.values.filter((v) => v !== null));
  const { max, step } = niceTicks(Math.max(1, ...all));
  const x = (i) => m.left + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw);
  const y = (v) => m.top + ih - (v / max) * ih;

  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": opts.label || "line chart" });
  for (let v = 0; v <= max + 1e-9; v += step) {
    root.append(svg("line", { x1: m.left, x2: W - m.right, y1: y(v), y2: y(v), style: `stroke: var(${v === 0 ? "--axis" : "--grid"})`, "stroke-width": 1 }));
    root.append(svg("text", { x: m.left - 8, y: y(v) + 4, "text-anchor": "end" }, opts.yFormat(v, max)));
  }
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 80))));
  for (let i = 0; i < n; i += every) root.append(svg("text", { x: x(i), y: H - 6, "text-anchor": "middle" }, day(opts.dates[i])));

  for (const s of opts.series) {
    const pts = s.values.map((v, i) => (v === null ? null : [x(i), y(v)]));
    const segs = [];
    let cur = [];
    for (const p of pts) {
      if (p) cur.push(p);
      else if (cur.length) (segs.push(cur), (cur = []));
    }
    if (cur.length) segs.push(cur);
    for (const seg of segs) {
      const d = seg.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join("");
      if (s.wash) root.append(svg("path", { d: `${d}L${seg[seg.length - 1][0]},${y(0)}L${seg[0][0]},${y(0)}Z`, style: `fill: ${s.wash}` }));
      root.append(svg("path", { d, fill: "none", style: `stroke: ${s.color}`, "stroke-width": s.thin ? 1.25 : 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    }
    const last = [...pts].reverse().find(Boolean);
    if (last && !s.thin) root.append(svg("circle", { cx: last[0], cy: last[1], r: 4, style: `fill: ${s.color}; stroke: var(--surface-1)`, "stroke-width": 2 }));
  }

  // Direct end labels only when they sit well apart; otherwise the legend carries identity.
  if (opts.endLabels) {
    const ends = opts.series.map((s) => {
      const i = s.values.map((v, k) => (v === null ? -1 : k)).filter((k) => k >= 0).pop();
      return { name: s.name, y: i === undefined ? null : y(s.values[i]) };
    }).filter((e) => e.y !== null).sort((a, b) => a.y - b.y);
    const apart = ends.every((e, i) => i === 0 || e.y - ends[i - 1].y >= 14);
    if (apart) for (const e of ends) root.append(svg("text", { x: W - m.right + 8, y: e.y + 4, class: "label" }, e.name));
  }

  const cross = svg("line", { y1: m.top, y2: m.top + ih, style: "stroke: var(--axis)", "stroke-width": 1, visibility: "hidden" });
  const dots = opts.series.filter((s) => !s.thin).map((s) => svg("circle", { r: 4, style: `fill: ${s.color}; stroke: var(--surface-1)`, "stroke-width": 2, visibility: "hidden" }));
  root.append(cross, ...dots);
  const overlay = svg("rect", { x: m.left, y: m.top, width: iw, height: ih, fill: "transparent", tabindex: 0, "aria-label": "Use left and right arrows to read each day" });
  root.append(overlay);

  let at = n - 1;
  function mark(i, clientX, clientY) {
    at = Math.max(0, Math.min(n - 1, i));
    cross.setAttribute("x1", x(at));
    cross.setAttribute("x2", x(at));
    cross.setAttribute("visibility", "visible");
    opts.series.filter((s) => !s.thin).forEach((s, k) => {
      const v = s.values[at];
      dots[k].setAttribute("visibility", v === null ? "hidden" : "visible");
      if (v !== null) (dots[k].setAttribute("cx", x(at)), dots[k].setAttribute("cy", y(v)));
    });
    const rows = opts.series.map((s) => ({ name: s.name, color: s.color, value: s.values[at] === null ? "–" : opts.tipValue(s.values[at]) }));
    if (opts.tipExtra) rows.push(...opts.tipExtra(at));
    if (clientX === undefined) {
      const r = root.getBoundingClientRect();
      clientX = r.left + (x(at) / W) * r.width;
      clientY = r.top + m.top;
    }
    showTip(clientX, clientY, day(opts.dates[at], true), rows);
  }
  function clear() {
    cross.setAttribute("visibility", "hidden");
    dots.forEach((d) => d.setAttribute("visibility", "hidden"));
    hideTip();
  }
  overlay.addEventListener("pointermove", (e) => {
    const r = root.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    mark(Math.round(((px - m.left) / iw) * (n - 1)), e.clientX, e.clientY);
  });
  overlay.addEventListener("pointerleave", clear);
  overlay.addEventListener("blur", clear);
  overlay.addEventListener("focus", () => mark(at));
  overlay.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      mark(at + (e.key === "ArrowRight" ? 1 : -1));
    }
  });
  container.replaceChildren(...(opts.legend ? [legend(opts.legend)] : []), root);
}

// ---------- columns with emphasis ----------
// opts: { labels, values, emphasis: Set<index>, format(v), tick(v, max), tip(i) -> { title, rows }, labelEvery }
export function columns(container, opts) {
  const W = width(container);
  const H = opts.height || 220;
  const m = { top: 22, right: 8, bottom: 26, left: 52 };
  const iw = W - m.left - m.right;
  const ih = H - m.top - m.bottom;
  const n = opts.values.length;
  const { max, step } = niceTicks(Math.max(1, ...opts.values));
  const band = iw / n;
  const bw = Math.min(24, band - 2);
  const y = (v) => m.top + ih - (v / max) * ih;

  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": opts.label || "column chart" });
  for (let v = 0; v <= max + 1e-9; v += step) {
    root.append(svg("line", { x1: m.left, x2: W - m.right, y1: y(v), y2: y(v), style: `stroke: var(${v === 0 ? "--axis" : "--grid"})`, "stroke-width": 1 }));
    root.append(svg("text", { x: m.left - 8, y: y(v) + 4, "text-anchor": "end" }, opts.tick(v, max)));
  }
  opts.values.forEach((v, i) => {
    const cx = m.left + band * i + band / 2;
    const top = y(v);
    const h = y(0) - top;
    const r = Math.min(4, h, bw / 2);
    const x0 = cx - bw / 2;
    const hot = opts.emphasis.has(i);
    const g = svg("g", { tabindex: 0, role: "img", "aria-label": `${opts.labels[i]}: ${opts.format(v)}` });
    g.append(svg("rect", { x: m.left + band * i, y: m.top, width: band, height: ih, fill: "transparent" }));
    if (h > 0) {
      const d = `M${x0},${y(0)}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x0 + bw - r}Q${x0 + bw},${top} ${x0 + bw},${top + r}V${y(0)}Z`;
      g.append(svg("path", { d, style: `fill: var(${hot ? "--series-1" : "--muted-mark"})` }));
    }
    if (hot && opts.valueLabels !== false) g.append(svg("text", { x: cx, y: top - 6, "text-anchor": "middle", class: "label" }, opts.format(v)));
    if (i % (opts.labelEvery || 1) === 0) g.append(svg("text", { x: cx, y: H - 6, "text-anchor": "middle" }, opts.labels[i]));
    const show = (e) => {
      const t = opts.tip(i);
      if (e && e.clientX !== undefined) showTip(e.clientX, e.clientY, t.title, t.rows);
      else tipAtElement(g, t.title, t.rows);
    };
    g.addEventListener("pointermove", show);
    g.addEventListener("pointerleave", hideTip);
    g.addEventListener("focus", () => show());
    g.addEventListener("blur", hideTip);
    root.append(g);
  });
  container.replaceChildren(root);
}

// ---------- ranked horizontal bars (one hue) ----------
// rows: [{ name, value, tip: [{ name, value }] }]
export function barList(container, rows, format) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  const list = el("div", { class: "bars" });
  for (const r of rows) {
    const row = el("div", { class: "bar-row", tabindex: 0, "aria-label": `${r.name}: ${format(r.value)}` },
      el("span", { class: "name", title: r.name }, r.name),
      el("span", { class: "track" }, el("span", { class: "fill", style: { width: `calc(${(r.value / max) * 100}% - 70px)` } }), el("span", { class: "val" }, format(r.value))));
    const show = (e) => (e && e.clientX !== undefined ? showTip(e.clientX, e.clientY, r.name, r.tip) : tipAtElement(row, r.name, r.tip));
    row.addEventListener("pointermove", show);
    row.addEventListener("pointerleave", hideTip);
    row.addEventListener("focus", () => show());
    row.addEventListener("blur", hideTip);
    list.append(row);
  }
  container.replaceChildren(rows.length ? list : el("p", { class: "empty" }, "No data in this range"));
}

// ---------- tall segmented bar (one whole, <= 6 parts) ----------
// parts: [{ name, value, color, darkInk, tip }]
export function segmented(container, parts, format) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  const bar = el("div", { class: "segbar", role: "img", "aria-label": parts.map((p) => `${p.name} ${format(p.value / total)}`).join(", ") });
  for (const p of parts.filter((q) => q.value > 0)) {
    const share = p.value / total;
    const block = el("div", { class: p.darkInk ? "dark-ink" : null, tabindex: 0, style: { flex: `${share} 1 0`, background: p.color } }, share >= 0.09 ? format(share) : "");
    const show = (e) => (e && e.clientX !== undefined ? showTip(e.clientX, e.clientY, p.name, p.tip) : tipAtElement(block, p.name, p.tip));
    block.addEventListener("pointermove", show);
    block.addEventListener("pointerleave", hideTip);
    block.addEventListener("focus", () => show());
    block.addEventListener("blur", hideTip);
    bar.append(block);
  }
  container.replaceChildren(bar, legend(parts.map((p) => ({ name: p.name, color: p.color, box: true }))));
}
