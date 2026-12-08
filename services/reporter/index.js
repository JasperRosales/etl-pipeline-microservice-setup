// Reporter service (port 3004). Read-only views of the sales warehouse.
// Contract: docs/http-contract.md section 5.
//
//   GET /report/daily?date=YYYY-MM-DD[&tz=+08:00]   one local day: totals, stores, payments, top items
//   GET /report/activity[?limit=20]                 latest runs, batches and notifications
//   GET /report/summary[?from=..&to=..]             everything the dashboard shows (summary.js)
//   GET /dashboard                                  the sales dashboard (static page in ./dashboard)
//   GET /health
//
// Every query reads the star schema through a read-only connection, so the
// reporter can never change data. An empty day is a valid report (zero
// counts + a warning), never an error.

"use strict";

const path = require("path");
const express = require("express");
const { start, sendError } = require("../shared/app");
const { openWarehouse } = require("../loader/schema");
const { dayRange } = require("./day-range");
const { DAILY, ACTIVITY } = require("./queries");
const { buildSummary } = require("./summary");

start("reporter", (app, ctx) => {
  const { config, log } = ctx;

  function withDb(res, fn) {
    let db;
    try {
      db = openWarehouse(config.dbPath, { readonly: true, fileMustExist: true });
    } catch (err) {
      return sendError(res, 503, "not_ready", `database unavailable: ${err.message}`);
    }
    try {
      fn(db);
    } catch (err) {
      const missing = /no such table/.test(err.message);
      log.error("report_failed", { message: err.message });
      sendError(res, missing ? 503 : 500, missing ? "not_ready" : "internal_error", missing ? `run npm run db:init first (${err.message})` : `report query failed: ${err.message}`);
    } finally {
      db.close();
    }
  }

  // Rejects unknown or repeated query parameters (?date=a&date=b arrives as an
  // array) so a typo is a 400 instead of a silently different report.
  function queryProblem(query, allowed) {
    for (const [key, value] of Object.entries(query)) {
      if (!allowed.includes(key)) return `unknown query parameter "${key}" (allowed: ${allowed.join(", ")})`;
      if (typeof value !== "string") return `query parameter "${key}" must be given once`;
    }
    return null;
  }

  app.get("/report/daily", (req, res) => {
    const problem = queryProblem(req.query, ["date", "tz"]);
    if (problem) return sendError(res, 400, "invalid_request", problem);
    const date = req.query.date;
    const range = dayRange(date, req.query.tz);
    if (range.error) return sendError(res, 400, "invalid_request", range.error);

    withDb(res, (db) => {
      const p = { start: range.start, end: range.end };
      const totals = db.prepare(DAILY.totals).get(p);
      const currencies = db.prepare(DAILY.currencies).all(p);
      const warnings = [];
      if (totals.n === 0) warnings.push("no transactions for this date");
      if (currencies.length > 1) warnings.push(`mixed currencies: ${currencies.map((c) => c.currency).join(", ")}; totals add them together`);
      log.info("report", { date, tz: range.tz, transactions_count: totals.n });
      res.json({
        date,
        tz: range.tz,
        range: { start: range.start, end: range.end },
        generated_at: new Date().toISOString(),
        transactions_count: totals.n,
        sales_total_minor: totals.total,
        currency: currencies.length ? currencies[0].currency : null,
        by_store: db.prepare(DAILY.byStore).all(p),
        by_payment: db.prepare(DAILY.byPayment).all(p),
        top_items: db.prepare(DAILY.topItems).all(p),
        warnings,
      });
    });
  });

  app.get("/report/activity", (req, res) => {
    const problem = queryProblem(req.query, ["limit"]);
    if (problem) return sendError(res, 400, "invalid_request", problem);
    // Digits only: Number() would also accept "0x10", "1e1" and " 5".
    const limit = req.query.limit === undefined ? 20 : /^\d{1,3}$/.test(req.query.limit) ? Number(req.query.limit) : NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return sendError(res, 400, "invalid_request", "limit must be an integer between 1 and 100");
    }
    withDb(res, (db) => {
      const loaded = db.prepare(ACTIVITY.loaded).get();
      res.json({
        generated_at: new Date().toISOString(),
        loaded_transactions: loaded.n,
        last_loaded_at: loaded.last_loaded_at,
        runs: db.prepare(ACTIVITY.runs).all(limit),
        batches: db.prepare(ACTIVITY.batches).all(limit),
        notifications: db.prepare(ACTIVITY.notifications).all(limit),
      });
    });
  });

  app.get("/report/summary", (req, res) => {
    const problem = queryProblem(req.query, ["from", "to"]);
    if (problem) return sendError(res, 400, "invalid_request", problem);
    withDb(res, (db) => {
      const summary = buildSummary(db, req.query, config.businessTz);
      if (summary.error) return sendError(res, 400, "invalid_request", summary.error);
      res.json(summary);
    });
  });

  app.get("/", (req, res) => res.redirect("/dashboard/"));
  // express.static itself redirects "/dashboard" to "/dashboard/"; a route for
  // "/dashboard" would also match "/dashboard/" and loop.
  app.use("/dashboard", express.static(path.join(__dirname, "dashboard"), { index: "index.html", maxAge: 0 }));
});
