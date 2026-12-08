// Plain-language findings for the dashboard, written for a store manager,
// not an engineer. Each insight says what happened and what to do about it:
// { kind: "up" | "down" | "info" | "action" | "alert", title, text }.
// Pure function of the summary (summary.js), unit-tested in test/reporter.test.js.

"use strict";

const { parseTz, MONTH_NAMES } = require("../shared/time");

const peso = (minor) => `₱${Math.round(minor / 100).toLocaleString("en-US")}`;
const pct = (x) => `${Math.round(x * 100)}%`;

// 0 -> "12AM", 13 -> "1PM", 24 -> "12AM".
const clock = (h) => `${((h + 11) % 12) + 1}${h % 24 < 12 ? "AM" : "PM"}`;
const hourLabel = (from, to = from + 1) => `${clock(from)}–${clock(to)}`;

function trend(s) {
  const now = s.kpis.revenue_minor;
  const before = s.previous_kpis.revenue_minor;
  if (!before || !s.previous.complete) return null;
  const change = (now - before) / before;
  const ticket = s.previous_kpis.avg_ticket_minor ? (s.kpis.avg_ticket_minor - s.previous_kpis.avg_ticket_minor) / s.previous_kpis.avg_ticket_minor : 0;
  const driver = Math.abs(ticket) > 0.05 ? `average ticket ${ticket > 0 ? "up" : "down"} ${pct(Math.abs(ticket))}` : `${s.kpis.sales} sales vs ${s.previous_kpis.sales}`;
  if (Math.abs(change) < 0.03) return { kind: "info", title: "Revenue is flat", text: `${peso(now)} in these ${s.range.days} days, about the same as the ${s.range.days} days before (${driver}).` };
  return change > 0
    ? { kind: "up", title: `Revenue up ${pct(change)}`, text: `${peso(now)} vs ${peso(before)} in the previous ${s.range.days} days (${driver}).` }
    : { kind: "down", title: `Revenue down ${pct(-change)}`, text: `${peso(now)} vs ${peso(before)} in the previous ${s.range.days} days (${driver}). Check which store fell behind below.` };
}

function stores(s) {
  const rows = s.by_store.filter((r) => r.store_id !== "UNKNOWN");
  if (rows.length < 2) return null;
  const top = rows[0];
  const low = rows[rows.length - 1];
  return {
    kind: "info",
    title: `${top.store_name} leads with ${pct(top.share)} of revenue`,
    text: `${low.store_name} brings in ${pct(low.share)} (${peso(low.revenue_minor)}). Average ticket: ${rows.map((r) => `${r.store_name} ${peso(r.revenue_minor / r.sales)}`).join(", ")}.`,
  };
}

function peakHour(s) {
  const total = s.by_hour.reduce((n, h) => n + h.sales, 0);
  if (total < 10) return null;
  // Busiest two-hour window, so staffing advice covers a real shift block.
  let best = 0;
  for (let h = 1; h < 23; h++) if (s.by_hour[h].sales + s.by_hour[h + 1].sales > s.by_hour[best].sales + s.by_hour[best + 1].sales) best = h;
  const share = (s.by_hour[best].sales + s.by_hour[best + 1].sales) / total;
  return {
    kind: "action",
    title: `Rush hours: ${hourLabel(best, best + 2)}`,
    text: `${pct(share)} of all sales happen in these two hours. Put an extra cashier on the floor then and restock before ${clock(best)}.`,
  };
}

function weekdays(s) {
  const days = s.by_weekday.filter((d) => d.days > 0);
  if (days.length < 7) return null;
  const weekend = days.filter((d) => d.dow >= 6);
  const week = days.filter((d) => d.dow < 6);
  const avg = (list) => list.reduce((n, d) => n + d.avg_revenue_minor, 0) / list.length;
  const best = [...days].sort((a, b) => b.avg_revenue_minor - a.avg_revenue_minor)[0];
  const lift = avg(week) ? (avg(weekend) - avg(week)) / avg(week) : 0;
  return {
    kind: "info",
    title: `${best.name}s are the best day`,
    text: `An average ${best.name} brings ${peso(best.avg_revenue_minor)}. Weekends run ${pct(Math.abs(lift))} ${lift >= 0 ? "above" : "below"} weekdays.`,
  };
}

function products(s) {
  if (s.products.length < 2) return null;
  const byQty = [...s.products].sort((a, b) => b.qty - a.qty)[0];
  const byRevenue = s.products[0];
  const tail = s.products[s.products.length - 1];
  const same = byQty.product_id === byRevenue.product_id;
  return {
    kind: "action",
    title: `${byRevenue.product_name} earns the most`,
    text: `${peso(byRevenue.revenue_minor)} from ${byRevenue.qty} sold${same ? "" : `; ${byQty.product_name} sells the most units (${byQty.qty})`}. ` +
      `${tail.product_name} is last at ${peso(tail.revenue_minor)}: bundle it or cut its shelf space.`,
  };
}

function payments(s) {
  const cash = s.by_payment.find((p) => p.code === "CASH");
  const wallets = s.by_payment.filter((p) => p.code === "GCASH" || p.code === "MAYA");
  if (!cash || !s.kpis.revenue_minor) return null;
  const walletShare = wallets.reduce((n, p) => n + p.share, 0);
  return {
    kind: "info",
    title: `Cash is ${pct(cash.share)} of revenue`,
    text: `E-wallets (GCash and Maya) are ${pct(walletShare)}. Every store should keep its QR stand visible at the counter.`,
  };
}

function discounts(s) {
  if (!s.kpis.discount_minor) return null;
  return {
    kind: s.kpis.discount_rate > 0.05 ? "alert" : "info",
    title: `Discounts cost ${peso(s.kpis.discount_minor)}`,
    text: `${pct(s.kpis.discount_rate)} of gross sales.${s.kpis.discount_rate > 0.05 ? " That is above the 5% guide; review which promos are running." : " Within the 5% guide."}`,
  };
}

// ISO instant -> "Dec 8, 7:58 AM" in the business time zone.
function stamp(iso, tz) {
  const d = new Date(Date.parse(iso) + (parseTz(tz) || 0) * 60_000);
  const h = d.getUTCHours();
  return `${MONTH_NAMES[d.getUTCMonth()].slice(0, 3)} ${d.getUTCDate()}, ${((h + 11) % 12) + 1}:${String(d.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

function trust(s) {
  const p = s.pipeline;
  if (p.held) return { kind: "alert", title: `${p.held} batch${p.held > 1 ? "es" : ""} waiting for review`, text: "New sales are held until someone approves them in the ETL control panel (npm run tui, tab 2). Numbers here may be behind." };
  if (p.failed) return { kind: "alert", title: "The last load failed", text: "It was rolled back and will retry automatically. Numbers here are from the last good load." };
  if (!p.last_published_at) return null;
  return { kind: "info", title: "Numbers are checked", text: `Every loaded batch reconciled to the centavo. Last update ${stamp(p.last_published_at, s.tz)}.` };
}

function insights(summary) {
  if (!summary.kpis.sales) return [{ kind: "info", title: "No sales in this range", text: "Pick a wider range or check that the pipeline is running." }];
  return [trust(summary), trend(summary), stores(summary), peakHour(summary), weekdays(summary), products(summary), payments(summary), discounts(summary)]
    .filter(Boolean)
    .sort((a, b) => (a.kind === "alert" ? -1 : 0) - (b.kind === "alert" ? -1 : 0));
}

module.exports = { insights, hourLabel, peso };
