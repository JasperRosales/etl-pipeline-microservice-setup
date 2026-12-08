// Source picker (key v): every .csv and .json under data/, the one the
// extractor reads now marked ●. Enter makes the selected file the source
// (services/extractor/source.js) and runs the pipeline on it once; the
// scheduler's ticks keep reading it until another file is picked. d goes back
// to CSV_PATH.

"use strict";

const path = require("path");
const { c, accent, box, padStart, short } = require("./term");
const { listSources, currentSource, setSource } = require("../../services/extractor/source");

function openPicker(state, config) {
  const files = listSources(config);
  const now = currentSource(config);
  // CSV_PATH may point outside data/: list it first so it can be picked back.
  if (!files.some((f) => f.file === config.csvPath)) files.unshift({ file: config.csvPath, rel: now.chosen ? path.basename(config.csvPath) : now.rel, size: 0, rows: null });
  const sel = Math.max(0, files.findIndex((f) => f.file === now.file));
  state.picker = { files, sel, top: 0 };
  state.help = false;
}

// Rows for the picker box, keeping the selection in view.
function pickerView(state, config, W, height) {
  const p = state.picker;
  const now = currentSource(config);
  const rows = Math.max(1, height - 2);
  if (p.sel < p.top) p.top = p.sel;
  if (p.sel >= p.top + rows) p.top = p.sel - rows + 1;
  const nameW = Math.max(16, W - 34);
  const body = p.files.slice(p.top, p.top + rows).map((f, i) => {
    const at = p.top + i;
    const sel = at === p.sel;
    const mark = f.file === now.file ? c.green("●") : " ";
    const name = short(f.rel.replace(/^data\//, ""), nameW).padEnd(nameW);
    const rowsText = f.rows === null ? c.dim("    ? rows") : `${padStart(String(f.rows), 5)} rows`;
    const tag = f.file === config.csvPath ? c.dim(" default") : "";
    return `${mark} ${sel ? c.bold(accent(`▶ ${name}`)) : `  ${name}`} ${rowsText}${tag}`;
  });
  while (body.length < rows) body.push("");
  const note = c.dim(`↑↓ select · Enter extract from it · d default · Esc cancel  ${p.sel + 1}/${p.files.length}`);
  return box("Extract from (data/)", note, body, W);
}

// Handles every key while the picker is open. run(rel): runs the pipeline once.
function pickerKey(key, state, config, run) {
  const p = state.picker;
  const page = 10;
  if (key === "\x1b" || key === "\x03" || key === "q" || key === "v") state.picker = null;
  else if (key === "\x1b[A" || key === "k") p.sel = (p.sel + p.files.length - 1) % p.files.length;
  else if (key === "\x1b[B" || key === "j") p.sel = (p.sel + 1) % p.files.length;
  else if (key === "\x1b[5~") p.sel = Math.max(0, p.sel - page);
  else if (key === "\x1b[6~") p.sel = Math.min(p.files.length - 1, p.sel + page);
  else if (key === "\r" || key === "\n" || key === "d") {
    const f = key === "d" ? null : p.files[p.sel];
    state.picker = null;
    try {
      const now = setSource(config, !f || f.file === config.csvPath ? null : f.file);
      state.msg = `extracting from ${now.rel}${now.chosen ? "" : " (default)"}; the scheduler uses it from its next tick`;
      run(now.rel);
    } catch (err) {
      state.msg = c.red(`source not changed: ${err.message}`);
    }
  }
}

module.exports = { openPicker, pickerView, pickerKey };
