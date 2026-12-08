// Service process control for the TUI.
//
// Services are started the same way as start-etl.ps1 (detached node process
// per service, stdout/stderr in logs/<service>.out.log / .err.log, PIDs in
// logs/service-pids.json), so stop-etl.ps1 and the TUI can stop each other's
// services. Stopping writes logs/<service>.stop (the graceful channel in
// services/shared/app.js) and sends SIGTERM where signals exist; anything
// still alive after 4s is killed.

"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { c } = require("./term");

const NODE = process.execPath;
const WIN = process.platform === "win32";

function createServices(config, state, render) {
  const ROOT = config.projectRoot;
  const LOG_DIR = config.logDir;
  const PID_FILE = path.join(LOG_DIR, "service-pids.json");
  const SERVICES = Object.values(config.services).map((s) => s.name);

  // ---------- PID bookkeeping (same format as start-etl.ps1) ----------
  function readPids() {
    try {
      const data = JSON.parse(fs.readFileSync(PID_FILE, "utf8").replace(/^﻿/, ""));
      const list = Array.isArray(data) ? data : [data];
      return Object.fromEntries(list.map((e) => [e.Service, e.ProcessId]));
    } catch {
      return {};
    }
  }

  function writePids(pids) {
    const list = Object.entries(pids).map(([Service, ProcessId]) => ({ Service, ProcessId }));
    if (list.length) fs.writeFileSync(PID_FILE, JSON.stringify(list, null, 2));
    else fs.rmSync(PID_FILE, { force: true });
  }

  function alive(pid) {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code === "EPERM";
    }
  }

  // ---------- health ----------
  function probe(name) {
    return new Promise((resolve) => {
      const req = http.get({ host: config.host, port: config.services[name].port, path: "/health", agent: false, timeout: 1500 }, (res) => {
        let raw = "";
        res.on("data", (d) => (raw += d));
        res.on("end", () => {
          let body = {};
          try {
            body = JSON.parse(raw);
          } catch {}
          resolve({ ok: res.statusCode === 200, uptime: body.uptime_s, version: body.version });
        });
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve({ ok: false }));
    });
  }

  async function pollHealth() {
    const results = await Promise.all(SERVICES.map(probe));
    SERVICES.forEach((n, i) => (state.health[n] = results[i]));
  }

  // ---------- start ----------
  function initDb() {
    if (state.dbReady) return true;
    const r = spawnSync(NODE, [path.join(ROOT, "scripts", "init-db.js")], { cwd: ROOT, encoding: "utf8" });
    if (r.status !== 0) {
      state.msg = c.red(`init-db failed: ${(r.stderr || r.stdout || "").trim().split("\n").pop()}`);
      return false;
    }
    state.dbReady = true;
    return true;
  }

  function spawnDetached(dir, outFile, errFile) {
    // A fresh log per start, written in append mode so clearing the logs
    // under a running service (key L) leaves no NUL-padded gap.
    fs.writeFileSync(outFile, "");
    fs.writeFileSync(errFile, "");
    const out = fs.openSync(outFile, "a");
    const err = fs.openSync(errFile, "a");
    const child = spawn(NODE, ["index.js"], { cwd: dir, detached: true, stdio: ["ignore", out, err] });
    fs.closeSync(out);
    fs.closeSync(err);
    child.unref();
    return child.pid;
  }

  // On Windows a detached child gets its own console window, and Node's
  // windowsHide does not hide it (nodejs/node#21825). Start-Process with
  // -WindowStyle Hidden runs the service with no window and fully detached,
  // so it keeps running after the TUI exits.
  function spawnHiddenWindows(dir, outFile, errFile) {
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const cmd =
      `$p = Start-Process -FilePath ${q(NODE)} -ArgumentList 'index.js' -WorkingDirectory ${q(dir)} ` +
      `-RedirectStandardOutput ${q(outFile)} -RedirectStandardError ${q(errFile)} -WindowStyle Hidden -PassThru; $p.Id`;
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", cmd], {
      encoding: "utf8",
      windowsHide: true,
    });
    const pid = Number((r.stdout || "").trim().split(/\r?\n/).pop());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }

  function startService(name) {
    const pids = readPids();
    if (alive(pids[name]) || (state.health[name] && state.health[name].ok)) {
      state.msg = `${name} is already running`;
      return;
    }
    if (!initDb()) return;
    const dir = path.join(ROOT, "services", name);
    fs.rmSync(path.join(LOG_DIR, `${name}.stop`), { force: true });
    const outFile = path.join(LOG_DIR, `${name}.out.log`);
    const errFile = path.join(LOG_DIR, `${name}.err.log`);
    const pid = WIN ? spawnHiddenWindows(dir, outFile, errFile) : spawnDetached(dir, outFile, errFile);
    if (!pid) {
      state.msg = c.red(`could not start ${name}`);
      return;
    }
    pids[name] = pid;
    writePids(pids);
    state.msg = `started ${name} (pid ${pid})`;
  }

  function startAll() {
    // Same order as start-etl.ps1: scheduler last, after its targets.
    for (const n of SERVICES) startService(n);
    state.msg = "started all services";
  }

  // ---------- stop ----------
  function stopService(name) {
    return new Promise((resolve) => {
      const pids = readPids();
      const pid = pids[name];
      if (!alive(pid) && !(state.health[name] && state.health[name].ok)) {
        delete pids[name];
        writePids(pids);
        return resolve();
      }
      state.busy.add(name);
      // Graceful channel watched by every service (also reaches services
      // started outside the TUI), plus SIGTERM where the OS supports it.
      fs.writeFileSync(path.join(LOG_DIR, `${name}.stop`), "");
      if (!WIN && alive(pid)) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
      const deadline = Date.now() + 4000;
      const timer = setInterval(async () => {
        const up = alive(pid) || (await probe(name)).ok;
        if (up && Date.now() < deadline) return;
        clearInterval(timer);
        if (up && alive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        fs.rmSync(path.join(LOG_DIR, `${name}.stop`), { force: true });
        const now = readPids();
        delete now[name];
        writePids(now);
        state.busy.delete(name);
        state.health[name] = { ok: false };
        resolve();
      }, 300);
    });
  }

  async function stopAll() {
    state.msg = "stopping all services...";
    render();
    await Promise.all(SERVICES.map(stopService));
    state.msg = "all services stopped";
  }

  async function restart(name) {
    state.msg = `restarting ${name}...`;
    render();
    await stopService(name);
    startService(name);
  }

  return { SERVICES, readPids, alive, probe, pollHealth, startService, startAll, stopService, stopAll, restart };
}

// Opens a URL in the default browser; resolves false when no opener exists.
function openUrl(url) {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", '""', url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
      child.on("error", () => resolve(false));
      child.on("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

module.exports = { createServices, openUrl, NODE };
