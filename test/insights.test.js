// Dashboard insights (services/reporter/insights.js): plain-language findings
// derived from the summary, and the honesty rules behind them.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { insights } = require("../services/reporter/insights");

function summary(overrides = {}) {
  const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, sales: hour === 18 ? 8 : hour === 19 ? 6 : hour >= 9 && hour <= 21 ? 1 : 0 }));
  return {
    tz: "+08:00",
    range: { from: "2026-11-08", to: "2026-12-07", days: 30 },
    previous: { from: "2026-10-09", to: "2026-11-07", complete: true },
    kpis: { revenue_minor: 1_320_000, sales: 40, avg_ticket_minor: 33_000, discount_minor: 10_000, discount_rate: 0.01 },
    previous_kpis: { revenue_minor: 1_000_000, sales: 40, avg_ticket_minor: 25_000 },
    by_store: [
      { store_id: "STORE-BATANGAS", store_name: "Batangas", revenue_minor: 700_000, sales: 20, share: 0.53 },
      { store_id: "STORE-LIPA", store_name: "Lipa", revenue_minor: 620_000, sales: 20, share: 0.47 },
    ],
    by_payment: [
      { code: "CASH", name: "Cash", share: 0.5 },
      { code: "GCASH", name: "GCash", share: 0.3 },
      { code: "MAYA", name: "Maya", share: 0.2 },
    ],
    products: [
      { product_id: "B", product_name: "Bundle", revenue_minor: 900_000, qty: 10 },
      { product_id: "S", product_name: "Salsa", revenue_minor: 420_000, qty: 30 },
    ],
    by_hour: byHour,
    by_weekday: [],
    pipeline: { held: 0, failed: 0, last_published_at: "2026-12-07T23:58:56.000Z" },
    ...overrides,
  };
}

const titles = (list) => list.map((i) => i.title);

test("states the trend, stores, rush hours, products, payments and discounts", () => {
  const list = insights(summary());
  assert.ok(titles(list).includes("Revenue up 32%"));
  assert.match(list.find((i) => i.title === "Revenue up 32%").text, /average ticket up 32%/);
  assert.ok(titles(list).includes("Batangas leads with 53% of revenue"));
  assert.ok(titles(list).includes("Rush hours: 6PM–8PM"));
  assert.match(list.find((i) => i.title === "Bundle earns the most").text, /Salsa sells the most units \(30\)/);
  assert.match(list.find((i) => i.title === "Cash is 50% of revenue").text, /E-wallets \(GCash and Maya\) are 50%/);
  assert.equal(list.find((i) => i.title.startsWith("Discounts")).kind, "info");
});

test("the trust line uses business time", () => {
  const trust = insights(summary()).find((i) => i.title === "Numbers are checked");
  assert.match(trust.text, /Last update Dec 8, 7:58 AM\./);
});

test("no trend claim when the previous period is not fully covered by data", () => {
  const list = insights(summary({ previous: { from: "2026-10-09", to: "2026-11-07", complete: false } }));
  assert.ok(!list.some((i) => /^Revenue (up|down|is flat)/.test(i.title)));
});

test("a held or failed batch comes first as an alert", () => {
  const held = insights(summary({ pipeline: { held: 2, failed: 0, last_published_at: null } }));
  assert.deepEqual([held[0].kind, held[0].title], ["alert", "2 batches waiting for review"]);
  const failed = insights(summary({ pipeline: { held: 0, failed: 1, last_published_at: null } }));
  assert.equal(failed[0].title, "The last load failed");
});

test("discounts above 5% of gross are an alert; an empty range says so", () => {
  const list = insights(summary({ kpis: { ...summary().kpis, discount_rate: 0.08 } }));
  assert.equal(list.find((i) => i.title.startsWith("Discounts")).kind, "alert");
  assert.deepEqual(titles(insights(summary({ kpis: { ...summary().kpis, sales: 0 } }))), ["No sales in this range"]);
});
