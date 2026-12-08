// Terminal drawing helpers for the TUI: colours, width-safe fitting, boxes,
// side-by-side panels, sparklines and bars. No dependencies.

"use strict";

const fs = require("fs");

const ESC = "\x1b[";
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const paint = (code) => (s) => `${ESC}${code}m${s}${ESC}0m`;
const c = {
  dim: paint(2),
  bold: paint(1),
  inv: paint(7),
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  cyan: paint(36),
};
const fg = (n) => paint(`38;5;${n}`);
const accent = fg(208); // salsa orange
const RAMP = [196, 202, 208, 214, 220]; // red -> orange -> yellow, like salsa

const visible = (s) => s.replace(ANSI, "").length;
const center = (s, W) => " ".repeat(Math.max(0, Math.floor((W - visible(s)) / 2))) + s;
const short = (s, n = 24) => (String(s).length > n ? String(s).slice(0, n - 1) + "…" : String(s));
const pad = (s, w) => s + " ".repeat(Math.max(0, w - visible(s)));
const padStart = (s, w) => " ".repeat(Math.max(0, w - visible(s))) + s;

// Cuts s to w visible columns, keeping colour codes intact.
function fit(s, w) {
  let out = "";
  let n = 0;
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\x1b") {
      const m = /^\x1b\[[0-9;]*[A-Za-z]/.exec(s.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (n >= w) break;
    out += s[i++];
    n++;
  }
  return out + `${ESC}0m` + " ".repeat(Math.max(0, w - n));
}

// Last `max` lines of a text file (reads at most the last 64 KB).
function tail(file, max) {
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, 64 * 1024);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, "r");
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    // NUL padding comes from a log cleared under a running service (lib/logs.js).
    return buf.toString("utf8").replace(/\0+/g, "").split(/\r?\n/).filter(Boolean).slice(-max);
  } catch {
    return [];
  }
}

// Splits long plain lines so nothing is cut off on narrow (phone) screens.
function wrap(lines, w) {
  const out = [];
  for (const l of lines) {
    if (/^=+$/.test(l)) {
      out.push("─".repeat(w)); // the pipeline's ===== rules, sized to the pane
      continue;
    }
    if (visible(l) <= w) {
      out.push(l);
      continue;
    }
    const plain = l.replace(ANSI, "");
    out.push(plain.slice(0, w));
    for (let i = w; i < plain.length; i += w - 1) out.push(" " + plain.slice(i, i + w - 1));
  }
  return out;
}

// Word wrap for prose (insights, reasons), with an indent for follow-on lines.
function words(text, w, indent = "") {
  const out = [];
  const lead = /^\s*/.exec(String(text))[0];
  let line = lead;
  for (const word of String(text).slice(lead.length).split(/\s+/)) {
    if (!word) continue;
    const started = line.trim() !== "";
    if (started && visible(line) + 1 + visible(word) > w) {
      out.push(line);
      line = indent + word;
    } else line = started ? `${line} ${word}` : line + word;
  }
  if (line.trim()) out.push(line);
  return out;
}

// Rounded panel with a title on the left and an optional note on the right.
function box(title, note, body, W) {
  const inner = W - 4;
  const left = `╭─ ${title} `;
  const right = note ? ` ${note} ─╮` : "─╮";
  const fill = Math.max(0, W - visible(left) - visible(right));
  const top = c.dim("╭─ ") + c.bold(accent(title)) + c.dim(" " + "─".repeat(fill)) + (note ? ` ${note} ` + c.dim("─╮") : c.dim("─╮"));
  return [top, ...body.map((l) => c.dim("│ ") + fit(l, inner) + c.dim(" │")), c.dim("╰" + "─".repeat(W - 2) + "╯")];
}

// Two blocks of lines next to each other (each already W-wide boxes).
function sideBySide(a, b, wa, gap = 1) {
  const n = Math.max(a.length, b.length);
  const out = [];
  for (let i = 0; i < n; i++) out.push(fit(a[i] || "", wa) + " ".repeat(gap) + (b[i] || ""));
  return out;
}

// Unicode sparkline of the values, resampled to at most `width` cells.
const SPARK = "▁▂▃▄▅▆▇█";
function sparkline(values, width) {
  if (!values.length) return "";
  let vals = values;
  if (values.length > width) {
    const per = values.length / width;
    vals = Array.from({ length: width }, (_, i) => {
      const part = values.slice(Math.floor(i * per), Math.floor((i + 1) * per));
      return part.reduce((s, v) => s + v, 0) / part.length;
    });
  }
  const max = Math.max(...vals);
  const min = Math.min(...vals);
  return vals.map((v) => SPARK[max === min ? 3 : Math.round(((v - min) / (max - min)) * (SPARK.length - 1))]).join("");
}

// Horizontal bar of `value / max` in `width` cells with eighth-block ends.
const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
function bar(value, max, width) {
  const cells = max > 0 ? (value / max) * width : 0;
  const full = Math.floor(cells);
  const rest = EIGHTHS[Math.round((cells - full) * 8)] || "";
  return accent("█".repeat(full) + rest) + " ".repeat(Math.max(0, width - full - (rest ? 1 : 0)));
}

const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const spin = () => SPIN[Math.floor(Date.now() / 100) % SPIN.length];

// "SALSA" in ANSI Shadow block letters, 40 columns wide.
const LOGO = [
  "███████╗ █████╗ ██╗     ███████╗ █████╗ ",
  "██╔════╝██╔══██╗██║     ██╔════╝██╔══██╗",
  "███████╗███████║██║     ███████╗███████║",
  "╚════██║██╔══██║██║     ╚════██║██╔══██║",
  "███████║██║  ██║███████╗███████║██║  ██║",
  "╚══════╝╚═╝  ╚═╝╚══════╝╚══════╝╚═╝  ╚═╝",
];

// Colours the logo with a left-to-right ramp; the shadow strokes stay dark red.
function logoLines(W) {
  const left = " ".repeat(Math.max(0, Math.floor((W - LOGO[0].length) / 2)));
  return LOGO.map((row) => {
    let out = "";
    [...row].forEach((ch, x) => {
      if (ch === " ") out += " ";
      else if (ch === "█") out += `${ESC}38;5;${RAMP[Math.floor((x / row.length) * RAMP.length)]}m${ch}`;
      else out += `${ESC}38;5;88m${ch}`;
    });
    return left + out + `${ESC}0m`;
  });
}

const wordmark = () => [..."SALSA"].map((ch, i) => `${ESC}1;38;5;${RAMP[i]}m${ch}`).join("") + `${ESC}0m`;

// Key hints as "key label" chips, wrapped to the screen width.
function keyChips(keys, W) {
  const lines = [];
  let cur = "";
  for (const [k, label] of keys) {
    const chip = `${c.bold(accent(k))} ${c.dim(label)}`;
    if (cur && visible(cur) + 2 + visible(chip) > W - 1) {
      lines.push(cur);
      cur = "";
    }
    cur += (cur ? "  " : " ") + chip;
  }
  if (cur) lines.push(cur);
  return lines;
}

// Status words in a consistent colour with an icon, never colour alone.
const STATUS = {
  PASS: ["✓", c.green],
  SUCCESS: ["✓", c.green],
  APPROVED: ["✓", c.green],
  WARNING: ["!", c.yellow],
  HOLD: ["⏸", c.yellow],
  HELD: ["⏸", c.yellow],
  MANUAL_REVIEW: ["⏸", c.yellow],
  SKIP: ["=", c.dim],
  SKIPPED: ["=", c.dim],
  FAIL: ["✗", c.red],
  FAILED: ["✗", c.red],
  REJECTED: ["✗", c.red],
  ROLLED_BACK: ["↺", c.red],
};
function status(word, width = 0) {
  if (!word) return pad(c.dim("–"), width);
  const [icon, tint] = STATUS[word] || ["·", (s) => s];
  return pad(tint(`${icon} ${word}`), width);
}

function fmtUptime(s) {
  if (s === undefined) return "";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
}

function ago(ts) {
  if (!ts) return "–";
  const s = Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const peso = (minor) => `₱${Math.round(minor / 100).toLocaleString("en-US")}`;
const int = (n) => Math.round(n).toLocaleString("en-US");

module.exports = {
  ESC, ANSI, c, fg, accent, visible, center, short, pad, padStart, fit, tail, wrap, words, box, sideBySide,
  sparkline, bar, spin, logoLines, wordmark, keyChips, status, fmtUptime, ago, peso, int,
};
