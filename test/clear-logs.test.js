// npm run logs:clear / TUI key L (scripts/lib/logs.js, scripts/clear-logs.js)
// and the pieces that make clearing safe under a running service.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { clearLogs, summary } = require("../scripts/lib/logs");
const { tail } = require("../scripts/tui/term");
const { projectRoot, tempDir, isolatedEnv } = require("./helpers");

function logDir() {
  const dir = tempDir("etl-test-clear-logs-");
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write("extractor.out.log", "x".repeat(2048));
  write("extractor.err.log", "boom\n");
  write("extractor.jsonl", '{"event":"extract"}\n');
  write("loader.jsonl", '{"event":"load"}\n');
  write("service-pids.json", '{"extractor":1}');
  write("loader.stop", "");
  write("quarantine/BATCH_1.jsonl", '{"reason":"invalid_amount"}\n');
  write("smoke/extractor.jsonl", '{"event":"extract"}\n');
  return dir;
}

const size = (dir, rel) => fs.statSync(path.join(dir, rel)).size;

test("clearLogs empties the service logs and keeps everything else", () => {
  const dir = logDir();
  const r = clearLogs(dir);
  assert.deepEqual(r.cleared, ["extractor.err.log", "extractor.jsonl", "extractor.out.log", "loader.jsonl"]);
  assert.deepEqual(r.failed, []);
  assert.equal(r.bytes, 2048 + 5 + 20 + 17);
  for (const f of r.cleared) assert.equal(size(dir, f), 0, f);
  assert.equal(fs.readFileSync(path.join(dir, "service-pids.json"), "utf8"), '{"extractor":1}');
  assert.ok(fs.existsSync(path.join(dir, "loader.stop")));
  assert.ok(size(dir, "quarantine/BATCH_1.jsonl") > 0, "rejected rows stay");
  assert.ok(size(dir, "smoke/extractor.jsonl") > 0, "the smoke test's logs stay");
  assert.match(summary(r, dir), /^cleared 4 log files in .* \(2 KB\)$/);

  assert.deepEqual(clearLogs(path.join(dir, "missing")), { cleared: [], bytes: 0, failed: [] });
  assert.match(summary(clearLogs(path.join(dir, "missing")), dir), /^no service logs to clear/);
});

test("a writer in append mode carries on from the top after a clear", () => {
  const dir = tempDir("etl-test-clear-logs-");
  const file = path.join(dir, "svc.out.log");
  fs.writeFileSync(file, "");
  const fd = fs.openSync(file, "a"); // how the TUI starts services now
  fs.writeSync(fd, "old line\n".repeat(50));
  clearLogs(dir);
  fs.writeSync(fd, "new line\n");
  fs.closeSync(fd);
  assert.equal(fs.readFileSync(file, "utf8"), "new line\n");
});

test("the TUI reader skips the NUL padding a non-append writer leaves", () => {
  const dir = tempDir("etl-test-clear-logs-");
  const file = path.join(dir, "svc.out.log");
  fs.writeFileSync(file, Buffer.concat([Buffer.alloc(300), Buffer.from("12:00:00 INFO  extract ok\n")]));
  assert.deepEqual(tail(file, 10), ["12:00:00 INFO  extract ok"]);
});

test("npm run logs:clear reports what it cleared", () => {
  const dir = logDir();
  const run = (...args) =>
    spawnSync(process.execPath, [path.join(projectRoot, "scripts", "clear-logs.js"), ...args], { cwd: projectRoot, env: isolatedEnv({ LOG_DIR: dir }), encoding: "utf8" });
  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Cleared 4 log files in .* \(2 KB\)/);
  r = run();
  assert.match(r.stdout, /^Cleared 4 log files in .* \(0 KB\)/, "already empty files are cleared again, harmlessly");
  r = run("--all");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown option --all/);
});
