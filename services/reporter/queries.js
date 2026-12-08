// Read-only SQL for the reporter and the dashboard, all against the star
// schema (fact_sales, fact_sales_item and their dimensions). Amounts are
// INTEGER centavos. Unit-tested through test/reporter.test.js.

"use strict";

// /report/daily: julianday() compares instants, so "...:00Z" and "...:00.000Z" both match.
const IN_DAY = "julianday(f.transaction_ts) >= julianday(@start) AND julianday(f.transaction_ts) < julianday(@end)";

const DAILY = {
  totals: `SELECT COUNT(*) AS n, COALESCE(SUM(f.net_amount_minor), 0) AS total FROM fact_sales f WHERE ${IN_DAY}`,
  currencies: `SELECT f.currency, COUNT(*) AS n FROM fact_sales f WHERE ${IN_DAY} GROUP BY f.currency ORDER BY n DESC`,
  byStore: `SELECT s.store_id, COUNT(*) AS transactions_count, SUM(f.net_amount_minor) AS sales_total_minor
            FROM fact_sales f JOIN dim_store s USING (store_key) WHERE ${IN_DAY}
            GROUP BY s.store_id ORDER BY sales_total_minor DESC`,
  byPayment: `SELECT p.payment_method, COUNT(*) AS transactions_count, SUM(f.net_amount_minor) AS sales_total_minor
              FROM fact_sales f JOIN dim_payment_method p USING (payment_method_key) WHERE ${IN_DAY}
              GROUP BY p.payment_method ORDER BY sales_total_minor DESC`,
  topItems: `SELECT p.product_id AS sku, p.product_name AS name, SUM(i.qty) AS qty, SUM(i.line_total_minor) AS sales_total_minor
             FROM fact_sales_item i JOIN fact_sales f USING (sales_key) JOIN dim_product p USING (product_key)
             WHERE ${IN_DAY} GROUP BY p.product_id ORDER BY qty DESC, sales_total_minor DESC LIMIT 5`,
};

const ACTIVITY = {
  runs: `SELECT run_id, started_at, finished_at, status, decision, batch_id, rows_in, rows_out, records_inserted, records_updated,
                records_unchanged, records_rejected, error
         FROM etl_runs ORDER BY started_at DESC LIMIT ?`,
  batches: `SELECT batch_id, status, decision, handover_status, reason, attempts, window_start, window_end, records_received,
                   records_loaded, records_rejected, reviewed_by, first_seen_at, updated_at, published_at
            FROM etl_batches ORDER BY updated_at DESC LIMIT ?`,
  notifications: "SELECT id, channel, subject, body, sent_at FROM notifications ORDER BY id DESC LIMIT ?",
  loaded: "SELECT COUNT(*) AS n, MAX(updated_at) AS last_loaded_at FROM fact_sales",
};

// /report/summary: one business-date range [from, to] as YYYYMMDD keys.
const RANGE = "f.date_key BETWEEN @from AND @to";

const SUMMARY = {
  dataRange: "SELECT MIN(date_key) AS first, MAX(date_key) AS last FROM fact_sales",
  kpis: `SELECT COUNT(*) AS sales, COALESCE(SUM(f.net_amount_minor), 0) AS revenue, COALESCE(SUM(f.gross_amount_minor), 0) AS gross,
                COALESCE(SUM(f.discount_minor), 0) AS discount, COALESCE(SUM(f.item_count), 0) AS items,
                COUNT(DISTINCT f.currency) AS currencies, MAX(f.currency) AS currency
         FROM fact_sales f WHERE ${RANGE}`,
  daily: `SELECT d.full_date AS date, d.date_key, COUNT(f.sales_key) AS sales, COALESCE(SUM(f.net_amount_minor), 0) AS revenue
          FROM fact_sales f JOIN dim_date d USING (date_key) WHERE ${RANGE} GROUP BY d.date_key ORDER BY d.date_key`,
  byStore: `SELECT s.store_id, s.store_name, COUNT(*) AS sales, SUM(f.net_amount_minor) AS revenue
            FROM fact_sales f JOIN dim_store s USING (store_key) WHERE ${RANGE} GROUP BY s.store_key ORDER BY revenue DESC`,
  byPayment: `SELECT p.payment_method AS code, p.payment_method_name AS name, COUNT(*) AS sales, SUM(f.net_amount_minor) AS revenue
              FROM fact_sales f JOIN dim_payment_method p USING (payment_method_key) WHERE ${RANGE}
              GROUP BY p.payment_method_key ORDER BY revenue DESC`,
  products: `SELECT p.product_id, p.product_name, SUM(i.qty) AS qty, SUM(i.line_total_minor) AS revenue, COUNT(DISTINCT i.sales_key) AS sales
             FROM fact_sales_item i JOIN fact_sales f USING (sales_key) JOIN dim_product p USING (product_key)
             WHERE ${RANGE} GROUP BY p.product_id ORDER BY revenue DESC`,
  byHour: `SELECT f.sale_hour AS hour, COUNT(*) AS sales, SUM(f.net_amount_minor) AS revenue
           FROM fact_sales f WHERE ${RANGE} GROUP BY f.sale_hour ORDER BY f.sale_hour`,
  byWeekday: `SELECT d.day_of_week AS dow, d.day_name AS name, COUNT(*) AS sales, SUM(f.net_amount_minor) AS revenue
              FROM fact_sales f JOIN dim_date d USING (date_key) WHERE ${RANGE} GROUP BY d.day_of_week ORDER BY d.day_of_week`,
  cashiers: `SELECT c.cashier_id, COUNT(*) AS sales, SUM(f.net_amount_minor) AS revenue, ROUND(AVG(f.net_amount_minor)) AS avg_ticket
             FROM fact_sales f JOIN dim_cashier c USING (cashier_key) WHERE ${RANGE} GROUP BY c.cashier_key ORDER BY revenue DESC`,
  storeDaily: `SELECT s.store_name, f.date_key, SUM(f.net_amount_minor) AS revenue
               FROM fact_sales f JOIN dim_store s USING (store_key) WHERE ${RANGE} GROUP BY s.store_key, f.date_key`,
  pipeline: `SELECT
               (SELECT COUNT(*) FROM etl_batches WHERE status = 'HELD') AS held,
               (SELECT COUNT(*) FROM etl_batches WHERE status = 'FAILED') AS failed,
               (SELECT COUNT(*) FROM etl_batches WHERE status = 'REJECTED') AS rejected,
               (SELECT COUNT(*) FROM etl_batches WHERE status = 'SUCCESS') AS loaded,
               (SELECT MAX(published_at) FROM etl_batches WHERE status = 'SUCCESS') AS last_published_at,
               (SELECT COUNT(*) FROM load_rejects) AS load_rejects`,
  lastBatch: `SELECT batch_id, status, decision, reason, window_start, window_end, records_received, records_loaded, records_rejected,
                     updated_at, published_at, reviewed_by
              FROM etl_batches ORDER BY updated_at DESC LIMIT 1`,
  lastLoad: `SELECT table_name, status, records_received, records_inserted, records_updated, records_unchanged, records_rejected,
                    pre_load_result, post_load_result, load_end_ts
             FROM load_log WHERE run_id = (SELECT run_id FROM load_log ORDER BY load_log_id DESC LIMIT 1) ORDER BY load_log_id`,
};

module.exports = { DAILY, ACTIVITY, SUMMARY };
