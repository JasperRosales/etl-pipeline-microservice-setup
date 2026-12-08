// Which file the extractor reads: CSV_PATH by default, or a file picked from
// the project's data/ folder (TUI key v, or npm run source). The pick is kept
// in LOG_DIR/extractor-source.json, so it holds for the scheduler's ticks,
// npm run pipeline and npm run db:seed, and survives a restart, until it is
// changed or reset.
//
//   listSources(config)       -> every .csv / .json under data/ with its size and rows
//   currentSource(config)     -> { file, rel, chosen } the extractor reads now
//   setSource(config, value)  -> pick a file (path under data/), or null for CSV_PATH
//   resolveDataFile(config, value) -> { file } or { error } (also used by POST /extract)
//
// A picked file that has since been deleted falls back to CSV_PATH.

"use strict";

const fs = require("fs");
const path = require("path");

const EXTENSIONS = [".csv", ".json"];

const dataDir = (config) => path.join(config.projectRoot, "data");
const stateFile = (config) => path.join(config.logDir, "extractor-source.json");
// Project-relative path with forward slashes, for display and the state file.
const relOf = (config, file) => path.relative(config.projectRoot, file).split(path.sep).join("/");

function resolveDataFile(config, value) {
  if (typeof value !== "string" || !value.trim()) return { error: "file must be a path under data/" };
  const file = path.resolve(config.projectRoot, value);
  const rel = path.relative(dataDir(config), file);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return { error: "file must be inside the project's data/ folder" };
  if (!EXTENSIONS.includes(path.extname(file).toLowerCase())) return { error: "file must be a .csv or .json file" };
  return { file };
}

// Data rows in a file, cheaply: non-blank lines after the header for a CSV,
// the list length for JSON. null when it cannot tell (not JSON, unreadable).
function countRows(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    if (file.toLowerCase().endsWith(".json")) {
      const data = JSON.parse(text);
      const list = Array.isArray(data) ? data : data && Array.isArray(data.cases) ? data.cases : null;
      return list ? list.length : null;
    }
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "").length;
    return Math.max(0, lines - 1);
  } catch {
    return null;
  }
}

function listSources(config) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && EXTENSIONS.includes(path.extname(e.name).toLowerCase())) {
        out.push({ file: full, rel: relOf(config, full), size: fs.statSync(full).size, rows: countRows(full) });
      }
    }
  };
  walk(dataDir(config));
  // Files in data/ itself first, then the folders.
  return out.sort((a, b) => a.rel.split("/").length - b.rel.split("/").length || a.rel.localeCompare(b.rel));
}

function currentSource(config) {
  const fallback = { file: config.csvPath, rel: relOf(config, config.csvPath), chosen: false };
  let picked;
  try {
    picked = JSON.parse(fs.readFileSync(stateFile(config), "utf8")).file;
  } catch {
    return fallback; // nothing picked
  }
  const { file, error } = resolveDataFile(config, picked);
  if (error || !fs.existsSync(file)) return fallback;
  return { file, rel: relOf(config, file), chosen: true };
}

// value: a path under data/ (relative to the project root or absolute), or
// null to go back to CSV_PATH. -> currentSource(config) after the change.
function setSource(config, value) {
  if (value === null || path.resolve(config.projectRoot, value) === config.csvPath) {
    fs.rmSync(stateFile(config), { force: true });
    return currentSource(config);
  }
  const { file, error } = resolveDataFile(config, value);
  if (error) throw new Error(error);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`no such file: ${relOf(config, file)}`);
  fs.mkdirSync(config.logDir, { recursive: true });
  fs.writeFileSync(stateFile(config), JSON.stringify({ file: relOf(config, file), set_at: new Date().toISOString() }) + "\n");
  return currentSource(config);
}

module.exports = { listSources, currentSource, setSource, resolveDataFile, countRows };
