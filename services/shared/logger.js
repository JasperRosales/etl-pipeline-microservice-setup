// Structured logging for every service (Issue 7, Day 7), in two forms:
//
//   logs/<service>.jsonl   one JSON object per line, for tools and the TUI
//   console                one readable line per event (log-format.js), which
//                          start-etl.ps1 and the TUI capture in <service>.out.log
//
//   const log = createLogger("loader", config.logDir);
//   log.info("load", { run_id, batch_id, status, inserted });
//   log.error("load_failed", { message: err.message });
//
// Fields with no information (undefined, null, [] and {}) are left out, so
// each line carries only what happened. Logging must never take a service
// down: file write failures are swallowed.

"use strict";

const fs = require("fs");
const path = require("path");
const { formatEvent } = require("./log-format");

function isEmpty(v) {
  if (v === undefined || v === null) return true;
  if (Array.isArray(v)) return v.length === 0;
  return typeof v === "object" && Object.keys(v).length === 0;
}

function compact(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) if (!isEmpty(v)) out[k] = v;
  return out;
}

function createLogger(serviceName, logDir) {
  fs.mkdirSync(logDir, { recursive: true });
  const file = path.join(logDir, `${serviceName}.jsonl`);

  function write(level, event, fields) {
    const entry = { ts: new Date().toISOString(), service: serviceName, level, event, ...compact(fields) };
    try {
      fs.appendFileSync(file, JSON.stringify(entry) + "\n");
    } catch {
      // Never fail a request because the log file could not be written.
    }
    const line = formatEvent(entry);
    if (level === "error") console.error(line);
    else console.log(line);
  }

  return {
    file,
    info: (event, fields = {}) => write("info", event, fields),
    warn: (event, fields = {}) => write("warn", event, fields),
    error: (event, fields = {}) => write("error", event, fields),
  };
}

module.exports = { createLogger, compact };
