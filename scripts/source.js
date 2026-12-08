// Chooses the file the extractor reads (services/extractor/source.js). The
// TUI does the same with key v.
//
//   npm run source                                   list data/ and show the current source
//   npm run source -- data/samples/csv/clean.csv     extract from that file from now on
//   npm run source -- --default                      back to CSV_PATH
//
// The scheduler's next tick, npm run pipeline and npm run db:seed use it; no
// restart needed.

"use strict";

const config = require("../services/shared/config");
const { listSources, currentSource, setSource } = require("../services/extractor/source");

function show() {
  const now = currentSource(config);
  console.log(`Extracting from ${now.rel}${now.chosen ? "" : " (CSV_PATH default)"}\n`);
  for (const s of listSources(config)) {
    const mark = s.file === now.file ? "●" : " ";
    const rows = s.rows === null ? "   ? rows" : `${String(s.rows).padStart(4)} rows`;
    console.log(`  ${mark} ${s.rel.padEnd(48)} ${rows}  ${String(Math.ceil(s.size / 1024)).padStart(4)} KB`);
  }
  console.log("\nChange it: npm run source -- <file>   (or --default)");
}

try {
  const [arg, ...rest] = process.argv.slice(2);
  if (rest.length) throw new Error("give one file, or --default");
  if (arg === undefined) show();
  else {
    const now = setSource(config, arg === "--default" ? null : arg);
    console.log(`Extracting from ${now.rel}${now.chosen ? "" : " (CSV_PATH default)"} from the next run on.`);
  }
} catch (err) {
  console.error(`Source not changed: ${err.message}`);
  process.exit(1);
}
