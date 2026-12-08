// Extends the demo POS export (data/transactions.csv) with November and early
// December sales, so the dashboard has a trend to show. The original 120
// October sales (lines 1-121) are kept byte for byte; everything after them
// is regenerated, deterministically (seeded random numbers), so rerunning
// gives the same file.
//
//   npm run demo-data
//
// The generated sales follow simple, believable patterns: more sales toward
// the holidays, busier weekends (Nasugbu most of all), lunch and after-work
// rush hours, cash slowly giving way to GCash, bundles selling on weekends,
// and a December spike for the Mango Habanero salsa. Every row passes the
// transformer: the amount is the items total minus the discount.

"use strict";

const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "..", "data", "transactions.csv");
const KEEP_LINES = 121; // header + the original 120 October sales
const FIRST_DAY = Date.UTC(2026, 10, 1); // 2026-11-01
const LAST_DAY = Date.UTC(2026, 11, 7); // 2026-12-07
const TZ_HOURS = 8; // Asia/Manila

const PRODUCTS = [
  ["SAL-001", "Classic Salsa Roja 250g", 14900, 20],
  ["SAL-002", "Salsa Verde 250g", 15900, 15],
  ["SAL-003", "Mango Habanero Salsa 250g", 18900, 7],
  ["CHP-001", "Tortilla Chips 200g", 9900, 12],
  ["CHP-002", "Spicy Nacho Chips 200g", 10900, 8],
  ["GUA-001", "Guacamole Cup 150g", 12900, 10],
  ["BEV-001", "Horchata 350ml", 8500, 8],
  ["BEV-002", "Calamansi Soda 330ml", 6500, 8],
  ["BUN-001", "Fiesta Bundle (Salsa + Chips + Guac)", 32900, 12],
];
const STORES = [
  ["STORE-LIPA", ["C-101", "C-102"], 36],
  ["STORE-NASUGBU", ["C-103", "C-104"], 34],
  ["STORE-BATANGAS", ["C-102", "C-104"], 30],
];
// Local hours 9:00-21:00; lunch and after-work peaks.
const HOUR_WEIGHTS = { 9: 2, 10: 3, 11: 6, 12: 7, 13: 5, 14: 3, 15: 3, 16: 4, 17: 7, 18: 8, 19: 6, 20: 3, 21: 1 };

// mulberry32: small, seeded, good enough for demo data.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20261208);

function pick(entries) {
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let r = rand() * total;
  for (const [value, w] of entries) if ((r -= w) < 0) return value;
  return entries[entries.length - 1][0];
}

const money = (minor) => (minor / 100).toFixed(2);
const csvCell = (s) => `"${String(s).replace(/"/g, '""')}"`;

// One sale without its id: { ts, cells } (ids are given in time order later).
function saleRow(dayMs, progress, weekend, december) {
  const store = pick(STORES.map((s) => [s, s[2] * (weekend && s[0] === "STORE-NASUGBU" ? 1.5 : 1) * (s[0] === "STORE-BATANGAS" ? 1 + progress * 0.4 : 1)]));
  const cashier = store[1][Math.floor(rand() * store[1].length)];
  const hour = Number(pick(Object.entries(HOUR_WEIGHTS)));
  const ts = new Date(dayMs + (hour - TZ_HOURS) * 3600_000 + Math.floor(rand() * 3600) * 1000).toISOString();
  const cashShare = 42 - progress * 12;
  const payment = pick([["cash", cashShare], ["gcash", 14 + progress * 12], ["maya", 19], ["card", 25]]);

  const lines = 1 + Math.floor(rand() * rand() * 3.2);
  const items = [];
  let gross = 0;
  for (let i = 0; i < lines; i++) {
    const [sku, name, price] = pick(PRODUCTS.map((p) => [p, p[3] * (p[0] === "BUN-001" && weekend ? 1.6 : 1) * (p[0] === "SAL-003" && december ? 2.2 : 1)]));
    const qty = 1 + Math.floor(rand() * rand() * 4);
    items.push({ sku, name, qty, unit_price: money(price) });
    gross += qty * price;
  }
  const discount = rand() < 0.12 ? Math.round(gross * (rand() < 0.5 ? 0.05 : 0.1)) : 0;
  return { ts, cells: [ts, money(gross - discount), "PHP", store[0], cashier, payment, money(discount), csvCell(JSON.stringify(items))] };
}

function main() {
  const kept = fs.readFileSync(FILE, "utf8").split(/\r?\n/).slice(0, KEEP_LINES);
  const rows = [];
  let n = KEEP_LINES - 1; // last original id: SALSA-TX-00120
  const span = (LAST_DAY - FIRST_DAY) / 86_400_000;
  for (let day = FIRST_DAY; day <= LAST_DAY; day += 86_400_000) {
    const date = new Date(day);
    const progress = (day - FIRST_DAY) / 86_400_000 / span; // 0 -> 1 across the period
    const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
    const december = date.getUTCMonth() === 11;
    const expected = (4 + progress * 5) * (weekend ? 1.4 : 1) * (december ? 1.15 : 1);
    const count = Math.max(1, Math.round(expected + (rand() - 0.5) * 4));
    const dayRows = [];
    for (let i = 0; i < count; i++) dayRows.push(saleRow(day, progress, weekend, december));
    // Ids in time order within the day, like a real register.
    dayRows.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    for (const sale of dayRows) rows.push([`SALSA-TX-${String(++n).padStart(5, "0")}`, ...sale.cells].join(","));
  }
  fs.writeFileSync(FILE, [...kept, ...rows].join("\n") + "\n");
  console.log(`data/transactions.csv: ${KEEP_LINES - 1} original + ${rows.length} generated sales (through 2026-12-07)`);
}

main();
