// Screen furniture for the TUI: header (logo, health, last batch), tab bar,
// footer (message, prompt or confirmation, key hints) and the help screen.

"use strict";

const t = require("./term");

const { c, ESC, accent } = t;

const TABS = [
  ["services", "Services"],
  ["batches", "Batches"],
  ["checks", "Checks"],
  ["sales", "Sales"],
];

function createLayout({ config, state, svc, data, reviewer: REVIEWER }) {
  function header(W, H) {
    const up = svc.SERVICES.filter((n) => state.health[n] && state.health[n].ok).length;
    const all = svc.SERVICES.length;
    const upText = (up === all ? c.green : up ? c.yellow : c.red)(`● ${up}/${all} up`);
    const last = data.snap.batches[0];
    const held = data.snap.batches.filter((b) => b.status === "HELD").length;
    const narrow = W < 80;
    const lastText = last ? `${narrow ? "" : `${c.dim("last batch")} `}${t.status(last.status)} ${c.dim(t.ago(last.updated_at))}` : c.dim("no batches yet");
    const heldText = held && !narrow ? `  ${c.yellow(`⏸ ${held} held`)}` : ""; // narrow: the tab bar shows it
    const clock = c.dim(new Date().toTimeString().slice(0, narrow ? 5 : 8));
    const info = `${upText}  ${lastText}${heldText}  ${clock}`;
    if (W >= 44 && H >= 42) return [...t.logoLines(W), t.center(`${c.dim("POS ETL control")}  ${info}`, W)];
    return [` ${t.wordmark()} ${c.dim("ETL")}  ${info}`];
  }

  function tabBar(W) {
    const held = data.snap.batches.filter((b) => b.status === "HELD").length;
    const parts = TABS.map(([key, label], i) => {
      const text = ` ${i + 1} ${label}${key === "batches" && held ? ` (${held})` : ""} `;
      return key === state.tab && !state.help ? c.bold(`${ESC}48;5;208m${ESC}38;5;16m${text}${ESC}0m`) : c.dim(text);
    });
    const helpChip = state.help ? c.bold(`${ESC}48;5;208m${ESC}38;5;16m ? Help ${ESC}0m`) : c.dim(" ? Help ");
    return [t.fit(` ${parts.join(" ")} ${helpChip}`, W)];
  }

  const KEYS = {
    services: [["↑↓", "select"], ["s", "start"], ["x", "stop"], ["r", "restart"], ["a", "all on"], ["z", "all off"], ["l", "log/output"], ["L", "clear logs"], ["j/k", "scroll"], ["h", "health"], ["t", "tests"], ["i", "db init"], ["e", "db seed"], ["d", "db clear"], ["b", "bad data"], ["v", "source"]],
    batches: [["↑↓", "select"], ["⏎", "checks"], ["A", "approve"], ["R", "reject"]],
    checks: [["↑↓", "batch"], ["j/k", "scroll"]],
    sales: [["←→", "range"], ["j/k", "scroll"]],
  };
  const GLOBAL_KEYS = [["Tab/1-4", "view"], ["p", "pipeline"], ["f", "force"], ["o", "dashboard"], ["c", "cancel"], ["?", "help"], ["q", "quit"], ["Q", "stop+quit"]];

  // Help groups: [key, what it does] pairs, wrapped as whole chips so a
  // narrow terminal never splits a key from its label.
  const HELP = [
    ["Anywhere", [["1-4/Tab", "switch view"], ["p", "run the pipeline"], ["f", "force reload (same batch again: reruns change nothing)"], ["o", "open the web dashboard"], ["c", "cancel the running job"], ["?/Esc", "close help"], ["q", "quit (services keep running)"], ["Q", "stop services and quit"]]],
    ["1 Services", [["↑↓", "select"], ["s", "start"], ["x", "stop"], ["r", "restart"], ["a", "start all"], ["z", "stop all"], ["l", "service log / job output"], ["L", "clear the service logs (asks first)"], ["j/k", "scroll"], ["h", "health check"], ["t", "tests"], ["i", "create database"], ["e", "seed database"], ["d", "clear database (asks first)"], ["b", "run bad data"], ["v", "choose the file to extract from (data/)"]]],
    ["2 Batches", [["↑↓", "select"], ["Enter", "see its checks"], ["A", "approve a HELD batch (loads it now, warnings accepted)"], ["R", "reject a HELD or FAILED batch"]]],
    ["3 Checks", [["↑↓", "previous / next batch"], ["j/k", "scroll"]]],
    ["4 Sales", [["←→", "last 7 / 30 / 90 days / all data"], ["j/k", "scroll"]]],
  ];

  function chipLines(pairs, W) {
    const lines = [];
    let cur = "";
    for (const [key, label] of pairs) {
      const chip = `${c.bold(accent(key))} ${label}`;
      if (t.visible(chip) + 2 > W) {
        // Wider than the screen on its own: give it its own wrapped lines.
        if (cur) lines.push(cur);
        lines.push(...t.words(`  ${chip}`, W, "    "));
        cur = "";
        continue;
      }
      if (cur && t.visible(cur) + 3 + t.visible(chip) > W) (lines.push(cur), (cur = ""));
      cur = cur ? `${cur}   ${chip}` : `  ${chip}`;
    }
    if (cur) lines.push(cur);
    return lines;
  }

  function helpView(W, height) {
    const inner = W - 4;
    const body = [];
    for (const [title, pairs] of HELP) body.push(c.bold(title), ...chipLines(pairs, inner), "");
    body.push(...t.words(`  Reviews are recorded as ${c.bold(REVIEWER)} (set ETL_REVIEWER to change).`, inner, "  "), "");
    body.push(c.bold("Batch status"));
    const meaning = [
      ["SUCCESS", "loaded and published; reruns of it are skipped"],
      ["HELD", "waiting for a reviewer; nothing published yet (staged rows are kept)"],
      ["FAILED", `rolled back; retried on the next run, up to ${config.loadMaxAttempts} attempts`],
      ["REJECTED", "nothing loaded: too many bad rows, failed checks, or a reviewer said no"],
    ];
    for (const [word, text] of meaning) body.push(...t.words(`  ${t.status(word, 12)}${text}`, inner, " ".repeat(14)));
    while (body.length < height - 2) body.push("");
    return t.box("Help", c.dim("? or Esc closes"), body.slice(0, height - 2), W);
  }

  function footer(W) {
    let line;
    if (state.prompt) line = ` ${accent("›")} ${c.bold(state.prompt.label)} ${state.prompt.value}${c.inv(" ")}  ${c.dim("Enter sends · Esc cancels")}`;
    else if (state.confirm) line = ` ${c.yellow("?")} ${c.bold(state.confirm.text)}`;
    else line = ` ${accent("›")} ${state.msg || c.dim("ready")}`;
    const keys = state.help ? [] : [...(KEYS[state.tab] || []), ...GLOBAL_KEYS];
    return [line, ...t.keyChips(keys, W)];
  }

  return { header, tabBar, footer, helpView };
}

module.exports = { createLayout, TABS };
