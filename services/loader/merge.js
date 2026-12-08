// Table writers for one load. Called inside the load's single IMMEDIATE
// transaction; every row runs in its own SAVEPOINT, so a row that breaks a
// constraint is rolled back on its own and recorded as a reject while the
// rest of the batch continues.
//
//   table               load type    write logic                     match key
//   dim_date            incremental  insert if missing (static)      date_key
//   dim_store           incremental  upsert, SCD Type 1              store_id
//   dim_cashier         incremental  insert if missing               cashier_id
//   dim_payment_method  incremental  upsert, SCD Type 1              payment_method
//   dim_product         incremental  SCD Type 2 (close + new row)    product_id + is_current
//   fact_sales          incremental  upsert (update when changed)    source + transaction_id
//   fact_sales_item     incremental  upsert, stale lines deleted     sales_key + line_no
//
// Facts resolve surrogate keys from the dimensions loaded just before them. A
// missing natural key (no store in the source) maps to the Unknown member
// (key 0); a natural key that is not found is a lookup miss, also mapped to
// Unknown and reported by the post-load unknown_members check.

"use strict";

const { rowProblem, naturalKey } = require("./contract");

class RowReject extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const SALE_COLS = ["date_key", "store_key", "cashier_key", "payment_method_key", "sale_hour", "transaction_ts", "currency",
  "gross_amount_minor", "discount_minor", "net_amount_minor", "item_count", "dedupe_hash"];
const ITEM_COLS = ["product_key", "date_key", "qty", "unit_price_minor", "line_total_minor"];

function statements(db) {
  const p = (sql) => db.prepare(sql);
  return {
    dateIns: p(`INSERT INTO dim_date (date_key, full_date, year, quarter, month, month_name, day, day_of_week, day_name, is_weekend, batch_id, inserted_at)
                VALUES (@date_key, @full_date, @year, @quarter, @month, @month_name, @day, @day_of_week, @day_name, @is_weekend, @batch_id, @ts)
                ON CONFLICT (date_key) DO NOTHING`),
    storeGet: p("SELECT store_key, store_name FROM dim_store WHERE store_id = ?"),
    storeIns: p("INSERT INTO dim_store (store_id, store_name, batch_id, inserted_at, updated_at) VALUES (@store_id, @store_name, @batch_id, @ts, @ts)"),
    storeUpd: p("UPDATE dim_store SET store_name = @store_name, batch_id = @batch_id, updated_at = @ts WHERE store_key = @key"),
    cashierGet: p("SELECT cashier_key FROM dim_cashier WHERE cashier_id = ?"),
    cashierIns: p("INSERT INTO dim_cashier (cashier_id, batch_id, inserted_at, updated_at) VALUES (@cashier_id, @batch_id, @ts, @ts)"),
    payGet: p("SELECT payment_method_key, payment_method_name FROM dim_payment_method WHERE payment_method = ?"),
    payIns: p(`INSERT INTO dim_payment_method (payment_method, payment_method_name, batch_id, inserted_at, updated_at)
               VALUES (@payment_method, @payment_method_name, @batch_id, @ts, @ts)`),
    payUpd: p("UPDATE dim_payment_method SET payment_method_name = @payment_method_name, batch_id = @batch_id, updated_at = @ts WHERE payment_method_key = @key"),
    productCur: p("SELECT product_key, product_name, effective_from FROM dim_product WHERE product_id = ? AND is_current = 1"),
    productIns: p(`INSERT INTO dim_product (product_id, product_name, effective_from, effective_to, is_current, batch_id, inserted_at, updated_at)
                   VALUES (@product_id, @product_name, @effective_from, NULL, 1, @batch_id, @ts, @ts)`),
    productClose: p("UPDATE dim_product SET effective_to = @effective_to, is_current = 0, updated_at = @ts WHERE product_key = @key"),
    saleGet: p(`SELECT sales_key, ${SALE_COLS.join(", ")} FROM fact_sales WHERE source = ? AND transaction_id = ?`),
    saleIns: p(`INSERT INTO fact_sales (source, transaction_id, ${SALE_COLS.join(", ")}, batch_id, load_run_id, inserted_at, updated_at)
                VALUES (@source, @transaction_id, ${SALE_COLS.map((c) => `@${c}`).join(", ")}, @batch_id, @run_id, @ts, @ts)`),
    saleUpd: p(`UPDATE fact_sales SET ${SALE_COLS.map((c) => `${c} = @${c}`).join(", ")}, batch_id = @batch_id, load_run_id = @run_id, updated_at = @ts
                WHERE sales_key = @sales_key`),
    itemGet: p(`SELECT sales_item_key, ${ITEM_COLS.join(", ")} FROM fact_sales_item WHERE sales_key = ? AND line_no = ?`),
    itemIns: p(`INSERT INTO fact_sales_item (sales_key, line_no, ${ITEM_COLS.join(", ")}, batch_id)
                VALUES (@sales_key, @line_no, ${ITEM_COLS.map((c) => `@${c}`).join(", ")}, @batch_id)`),
    itemUpd: p(`UPDATE fact_sales_item SET ${ITEM_COLS.map((c) => `${c} = @${c}`).join(", ")}, batch_id = @batch_id WHERE sales_item_key = @key`),
    itemStale: p("DELETE FROM fact_sales_item WHERE sales_key = ? AND line_no > ?"),
  };
}

function createWriter(db, { batchId, runId, now }) {
  const q = statements(db);
  const base = { batch_id: batchId, run_id: runId, ts: now.toISOString() };
  const savepoint = db.transaction((fn, row) => fn(row)); // nested call -> SAVEPOINT
  const rejectedSales = new Set();
  const acceptedSales = new Map(); // "source|transaction_id" -> highest line_no received
  const misses = { store: 0, cashier: 0, payment_method: 0, product: 0 };
  let pending = []; // lookup misses of the current row, kept only if it is written

  function lookup(stmt, value, kind, column) {
    if (value === null || value === undefined) return 0;
    const found = stmt.get(value);
    if (found) return found[column];
    pending.push(kind);
    return 0;
  }

  const writers = {
    dim_date: (row) => (q.dateIns.run({ ...row, ...base }).changes ? "inserted" : "unchanged"),
    dim_store(row) {
      const cur = q.storeGet.get(row.store_id);
      if (!cur) return q.storeIns.run({ ...row, ...base }) && "inserted";
      if (cur.store_name === row.store_name) return "unchanged";
      q.storeUpd.run({ ...row, ...base, key: cur.store_key });
      return "updated";
    },
    dim_cashier(row) {
      if (q.cashierGet.get(row.cashier_id)) return "unchanged";
      q.cashierIns.run({ ...row, ...base });
      return "inserted";
    },
    dim_payment_method(row) {
      const cur = q.payGet.get(row.payment_method);
      if (!cur) return q.payIns.run({ ...row, ...base }) && "inserted";
      if (cur.payment_method_name === row.payment_method_name) return "unchanged";
      q.payUpd.run({ ...row, ...base, key: cur.payment_method_key });
      return "updated";
    },
    dim_product(row) {
      const cur = q.productCur.get(row.product_id);
      if (!cur) return q.productIns.run({ ...row, ...base }) && "inserted";
      // Same name, or an older name arriving late: history is not reopened.
      if (cur.product_name === row.product_name || row.effective_from <= cur.effective_from) return "unchanged";
      q.productClose.run({ ...base, key: cur.product_key, effective_to: row.effective_from });
      q.productIns.run({ ...row, ...base });
      return "updated";
    },
    fact_sales(row) {
      const values = {
        ...row,
        ...base,
        store_key: lookup(q.storeGet, row.store_id, "store", "store_key"),
        cashier_key: lookup(q.cashierGet, row.cashier_id, "cashier", "cashier_key"),
        payment_method_key: lookup(q.payGet, row.payment_method, "payment_method", "payment_method_key"),
      };
      const cur = q.saleGet.get(row.source, row.transaction_id);
      if (!cur) return q.saleIns.run(values) && "inserted";
      if (SALE_COLS.every((c) => cur[c] === values[c])) return "unchanged";
      q.saleUpd.run({ ...values, sales_key: cur.sales_key });
      return "updated";
    },
    fact_sales_item(row) {
      const parent = `${row.source}|${row.transaction_id}`;
      if (rejectedSales.has(parent)) throw new RowReject("parent_rejected", "the sale this line belongs to was rejected in this batch");
      const sale = q.saleGet.get(row.source, row.transaction_id);
      if (!sale) throw new RowReject("parent_missing", "no fact_sales row for this transaction");
      const values = { ...row, ...base, sales_key: sale.sales_key, product_key: lookup(q.productCur, row.product_id, "product", "product_key") };
      const cur = q.itemGet.get(sale.sales_key, row.line_no);
      if (!cur) return q.itemIns.run(values) && "inserted";
      if (ITEM_COLS.every((c) => cur[c] === values[c])) return "unchanged";
      q.itemUpd.run({ ...values, key: cur.sales_item_key });
      return "updated";
    },
  };

  function writeTable(table, rows) {
    const started = Date.now();
    const stats = { table, received: rows.length, inserted: 0, updated: 0, unchanged: 0, deleted: 0, rejected: 0, rejects: [], misses: 0 };
    const reject = (row, i, code, message) => {
      stats.rejected++;
      stats.rejects.push({ table, row_no: i + 1, natural_key: naturalKey(table, row), error_code: code, error_message: message, row });
      if (table === "fact_sales") rejectedSales.add(`${row.source}|${row.transaction_id}`);
    };

    rows.forEach((row, i) => {
      const problem = rowProblem(table, row);
      if (problem) return reject(row, i, "contract_violation", problem);
      pending = [];
      try {
        stats[savepoint(writers[table], row)]++;
      } catch (err) {
        if (err instanceof RowReject) return reject(row, i, err.code, err.message);
        if (typeof err.code === "string" && err.code.startsWith("SQLITE_CONSTRAINT")) return reject(row, i, "constraint_violation", err.message);
        throw err; // anything else (disk full, I/O error) fails the whole batch
      }
      for (const kind of pending) misses[kind]++;
      stats.misses += pending.length;
      if (table === "fact_sales") acceptedSales.set(`${row.source}|${row.transaction_id}`, 0);
      if (table === "fact_sales_item") {
        const key = `${row.source}|${row.transaction_id}`;
        acceptedSales.set(key, Math.max(acceptedSales.get(key) || 0, row.line_no));
      }
    });

    // A sale that now has fewer lines than before loses the extra old lines.
    if (table === "fact_sales_item") {
      for (const [key, maxLine] of acceptedSales) {
        const [source, transactionId] = splitKey(key);
        const sale = q.saleGet.get(source, transactionId);
        if (sale) stats.deleted += q.itemStale.run(sale.sales_key, maxLine).changes;
      }
    }
    stats.duration_ms = Date.now() - started;
    return stats;
  }

  return { writeTable, acceptedSales, rejectedSales, misses };
}

function splitKey(key) {
  const i = key.indexOf("|");
  return [key.slice(0, i), key.slice(i + 1)];
}

module.exports = { createWriter, splitKey, RowReject };
