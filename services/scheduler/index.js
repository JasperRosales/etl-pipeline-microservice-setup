// Scheduler service (serves /health on port 3006) - the pipeline orchestrator.
// Contract: docs/http-contract.md sections 2 and 5.
//
// On every ETL_CRON tick it runs the pipeline as an HTTP client with the
// contract's 10s timeout per call (pipeline.js):
//   POST /extract -> POST /transform -> POST /load -> POST /notify
// and stops after /extract when the extractor stops the batch: bad data
// (REJECTED) or a batch already loaded (DUPLICATE), see services/extractor/gate.js.
// minting the pipeline run ID (RUN_...) and passing each stage's handover to
// the next: the extraction metadata to the transformer, the transformation
// handover and tables to the loader.
//
// Every hop is retried: 3 attempts with exponential backoff, transport errors
// and 5xx only. Retrying POST /load is safe because the load is idempotent
// (duplicate batch check, upserts on natural keys, one transaction per batch).

"use strict";

const cron = require("node-cron");
const { start } = require("../shared/app");
const { withRetry } = require("../shared/retry");
const { runId } = require("../shared/ids");
const { checkExtract, checkTransform, checkLoad, outcome } = require("./pipeline");

start("scheduler", (app, ctx) => {
  const { config, log } = ctx;
  const base = (name) => `http://${config.host}:${config.services[name].port}`;

  async function post(name, route, payload) {
    return withRetry(
      async () => {
        const url = `${base(name)}${route}`;
        let response;
        try {
          response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10000),
          });
        } catch (err) {
          throw new Error(`${name}${route} unreachable: ${err.message}`); // no status -> retried
        }
        const text = await response.text();
        let data;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          const error = new Error(`${name}${route} returned malformed JSON`);
          error.noRetry = true;
          throw error;
        }
        if (!response.ok) {
          const envelope = data && data.error ? data.error.message : text;
          const error = new Error(`${name}${route} failed (${response.status}): ${envelope}`);
          error.status = response.status;
          throw error;
        }
        return data;
      },
      {
        attempts: 3,
        label: `scheduler->${name}${route}`,
        shouldRetry: (err) => !err.noRetry && (err.status === undefined || err.status >= 500),
        onRetry: (err, attempt, delayMs) =>
          log.warn("retry", { target: `${name}${route}`, attempt, delay_ms: delayMs, message: err.message }),
      }
    );
  }

  async function notify(subject, message) {
    try {
      await post("notifier", "/notify", { channel: "log", subject, body: message });
    } catch (err) {
      log.error("notify_failed", { message: err.message });
    }
  }

  async function runPipeline() {
    const startedAt = Date.now();
    const id = runId("RUN");
    try {
      const extracted = await post("extractor", "/extract", {});
      // The extractor stopped the batch and logged why: bad data (REJECTED)
      // or nothing new (DUPLICATE). Nothing goes on to the transformer, the
      // loader or the notifier, and nothing is logged here: the batch only
      // shows on the extractor.
      if (extracted && (extracted.status === "REJECTED" || extracted.status === "DUPLICATE")) return;
      checkExtract(extracted);
      const transformed = await post("transformer", "/transform", {
        transactions: extracted.transactions,
        extraction: {
          run_id: extracted.run_id,
          batch_id: extracted.batch_id,
          batch_window: extracted.batch_window,
          rows_rejected: extracted.rows_rejected,
        },
      });
      checkTransform(transformed, extracted.transactions.length);
      // A REJECTED handover is still sent: the loader's pre-load check records
      // the rejected batch (etl_batches, load_log) and writes no data.
      const loaded = await post("loader", "/load", { run_id: id, handover: transformed.handover, tables: transformed.tables });
      checkLoad(loaded);

      const result = outcome(id, extracted, transformed, loaded, Date.now() - startedAt);
      log[result.level](result.event, result.fields);
      if (result.subject) await notify(result.subject, result.body);
    } catch (err) {
      log.error("pipeline_failed", { run_id: id, message: err.message, duration_ms: Date.now() - startedAt });
      await notify("ETL run failed", `run ${id}: ${err.message}`);
    }
  }

  if (!cron.validate(config.etlCron)) {
    log.error("invalid_cron", { cron: config.etlCron });
    process.exit(1);
  }
  // At a 30-second cadence a slow run (10s timeouts x retries) can outlast the
  // interval; skip the tick instead of running two pipelines concurrently.
  let running = false;
  cron.schedule(config.etlCron, async () => {
    if (running) {
      log.warn("tick_skipped", { reason: "previous run still in progress" });
      return;
    }
    running = true;
    try {
      await runPipeline();
    } finally {
      running = false;
    }
  });
  log.info("cron_scheduled", { cron: config.etlCron });
});
