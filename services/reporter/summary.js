// Builds the dashboard's data (GET /report/summary): KPIs for a business-date
// range with the same-length previous period for comparison, breakdowns by
// day, store, payment method, product, hour, weekday and cashier, pipeline
// health, and plain-language insights (insights.js).
//
// Dates are business dates (BUSINESS_TZ, the dim_date calendar), inclusive.
// Without from/to the range is the last 30 days that have data.

"use strict";

const { SUMMARY } = require("./queries");
const { insights } = require("./insights");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(ymd) {
  if (typeof ymd !== "string" || !DATE_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

const toKey = (ymd) => Number(ymd.replace(/-/g, ""));
const fromKey = (key) => `${String(key).slice(0, 4)}-${String(key).slice(4, 6)}-${String(key).slice(6, 8)}`;

function addDays(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1;
}

// -> { from, to } or { error }.
function resolveRange(query, dataRange) {
  for (const k of ["from", "to"]) {
    if (query[k] !== undefined && !isRealDate(query[k])) return { error: `${k} must be a real YYYY-MM-DD date` };
  }
  const last = dataRange.last ? fromKey(dataRange.last) : new Date().toISOString().slice(0, 10);
  const to = query.to || last;
  const from = query.from || addDays(to, -29);
  if (from > to) return { error: "from must be on or before to" };
  if (daysBetween(from, to) > 3660) return { error: "the range can be at most 10 years" };
  return { from, to };
}

function kpis(db, from, to) {
  const k = db.prepare(SUMMARY.kpis).get({ from: toKey(from), to: toKey(to) });
  return {
    revenue_minor: k.revenue,
    sales: k.sales,
    avg_ticket_minor: k.sales ? Math.round(k.revenue / k.sales) : 0,
    items: k.items,
    gross_minor: k.gross,
    discount_minor: k.discount,
    discount_rate: k.gross ? k.discount / k.gross : 0,
    currency: k.currency,
    currencies: k.currencies,
  };
}

// Trailing 7-day average for each day from..to. It reads the six days before
// the range too, so the line starts on the first day; days before the first
// sale do not count as zero, and fewer than 3 days of history gives null.
function trailingAvg(byDate, from, to, first) {
  const out = {};
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const start = first && addDays(d, -6) < first ? first : addDays(d, -6);
    const n = daysBetween(start, d);
    if (n < 3) {
      out[d] = null;
      continue;
    }
    let sum = 0;
    for (let k = start; k <= d; k = addDays(k, 1)) sum += byDate[k] || 0;
    out[d] = Math.round(sum / n);
  }
  return out;
}

const share = (rows, total) => rows.map((r) => ({ ...r, share: total ? r.revenue / total : 0 }));

function buildSummary(db, query, businessTz) {
  const dataRange = db.prepare(SUMMARY.dataRange).get();
  const range = resolveRange(query, dataRange);
  if (range.error) return range;
  const { from, to } = range;
  const days = daysBetween(from, to);
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(days - 1));
  const p = { from: toKey(from), to: toKey(to) };
  const withHistory = { from: toKey(addDays(from, -6)), to: p.to };
  const first = dataRange.first ? fromKey(dataRange.first) : null;

  const current = kpis(db, from, to);
  const previous = kpis(db, prevFrom, prevTo);

  // Every day of the range, zero when nothing sold, so the trend line is honest.
  const byDay = new Map(db.prepare(SUMMARY.daily).all(withHistory).map((r) => [r.date, r]));
  const avg = trailingAvg(Object.fromEntries([...byDay].map(([d, r]) => [d, r.revenue])), from, to, first);
  const daily = [];
  for (let d = from; d <= to; d = addDays(d, 1)) daily.push({ date: d, sales: byDay.get(d)?.sales || 0, revenue_minor: byDay.get(d)?.revenue || 0, avg7_minor: avg[d] });

  const hours = new Map(db.prepare(SUMMARY.byHour).all(p).map((r) => [r.hour, r]));
  const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, sales: hours.get(h)?.sales || 0, revenue_minor: hours.get(h)?.revenue || 0 }));

  // Average per calendar day of that weekday in the range, not the raw sum.
  const weekdayCount = Array(8).fill(0);
  for (const d of daily) weekdayCount[((new Date(`${d.date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1]++;
  const weekdays = new Map(db.prepare(SUMMARY.byWeekday).all(p).map((r) => [r.dow, r]));
  const NAMES = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const byWeekday = NAMES.slice(1).map((name, i) => {
    const r = weekdays.get(i + 1);
    const n = weekdayCount[i + 1] || 1;
    return { dow: i + 1, name, days: weekdayCount[i + 1], avg_sales: (r?.sales || 0) / n, avg_revenue_minor: Math.round((r?.revenue || 0) / n) };
  });

  const total = current.revenue_minor;
  const byStore = share(db.prepare(SUMMARY.byStore).all(p).map((r) => ({ ...r, revenue_minor: r.revenue })), total);
  const byPayment = share(db.prepare(SUMMARY.byPayment).all(p).map((r) => ({ ...r, revenue_minor: r.revenue })), total);
  const products = db.prepare(SUMMARY.products).all(p).map((r) => ({ ...r, revenue_minor: r.revenue }));
  const cashiers = db.prepare(SUMMARY.cashiers).all(p).map((r) => ({ ...r, revenue_minor: r.revenue }));
  // Per store: { revenue: {date: minor}, avg7: {date: minor|null} } for the range.
  const storeDays = {};
  for (const r of db.prepare(SUMMARY.storeDaily).all(withHistory)) (storeDays[r.store_name] ||= {})[fromKey(r.date_key)] = r.revenue;
  const storeSeries = {};
  for (const [name, byDate] of Object.entries(storeDays)) {
    const revenue = {};
    for (let d = from; d <= to; d = addDays(d, 1)) revenue[d] = byDate[d] || 0;
    storeSeries[name] = { revenue, avg7: trailingAvg(byDate, from, to, first) };
  }

  const pipeline = {
    ...db.prepare(SUMMARY.pipeline).get(),
    last_batch: db.prepare(SUMMARY.lastBatch).get() || null,
    last_load: db.prepare(SUMMARY.lastLoad).all(),
  };

  const summary = {
    generated_at: new Date().toISOString(),
    tz: businessTz,
    range: { from, to, days },
    // The comparison is only fair when the previous period is fully covered by data.
    previous: { from: prevFrom, to: prevTo, complete: Boolean(dataRange.first) && toKey(prevFrom) >= dataRange.first },
    data_range: { first: dataRange.first ? fromKey(dataRange.first) : null, last: dataRange.last ? fromKey(dataRange.last) : null },
    kpis: current,
    previous_kpis: previous,
    daily,
    by_store: byStore,
    store_series: storeSeries,
    by_payment: byPayment,
    products,
    by_hour: byHour,
    by_weekday: byWeekday,
    cashiers,
    pipeline,
    warnings: [],
  };
  if (!current.sales) summary.warnings.push("no sales in this range");
  if (current.currencies > 1) summary.warnings.push("more than one currency in this range; totals add them together");
  summary.insights = insights(summary);
  return summary;
}

module.exports = { buildSummary, resolveRange, addDays, daysBetween };
