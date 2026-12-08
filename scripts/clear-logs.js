// Empties the service logs in LOG_DIR (scripts/lib/logs.js): every
// <service>.out.log, .err.log and .jsonl. Quarantine files, the smoke test's
// logs and the PID file stay. The TUI does the same with key L.
//
//   npm run logs:clear
//
// Safe while the services run: they keep writing to the same (now empty) files.

"use strict";

const config = require("../services/shared/config");
const { clearLogs, summary } = require("./lib/logs");

const extra = process.argv.slice(2);
if (extra.length) {
  console.error(`Clear failed: unknown option ${extra[0]}`);
  process.exit(1);
}
const result = clearLogs(config.logDir);
const text = summary(result, config.logDir);
console.log(text.charAt(0).toUpperCase() + text.slice(1));
if (result.failed.length) {
  for (const f of result.failed) console.log(`  ${f.file}: ${f.message}`);
  console.log("  Stop the services (npm run etl:stop or the TUI, z) and run it again to clear those.");
  process.exitCode = 1;
}
