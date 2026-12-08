// npm run db:clear (scripts/clear-db.js, services/loader/clear.js) and the
// seed's bad data blocks (scripts/seed-db.js): a blocked seed writes nothing
// and a blocked --reset clears nothing.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawnSync } = require("child_process");
const Database = require("better-sqlite3");
const { projectRoot, tempDir, isolatedEnv, runNode } = require("./helpers");

const SAMPLES = path.join(projectRoot, "data", "samples", "csv");

function freshDb() {
  const dbPath = path.join(tempDir("etl-test-db-"), "pos.db");
  const env = isolatedEnv({ DB_PATH: dbPath, LOG_DIR: tempDir("etl-test-logs-"), CSV_PATH: path.join(projectRoot, "data", "transactions.csv") });
  const init = runNode(`require("./scripts/init-db.js")`, env);
  assert.equal(init.status, 0, init.stderr);
  return { dbPath, env };
}

const script = (name, env, ...args) => spawnSync(process.execPath, [path.join(projectRoot, "scripts", name), ...args], { cwd: projectRoot, env, encoding: "utf8" });
const seed = (env, ...args) => script("seed-db.js", env, ...args);
const sample = (f) => path.join(SAMPLES, f);

function counts(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  const out = { sales: n("fact_sales"), batches: n("etl_batches"), runs: n("etl_runs"), notifications: n("notifications"), stores: n("dim_store") };
  db.close();
  return out;
}

test("a seed the extractor blocks writes nothing, and --reset with it clears nothing", () => {
  const { dbPath, env } = freshDb();
  assert.equal(seed(env).status, 0);
  const before = counts(dbPath);
  assert.ok(before.sales > 0);

  for (const file of ["mostly-bad-80pct.csv", "header-only.csv", "missing-header-column.csv"]) {
    for (const args of [[], ["--reset"]]) {
      const r = seed(env, "--csv", sample(file), ...args);
      assert.equal(r.status, 1, `${file} ${args}`);
      assert.match(r.stderr, /Seed blocked by the extractor/);
      assert.match(r.stderr, /Nothing was written/);
      assert.deepEqual(counts(dbPath), before, `${file} ${args} left the warehouse as it was`);
    }
  }
  const r = seed(env, "--csv", sample("mostly-bad-80pct.csv"));
  assert.match(r.stderr, /16 of 20 rows are bad \(80%; the limit is 60%\)/);
  assert.match(r.stderr, /reasons: /);
});

test("--reset refuses a batch that would only be held; a plain seed holds it", () => {
  const { dbPath, env } = freshDb();
  assert.equal(seed(env).status, 0);
  const before = counts(dbPath);

  let r = seed(env, "--reset", "--csv", sample("review-mixed-currency.csv"));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--reset needs a batch that loads straight away, but Stage 2 says MANUAL_REVIEW \(single_currency/);
  assert.match(r.stderr, /Nothing was cleared/);
  assert.deepEqual(counts(dbPath), before);

  r = seed(env, "--csv", sample("review-mixed-currency.csv"));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /load:\s+HELD/);
  assert.equal(counts(dbPath).sales, before.sales, "a held batch publishes nothing");
});

test("--csv seeds another file; unknown options and a missing --csv value are refused", () => {
  const { dbPath, env } = freshDb();
  const r = seed(env, "--csv", sample("clean-excel-export.csv"));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /from data[\\/]samples[\\/]csv[\\/]clean-excel-export\.csv/);
  assert.equal(counts(dbPath).sales, 15);
  assert.match(seed(env, "--csv").stderr, /--csv needs a file path/);
  assert.match(seed(env, "--wipe").stderr, /unknown option --wipe/);
});

test("db:clear empties the warehouse, keeps the Unknown members, and asks unless --yes", () => {
  const { dbPath, env } = freshDb();
  assert.equal(seed(env).status, 0);

  let r = script("clear-db.js", env);
  assert.equal(r.status, 1, "no terminal and no --yes: refuse");
  assert.match(r.stderr, /pass --yes/);
  assert.ok(counts(dbPath).sales > 0);

  r = script("clear-db.js", env, "--yes");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Cleared .*pos\.db: \d+ rows removed/);
  assert.match(r.stdout, /fact_sales\s+410/);
  assert.deepEqual(counts(dbPath), { sales: 0, batches: 0, runs: 0, notifications: 0, stores: 1 });

  r = script("clear-db.js", env, "--yes");
  assert.match(r.stdout, /already empty/);

  // The next seed loads into the cleared warehouse as if it were new.
  r = seed(env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /load:\s+SUCCESS/);

  assert.match(script("clear-db.js", env, "--now").stderr, /unknown option --now/);
  const missing = script("clear-db.js", { ...env, DB_PATH: path.join(tempDir("etl-test-empty-"), "none.db") }, "--yes");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /does not exist - nothing to clear/);
});
