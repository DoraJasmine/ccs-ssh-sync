"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const PLUGIN_ROOT = path.resolve(__dirname, "..");
const DEFAULT_POLL_INTERVAL_MS = 30000;
const MIN_POLL_INTERVAL_MS = 5000;
const DEFAULT_SSH_TIMEOUT_MS = 45000;
const DATA_SOURCE_REMOTE = "remote_sync";

/** Resolve the CC Switch data directory (`~/.cc-switch` or override). */
function getCcSwitchDir() {
  if (process.env.CC_SWITCH_CONFIG_DIR && process.env.CC_SWITCH_CONFIG_DIR.trim()) {
    return path.resolve(process.env.CC_SWITCH_CONFIG_DIR.trim());
  }
  return path.join(os.homedir(), ".cc-switch");
}

function getPaths() {
  const ccSwitchDir = getCcSwitchDir();
  const logsDir = path.join(ccSwitchDir, "logs");
  return {
    pluginRoot: PLUGIN_ROOT,
    ccSwitchDir,
    ccSwitchDbPath: process.env.CC_SWITCH_DB_PATH
      ? path.resolve(process.env.CC_SWITCH_DB_PATH)
      : path.join(ccSwitchDir, "cc-switch.db"),
    stateDbPath: process.env.CC_SWITCH_SYNC_STATE_DB
      ? path.resolve(process.env.CC_SWITCH_SYNC_STATE_DB)
      : path.join(ccSwitchDir, "remote-sync-state.db"),
    configPath: process.env.CC_SWITCH_SYNC_CONFIG
      ? path.resolve(process.env.CC_SWITCH_SYNC_CONFIG)
      : path.join(ccSwitchDir, "remote-sync.json"),
    pidPath: path.join(ccSwitchDir, "remote-sync.pid"),
    logsDir,
    logPath: path.join(logsDir, "remote-sync.log"),
    backupsDir: path.join(ccSwitchDir, "backups"),
  };
}

/** Build the default built-in WSL auto-discovery source. */
function defaultWslSource() {
  return {
    id: "wsl",
    type: "wsl",
    label: "WSL",
    enabled: true,
    distro: null,
    onlyRunning: true,
  };
}

function defaultConfig() {
  return {
    version: 1,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    providerLabelFormat: "{source} · {provider}",
    sources: [defaultWslSource()],
  };
}

/** Normalize a single sync source config entry. */
function sanitizeSource(raw) {
  if (!raw || typeof raw !== "object") return null;
  const type = String(raw.type || "").trim().toLowerCase();
  if (!["wsl", "ssh", "dir"].includes(type)) return null;

  const rawId = String(raw.id || raw.host || raw.distro || raw.path || type)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const id = rawId || type;
  const label =
    String(raw.label || (type === "wsl" ? "WSL" : raw.host || id)).trim().slice(0, 48) || id;

  const out = {
    id,
    type,
    label,
    enabled: raw.enabled !== false,
  };

  if (raw.tools && Array.isArray(raw.tools)) {
    out.tools = raw.tools.map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  }
  if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
    const cleanEnv = {};
    for (const [k, v] of Object.entries(raw.env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string" && v.trim()) {
        cleanEnv[k] = v.trim();
      }
    }
    if (Object.keys(cleanEnv).length > 0) out.env = cleanEnv;
  }

  if (type === "wsl") {
    out.distro = raw.distro ? String(raw.distro).trim() : null;
    out.onlyRunning = raw.onlyRunning !== false;
    if (raw.user) out.user = String(raw.user).trim();
  } else if (type === "ssh") {
    const host = String(raw.host || "").trim();
    if (!host) return null;
    out.host = host;
    if (raw.user) out.user = String(raw.user).trim();
    if (raw.port != null) {
      const port = Number(raw.port);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) out.port = port;
    }
    if (raw.identityFile) out.identityFile = String(raw.identityFile).trim();
    if (raw.sshOptions && Array.isArray(raw.sshOptions)) {
      out.sshOptions = raw.sshOptions.map((s) => String(s)).filter(Boolean);
    }
    if (raw.timeoutMs != null) {
      const t = Number(raw.timeoutMs);
      if (Number.isFinite(t) && t >= 3000) out.timeoutMs = Math.round(t);
    }
    if (raw.maxBytesPerTick != null) {
      const mb = Number(raw.maxBytesPerTick);
      if (Number.isFinite(mb) && mb >= 65536) out.maxBytesPerTick = Math.round(mb);
    }
  } else if (type === "dir") {
    const dirPath = String(raw.path || "").trim();
    if (!dirPath) return null;
    out.path = dirPath;
  }

  return out;
}

function sanitizeConfig(raw) {
  const base = defaultConfig();
  if (!raw || typeof raw !== "object") return base;

  const pollRaw = Number(raw.pollIntervalMs);
  const pollIntervalMs = Number.isFinite(pollRaw)
    ? Math.max(MIN_POLL_INTERVAL_MS, Math.round(pollRaw))
    : base.pollIntervalMs;

  const providerLabelFormat =
    typeof raw.providerLabelFormat === "string" && raw.providerLabelFormat.trim()
      ? raw.providerLabelFormat.trim().slice(0, 64)
      : base.providerLabelFormat;

  let sources = [];
  if (Array.isArray(raw.sources)) {
    const seenIds = new Set();
    for (const item of raw.sources) {
      const clean = sanitizeSource(item);
      if (!clean || seenIds.has(clean.id)) continue;
      seenIds.add(clean.id);
      sources.push(clean);
    }
  } else {
    sources = base.sources;
  }

  return {
    version: 1,
    pollIntervalMs,
    providerLabelFormat,
    sources,
  };
}

/** Load `~/.cc-switch/remote-sync.json`, falling back cleanly if missing. */
function loadConfig(configPath = getPaths().configPath) {
  try {
    const text = fs.readFileSync(configPath, "utf8");
    return sanitizeConfig(JSON.parse(text));
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return defaultConfig();
    }
    throw err;
  }
}

/** Write config atomically with temp file + rename. */
function saveConfig(config, configPath = getPaths().configPath) {
  const normalized = sanitizeConfig(config);
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, configPath);
  return normalized;
}

/** Ensure default config exists on disk without clobbering user edits. */
function ensureConfigFile(configPath = getPaths().configPath) {
  if (fs.existsSync(configPath)) return loadConfig(configPath);
  return saveConfig(defaultConfig(), configPath);
}

/** Format the UI-visible `provider_id` so local & remote sources stay distinct. */
function formatRemoteProviderId(sourceLabel, toolProvider, format = "{source} · {provider}") {
  const src = String(sourceLabel || "Remote").trim() || "Remote";
  const prov = String(toolProvider || "").trim();
  if (!prov) return src;
  return format.replace("{source}", src).replace("{provider}", prov);
}

module.exports = {
  PLUGIN_ROOT,
  DEFAULT_POLL_INTERVAL_MS,
  MIN_POLL_INTERVAL_MS,
  DEFAULT_SSH_TIMEOUT_MS,
  DATA_SOURCE_REMOTE,
  getCcSwitchDir,
  getPaths,
  defaultWslSource,
  defaultConfig,
  sanitizeSource,
  sanitizeConfig,
  loadConfig,
  saveConfig,
  ensureConfigFile,
  formatRemoteProviderId,
};
