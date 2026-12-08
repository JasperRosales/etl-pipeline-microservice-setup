// Empties the warehouse (services/loader/clear.js) and loads nothing.
//
//   npm run db:clear              asks first
//   npm run db:clear -- --yes     no question (the TUI asks its own: key d)
//
// Afterwards npm run db:seed or the next pipeline run loads the CSV again.
// Safe to run while the services are up: the loader writes in its own
// transactions, and SQLite waits for one to finish before clearing.

"use strict";

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const config = require("../services/shared/config");
const { openWarehouse, ensureSchema } = require("../services/loader/schema");
const { clearWarehouse } = require("../services/loader/clear");

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => (rl.close(), resolve(answer))));
}

async function main() {
  const args = process.argv.slice(2);
  for (const a of args) if (a !== "--yes") throw new Error(`unknown option ${a} (use --yes)`);
  const r = path.relative(process.cwd(), config.dbPath);
  const db = !r || r.startsWith("..") || path.isAbsolute(r) ? config.dbPath : r;
  if (!fs.existsSync(config.dbPath)) throw new Error(`database ${db} does not exist - nothing to clear`);

  if (!args.includes("--yes")) {
    if (!process.stdin.isTTY) throw new Error("not a terminal: pass --yes to clear without a question");
    const answer = await ask(`Clear ${db}? Every loaded sale, batch and audit row is deleted. [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log("Cancelled, nothing changed.");
      return;
    }
  }

  const conn = openWarehouse(config.dbPath);
  try {
    ensureSchema(conn);
    const removed = clearWarehouse(conn);
    const rows = Object.values(removed).reduce((a, b) => a + b, 0);
    if (!rows) console.log(`Cleared ${db}: it was already empty.`);
    else {
      console.log(`Cleared ${db}: ${rows} rows removed`);
      for (const [table, n] of Object.entries(removed)) console.log(`  ${table.padEnd(19)} ${String(n).padStart(6)}`);
    }
    console.log("Schema and Unknown members kept. Load again with npm run db:seed.");
  } finally {
    conn.close();
  }
}

main().catch((err) => {
  console.error(`Clear failed: ${err.message}`);
  process.exit(1);
});
