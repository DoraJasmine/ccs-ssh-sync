"use strict";

const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { getPaths, ensureConfigFile } = require("./config");
const { getDaemonStatus } = require("./daemon");

const REG_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const REG_VALUE_NAME = "CCSwitchRemoteSync";

function getScriptsDir() {
  return path.join(getPaths().pluginRoot, "scripts");
}

function getHiddenLauncherPath() {
  return path.join(getScriptsDir(), "launch-hidden.vbs");
}

/**
 * Create a tiny VBScript wrapper that launches Node silently without any
 * flashing console window (same pattern used by DoraMonitor on Windows).
 */
function writeHiddenLauncher() {
  const scriptsDir = getScriptsDir();
  fs.mkdirSync(scriptsDir, { recursive: true });
  const cliPath = path.join(getPaths().pluginRoot, "src", "cli.js");
  const nodeExe = process.execPath;

  const vbs = [
    "' Silent launcher for CC Switch Remote Usage Sync daemon",
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Run """${nodeExe}"" ""${cliPath}"" daemon", 0, False`,
    "",
  ].join("\r\n");

  const vbsPath = getHiddenLauncherPath();
  fs.writeFileSync(vbsPath, vbs, "utf8");
  return vbsPath;
}

function isAutoStartInstalled() {
  if (process.platform !== "win32") return false;
  try {
    const out = execFileSync(
      "reg.exe",
      ["query", REG_RUN_KEY, "/v", REG_VALUE_NAME],
      { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    return out.includes(REG_VALUE_NAME);
  } catch {
    return false;
  }
}

function startDaemonDetached() {
  const current = getDaemonStatus();
  if (current.running) {
    return { alreadyRunning: true, pid: current.pid };
  }

  ensureConfigFile();
  const cliPath = path.join(getPaths().pluginRoot, "src", "cli.js");

  if (process.platform === "win32") {
    const vbsPath = writeHiddenLauncher();
    const child = spawn("wscript.exe", ["//B", "//NoLogo", vbsPath], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child.unref();
  } else {
    const child = spawn(process.execPath, [cliPath, "daemon"], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }

  // Wait briefly for PID file to appear
  const buf = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 20; i++) {
    Atomics.wait(buf, 0, 0, 100);
    const st = getDaemonStatus();
    if (st.running) return { alreadyRunning: false, pid: st.pid };
  }
  return { alreadyRunning: false, pid: null };
}

function stopDaemon() {
  const current = getDaemonStatus();
  if (!current.running) return { stopped: false, pid: null };
  try {
    process.kill(current.pid, "SIGTERM");
  } catch {
    if (process.platform === "win32") {
      try {
        execFileSync("taskkill.exe", ["/PID", String(current.pid), "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      } catch {
        /* ignore */
      }
    }
  }
  const buf = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 15; i++) {
    Atomics.wait(buf, 0, 0, 100);
    if (!getDaemonStatus().running) return { stopped: true, pid: current.pid };
  }
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill.exe", ["/PID", String(current.pid), "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      /* ignore */
    }
  }
  return { stopped: true, pid: current.pid };
}

function installAutoStart() {
  ensureConfigFile();
  const vbsPath = writeHiddenLauncher();

  if (process.platform === "win32") {
    const runValue = `wscript.exe //B //NoLogo "${vbsPath}"`;
    execFileSync(
      "reg.exe",
      ["add", REG_RUN_KEY, "/v", REG_VALUE_NAME, "/t", "REG_SZ", "/d", runValue, "/f"],
      { windowsHide: true, stdio: "ignore" }
    );
  }

  const started = startDaemonDetached();
  return {
    installed: process.platform === "win32" ? isAutoStartInstalled() : false,
    launcher: vbsPath,
    daemon: started,
  };
}

function uninstallAutoStart() {
  const stopped = stopDaemon();
  if (process.platform === "win32") {
    try {
      execFileSync(
        "reg.exe",
        ["delete", REG_RUN_KEY, "/v", REG_VALUE_NAME, "/f"],
        { windowsHide: true, stdio: "ignore" }
      );
    } catch {
      /* key not present */
    }
  }
  return {
    removedAutoStart: !isAutoStartInstalled(),
    daemonStopped: stopped,
  };
}

module.exports = {
  REG_RUN_KEY,
  REG_VALUE_NAME,
  writeHiddenLauncher,
  isAutoStartInstalled,
  startDaemonDetached,
  stopDaemon,
  installAutoStart,
  uninstallAutoStart,
};
