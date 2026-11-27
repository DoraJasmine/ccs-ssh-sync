"use strict";

const fs = require("fs");
const path = require("path");
const { getPaths, ensureConfigFile, loadConfig } = require("./config");
const { appendLog, runSyncPass } = require("./sync-engine");

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readPidFile(pidPath = getPaths().pidPath) {
  try {
    const raw = fs.readFileSync(pidPath, "utf8").trim();
    if (!raw) return null;
    if (raw.startsWith("{")) {
      const obj = JSON.parse(raw);
      return Number(obj.pid) || null;
    }
    return Number(raw) || null;
  } catch {
    return null;
  }
}

function getDaemonStatus(pidPath = getPaths().pidPath) {
  const pid = readPidFile(pidPath);
  if (!pid) return { running: false, pid: null };
  if (!isPidAlive(pid)) {
    try {
      fs.unlinkSync(pidPath);
    } catch {
      /* ignore stale cleanup */
    }
    return { running: false, pid: null };
  }
  return { running: true, pid };
}

function writePidFile(pidPath = getPaths().pidPath) {
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  fs.writeFileSync(
    pidPath,
    JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
    "utf8"
  );
}

function removePidFile(pidPath = getPaths().pidPath) {
  try {
    const current = readPidFile(pidPath);
    if (current === process.pid) fs.unlinkSync(pidPath);
  } catch {
    /* ignore */
  }
}

async function runDaemon({
  configPath = getPaths().configPath,
  ccSwitchDbPath = getPaths().ccSwitchDbPath,
  stateDbPath = getPaths().stateDbPath,
  pidPath = getPaths().pidPath,
  logPath = getPaths().logPath,
} = {}) {
  const status = getDaemonStatus(pidPath);
  if (status.running && status.pid !== process.pid) {
    throw new Error(`Daemon already running (PID ${status.pid})`);
  }

  ensureConfigFile(configPath);
  writePidFile(pidPath);
  appendLog(logPath, "INFO", `Daemon started (PID ${process.pid})`);

  let stopping = false;
  let timer = null;
  let inFlight = false;

  const cleanupAndExit = (signal) => {
    if (stopping) return;
    stopping = true;
    if (timer) clearTimeout(timer);
    appendLog(logPath, "INFO", `Daemon stopping on ${signal}`);
    removePidFile(pidPath);
    process.exit(0);
  };

  process.on("SIGINT", () => cleanupAndExit("SIGINT"));
  process.on("SIGTERM", () => cleanupAndExit("SIGTERM"));
  process.on("SIGHUP", () => cleanupAndExit("SIGHUP"));

  const tick = async () => {
    if (stopping) return;
    let pollMs = 30000;
    try {
      const cfg = loadConfig(configPath);
      pollMs = cfg.pollIntervalMs;
    } catch {
      /* keep fallback */
    }

    let hasDeferred = false;
    if (!inFlight) {
      inFlight = true;
      try {
        if (fs.existsSync(ccSwitchDbPath)) {
          const res = await runSyncPass({
            configPath,
            ccSwitchDbPath,
            stateDbPath,
            logPath,
          });
          hasDeferred = Boolean(res?.sources?.some((s) => s.deferred > 0));
        }
      } catch (err) {
        appendLog(
          logPath,
          "ERROR",
          `Daemon tick failed: ${err?.message || String(err)}`
        );
      } finally {
        inFlight = false;
      }
    }

    if (!stopping) {
      const nextDelay = hasDeferred ? Math.min(pollMs, 1500) : pollMs;
      timer = setTimeout(tick, nextDelay);
    }
  };

  await tick();
}

module.exports = {
  isPidAlive,
  getDaemonStatus,
  runDaemon,
};
