// Empties the service logs in LOG_DIR: every <service>.out.log, .err.log and
// .jsonl. Leaves quarantine/ (the rejected rows of each batch), smoke/,
// service-pids.json and *.stop files alone.
//
// Used by npm run logs:clear (scripts/clear-logs.js) and the TUI (key L).
//
// Files are truncated in place, not deleted, so a running service keeps
// writing to the same file. The TUI starts services with their output in
// append mode, so they carry on from the top. A service started another way
// (start-etl.ps1 on Windows, or a TUI before this change) keeps writing at its
// old position, which pads the file with NUL bytes up to there; the TUI's
// reader (tui/term.js tail) skips them, and the padding is gone after the
// service's next restart.

"use strict";

const fs = require("fs");
const path = require("path");

const LOG_FILE = /\.(out\.log|err\.log|jsonl)$/;

// -> { cleared: [file names], bytes, failed: [{ file, message }] }
function clearLogs(logDir) {
  const result = { cleared: [], bytes: 0, failed: [] };
  let names;
  try {
    names = fs.readdirSync(logDir).filter((n) => LOG_FILE.test(n)).sort();
  } catch {
    return result; // no log directory yet: nothing to clear
  }
  for (const name of names) {
    const file = path.join(logDir, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      fs.truncateSync(file, 0);
      result.cleared.push(name);
      result.bytes += st.size;
    } catch (err) {
      // Windows refuses a file another process holds without sharing it.
      result.failed.push({ file: name, message: err.code || err.message });
    }
  }
  return result;
}

// One line for the CLI and the TUI status bar.
function summary(r, logDir) {
  const rel = path.relative(process.cwd(), logDir);
  const where = !rel || rel.startsWith("..") || path.isAbsolute(rel) ? logDir : rel;
  const kb = Math.round(r.bytes / 1024);
  let text = r.cleared.length
    ? `cleared ${r.cleared.length} log file${r.cleared.length === 1 ? "" : "s"} in ${where} (${kb} KB)`
    : `no service logs to clear in ${where}`;
  if (r.failed.length) text += `; ${r.failed.length} in use, not cleared: ${r.failed.map((f) => f.file).join(", ")}`;
  return text;
}

module.exports = { LOG_FILE, clearLogs, summary };
