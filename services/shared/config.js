// Single source of configuration for all six services (Issue 2, Day 2).
//
// - Loads .env from the project root (dotenv), applying the defaults below.
// - Fails fast with ONE readable error when a required value is missing or a
//   port is malformed, so services never start half-configured.
// - Never logs or exposes secrets beyond what is exported here.
//
// Usage in a service entry point:
//   const config = require("../shared/config");
//   app.listen(config.services.extractor.port, config.host);

"use strict";

const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");

const projectRoot = path.resolve(__dirname, "..", "..");
const envFile = process.env.ETL_ENV_FILE || path.join(projectRoot, ".env");

if (fs.existsSync(envFile)) {
  // quiet: true keeps dotenv's banner out of the per-service stdout logs.
  dotenv.config({ path: envFile, quiet: true });
}

const problems = [];

// Integer port between 1024 and 65535, or the fallback.
function port(name, fallback) {
  const raw = (process.env[name] || "").trim();
  if (raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1024 || value > 65535) {
    problems.push(`${name} must be an integer between 1024 and 65535 (got "${raw}").`);
    return fallback;
  }
  return value;
}

// Number in (0, 1], or the fallback.
function ratio(name, fallback) {
  const raw = (process.env[name] || "").trim();
  if (raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > 1) {
    problems.push(`${name} must be a number greater than 0 and at most 1 (got "${raw}").`);
    return fallback;
  }
  return value;
}

// Number in [min, max] (an integer when integer is true), or the fallback.
function number(name, fallback, min, max, integer = false) {
  const raw = (process.env[name] || "").trim();
  if (raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    problems.push(`${name} must be ${integer ? "an integer" : "a number"} from ${min} to ${max} (got "${raw}").`);
    return fallback;
  }
  return value;
}

// UTC offset such as "+08:00" or "Z", or the fallback.
function offset(name, fallback) {
  const raw = (process.env[name] || "").trim();
  if (raw === "") return fallback;
  if (raw !== "Z" && !/^[+-](0\d|1[0-4]):[0-5]\d$/.test(raw)) {
    problems.push(`${name} must be a UTC offset such as "+08:00" or "Z" (got "${raw}").`);
    return fallback;
  }
  return raw;
}

// Present value or fallback.
function optional(name, fallback) {
  const raw = (process.env[name] || "").trim();
  return raw === "" ? fallback : raw;
}

// Paths are resolved against the project root so services can be started
// from any working directory.
function fromRoot(p) {
  return path.resolve(projectRoot, p);
}

const config = {
  projectRoot,
  envFile,
  envLoaded: fs.existsSync(envFile),
  host: "127.0.0.1",
  services: {
    extractor: { name: "extractor", port: port("PORT_EXTRACTOR", 3001) },
    transformer: { name: "transformer", port: port("PORT_TRANSFORMER", 3002) },
    loader: { name: "loader", port: port("PORT_LOADER", 3003) },
    reporter: { name: "reporter", port: port("PORT_REPORTER", 3004) },
    notifier: { name: "notifier", port: port("PORT_NOTIFIER", 3005) },
    scheduler: { name: "scheduler", port: port("SCHEDULER_PORT", 3006) },
  },
  dbPath: fromRoot(optional("DB_PATH", "./data/pos.db")),
  logDir: fromRoot(optional("LOG_DIR", "./logs")),
  etlCron: optional("ETL_CRON", "*/30 * * * * *"), // every 30 seconds (6-field, seconds first)
  // Stage 2 acceptance (docs/transformer.md section 10): below
  // reviewRejectRatio bad rows the batch is APPROVED, from it up to
  // maxRejectRatio it is held for MANUAL REVIEW, at maxRejectRatio or more it
  // is REJECTED and nothing is loaded.
  reviewRejectRatio: ratio("REVIEW_REJECT_RATIO", 0.05),
  maxRejectRatio: ratio("MAX_REJECT_RATIO", 0.6),
  // Stage 3 acceptance: share of received rows the
  // load may reject (constraint violations) before the batch is rolled back.
  loadRejectTolerance: number("LOAD_REJECT_TOLERANCE", 0.01, 0, 0.5),
  // A batch that failed and was rolled back is retried on the next scheduler
  // tick until it has been attempted this many times.
  loadMaxAttempts: number("LOAD_MAX_ATTEMPTS", 3, 1, 10, true),
  // Pre-load storage check: free space needed on the database's disk.
  minFreeDiskMb: number("MIN_FREE_DISK_MB", 50, 0, 1_000_000),
  // Business time zone: sale dates, dim_date and dashboard days use it.
  businessTz: offset("BUSINESS_TZ", "+08:00"),
  csvPath: fromRoot(optional("CSV_PATH", "./data/transactions.csv")), // extractor source file
};

if (config.reviewRejectRatio >= config.maxRejectRatio) {
  problems.push(
    `REVIEW_REJECT_RATIO (${config.reviewRejectRatio}) must be lower than MAX_REJECT_RATIO (${config.maxRejectRatio}).`
  );
}

if (problems.length > 0) {
  const where = fs.existsSync(envFile) ? envFile : `${envFile} (missing)`;
  throw new Error(
    `Invalid ETL configuration, ${problems.length} problem(s) found:\n` +
      problems.map((p) => `  - ${p}`).join("\n") +
      `\nFix ${where}. Copy .env.example to .env in the project root to start.`
  );
}

module.exports = Object.freeze(config);
