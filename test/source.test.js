// Choosing what the extractor reads (services/extractor/source.js): TUI key v,
// npm run source, and the extractor, pipeline and seed following the pick.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { listSources, currentSource, setSource, resolveDataFile } = require("../services/extractor/source");
const { projectRoot, tempDir, isolatedEnv, runNode, request, startService } = require("./helpers");

const DEMO = path.join(projectRoot, "data", "transactions.csv");
const cfg = () => ({ projectRoot, logDir: tempDir("etl-test-source-"), csvPath: DEMO });

test("listSources shows every .csv and .json under data/, top level first, with row counts", () => {
  const files = listSources(cfg());
  const rels = files.map((f) => f.rel);
  assert.equal(rels[0], "data/transactions.csv");
  assert.ok(rels.includes("data/samples/bad-transactions.json"));
  assert.ok(rels.includes("data/samples/csv/clean.csv"));
  assert.ok(!rels.some((r) => r.endsWith(".db")), "the database is not a source");
  const byRel = Object.fromEntries(files.map((f) => [f.rel, f.rows]));
  assert.equal(byRel["data/transactions.csv"], 410);
  assert.equal(byRel["data/samples/bad-transactions.json"], 23);
  assert.equal(byRel["data/samples/csv/clean.csv"], 20);
  assert.equal(byRel["data/samples/csv/header-only.csv"], 0);
});

test("setSource picks a file under data/, and null or CSV_PATH goes back to the default", () => {
  const config = cfg();
  assert.deepEqual(currentSource(config), { file: DEMO, rel: "data/transactions.csv", chosen: false });

  const now = setSource(config, "data/samples/csv/clean.csv");
  assert.deepEqual(now, { file: path.join(projectRoot, "data", "samples", "csv", "clean.csv"), rel: "data/samples/csv/clean.csv", chosen: true });
  assert.deepEqual(currentSource(config), now, "the pick is kept on disk");
  assert.equal(setSource(config, path.join(projectRoot, "data/samples/bad-transactions.json")).rel, "data/samples/bad-transactions.json", "absolute paths work too");

  assert.equal(setSource(config, null).chosen, false);
  setSource(config, "data/samples/csv/clean.csv");
  assert.equal(setSource(config, "data/transactions.csv").chosen, false, "picking CSV_PATH is the default");

  assert.throws(() => setSource(config, "package.json"), /inside the project's data\/ folder/);
  assert.throws(() => setSource(config, "data/pos.db"), /\.csv or \.json/);
  assert.throws(() => setSource(config, "data/samples/csv/nope.csv"), /no such file: data\/samples\/csv\/nope\.csv/);
  assert.deepEqual(resolveDataFile(config, ""), { error: "file must be a path under data/" });
});

test("a picked file that is deleted falls back to CSV_PATH", () => {
  const config = cfg();
  const file = path.join(projectRoot, "data", "samples", `tmp-${process.pid}.csv`);
  fs.writeFileSync(file, "id,timestamp,amount,currency\n");
  try {
    assert.equal(setSource(config, file).chosen, true);
  } finally {
    fs.rmSync(file);
  }
  assert.deepEqual(currentSource(config), { file: DEMO, rel: "data/transactions.csv", chosen: false });
});

test("npm run source lists, sets and resets the source", () => {
  const env = isolatedEnv({ LOG_DIR: tempDir("etl-test-source-"), CSV_PATH: DEMO });
  const run = (...args) => spawnSync(process.execPath, [path.join(projectRoot, "scripts", "source.js"), ...args], { cwd: projectRoot, env, encoding: "utf8" });
  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Extracting from data\/transactions\.csv \(CSV_PATH default\)/);
  assert.match(r.stdout, /● data\/transactions\.csv +410 rows/);
  r = run("data/samples/csv/few-bad-4pct.csv");
  assert.match(r.stdout, /Extracting from data\/samples\/csv\/few-bad-4pct\.csv from the next run on/);
  assert.match(run().stdout, /● data\/samples\/csv\/few-bad-4pct\.csv +25 rows/);
  r = run("README.md");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Source not changed: file must be inside the project's data\/ folder/);
  assert.match(run("--default").stdout, /data\/transactions\.csv \(CSV_PATH default\)/);
});

test("the extractor and db:seed read the picked source", async (t) => {
  const logDir = tempDir("etl-test-source-logs-");
  const dbPath = path.join(tempDir("etl-test-source-db-"), "pos.db");
  const env = isolatedEnv({ LOG_DIR: logDir, DB_PATH: dbPath, CSV_PATH: DEMO });
  setSource({ projectRoot, logDir, csvPath: DEMO }, "data/samples/csv/clean-with-discounts.csv");

  const extractor = await startService("extractor", { LOG_DIR: logDir, DB_PATH: dbPath, CSV_PATH: DEMO });
  t.after(extractor.stop);
  let r = await request("POST", `${extractor.base}/extract`, {});
  assert.equal(r.data.source_file, "clean-with-discounts.csv");
  assert.deepEqual(r.data.counts, { loaded: 16, rejected: 0, duplicate: 0 });
  r = await request("POST", `${extractor.base}/extract`, { file: "data/samples/csv/clean.csv" });
  assert.equal(r.data.source_file, "clean.csv", "an explicit file still wins for that one request");

  assert.equal(runNode(`require("./scripts/init-db.js")`, env).status, 0);
  const seeded = spawnSync(process.execPath, ["scripts/seed-db.js"], { cwd: projectRoot, env, encoding: "utf8" });
  assert.equal(seeded.status, 0, seeded.stderr);
  assert.match(seeded.stdout, /from data[\\/]samples[\\/]csv[\\/]clean-with-discounts\.csv/);
  assert.match(seeded.stdout, /warehouse: 16 sales/);
});
