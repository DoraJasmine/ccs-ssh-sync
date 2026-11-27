"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  defaultWslSource,
  ensureConfigFile,
  getPaths,
  loadConfig,
  sanitizeSource,
  saveConfig,
} = require("./config");
const {
  discoverToolFilesForHome,
  discoverWslHomes,
  listInstalledWslDistros,
  listRunningWslDistros,
} = require("./sources/local-wsl");
const { resolveSshExecutable } = require("./sources/ssh");
const { runSyncPass } = require("./sync-engine");
const { installAutoStart } = require("./windows-install");

const GIT_FORGE_HOSTS = new Set([
  "github.com",
  "ssh.github.com",
  "gist.github.com",
  "gitlab.com",
  "bitbucket.org",
  "gitee.com",
  "codeberg.org",
  "huggingface.co",
  "hf.co",
  "sr.ht",
  "git.sr.ht",
  "dev.azure.com",
  "ssh.dev.azure.com",
]);

const REMOTE_PROBE_SCRIPT = [
  'echo "__CCS_PROBE__"',
  'printf "H:%s\\n" "$(hostname 2>/dev/null || uname -n 2>/dev/null)"',
  'printf "D:%s\\n" "${HOME:-$(pwd)}"',
  'grep -qiE "microsoft|wsl" /proc/version 2>/dev/null && echo "W:1" || echo "W:0"',
  'command -v python3 >/dev/null 2>&1 && echo "P:1" || echo "P:0"',
  'command -v node >/dev/null 2>&1 && echo "N:1" || echo "N:0"',
  'for t in claude:.claude/projects codex:.codex kimi:.kimi kimi:.kimi-code dsh:.dsh omp:.omp pi:.pi agy:.gemini/antigravity agy:.gemini/antigravity-cli agy:.t3/userdata/providers/antigravity zcode:.zcode gemini:.gemini/tmp copilot:.copilot codebuddy:.codebuddy opencode:.local/share/opencode; do k=${t%%:*}; p="$HOME/${t#*:}"; [ -e "$p" ] && echo "T:$k"; done',
  'echo "__CCS_PROBE_END__"',
].join("; ");

function unquote(val) {
  const s = String(val || "").trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

function splitTokens(str) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

function isWildcardPattern(pattern) {
  return /[*?!]/.test(pattern);
}

function isGitForgeHost(hostStr) {
  if (!hostStr) return false;
  const h = String(hostStr).trim().toLowerCase();
  return GIT_FORGE_HOSTS.has(h);
}

function isLoopbackHost(hostStr) {
  if (!hostStr) return false;
  const h = String(hostStr).trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function expandSshGlob(pattern, baseDir) {
  const cleaned = unquote(pattern).replace(/^~(?=[\\/]|$)/, os.homedir());
  const absPattern = path.isAbsolute(cleaned)
    ? cleaned
    : path.join(baseDir, cleaned);
  if (!/[*?]/.test(absPattern)) {
    return fs.existsSync(absPattern) ? [absPattern] : [];
  }
  const dir = path.dirname(absPattern);
  const filePattern = path.basename(absPattern);
  if (/[*?]/.test(dir)) return [];
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rx = new RegExp(
    "^" +
      filePattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".") +
      "$"
  );
  return ents
    .filter((e) => e.isFile() && rx.test(e.name))
    .map((e) => path.join(dir, e.name))
    .sort();
}

/**
 * Parse an OpenSSH client config file (including `Include` directives),
 * returning discovered concrete `Host` entries alongside skipped Git forges.
 */
function parseSshConfigFile(
  configPath,
  { sshDir = path.dirname(configPath), visited = new Set(), includeGit = false } = {}
) {
  const resolved = path.resolve(configPath);
  if (visited.has(resolved) || !fs.existsSync(resolved)) {
    return { hosts: [], skippedGit: [] };
  }
  visited.add(resolved);

  const rawText = fs.readFileSync(resolved, "utf8");
  return parseSshConfigContent(rawText, { sshDir, visited, includeGit });
}

function parseSshConfigContent(
  text,
  { sshDir = path.join(os.homedir(), ".ssh"), visited = new Set(), includeGit = false } = {}
) {
  const blocks = [];
  let activeBlocks = [];
  const skippedGit = [];

  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // OpenSSH supports both `Key Value` and `Key=Value`
    const m = trimmed.match(/^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const rawVal = m[2].trim();

    if (key === "include" && activeBlocks.length === 0) {
      for (const pat of splitTokens(rawVal)) {
        for (const incPath of expandSshGlob(pat, sshDir)) {
          const nested = parseSshConfigFile(incPath, { sshDir, visited, includeGit });
          blocks.push(...nested.hosts);
          skippedGit.push(...nested.skippedGit);
        }
      }
      continue;
    }

    if (key === "match") {
      activeBlocks = [];
      continue;
    }

    if (key === "host") {
      activeBlocks = [];
      for (const pat of splitTokens(rawVal)) {
        if (!pat || isWildcardPattern(pat)) continue;
        const entry = {
          alias: pat,
          hostName: null,
          user: null,
          port: null,
          identityFile: null,
          proxyJump: null,
          origin: "ssh_config",
        };
        blocks.push(entry);
        activeBlocks.push(entry);
      }
      continue;
    }

    if (activeBlocks.length === 0) continue;

    for (const blk of activeBlocks) {
      if (key === "hostname" && !blk.hostName) blk.hostName = unquote(rawVal);
      else if (key === "user" && !blk.user) blk.user = unquote(rawVal);
      else if (key === "port" && !blk.port) {
        const p = Number(unquote(rawVal));
        if (Number.isInteger(p) && p >= 1 && p <= 65535) blk.port = p;
      } else if (key === "identityfile" && !blk.identityFile) {
        blk.identityFile = unquote(rawVal);
      } else if (key === "proxyjump" && !blk.proxyJump) {
        blk.proxyJump = unquote(rawVal);
      }
    }
  }

  // Merge duplicate Host blocks for the same alias cleanly & filter Git forges
  const byAlias = new Map();
  for (const blk of blocks) {
    const checkTarget = blk.hostName || blk.alias;
    if (!includeGit && (isGitForgeHost(blk.alias) || isGitForgeHost(checkTarget))) {
      skippedGit.push(blk.alias);
      continue;
    }
    const existing = byAlias.get(blk.alias);
    if (!existing) {
      byAlias.set(blk.alias, blk);
    } else {
      existing.hostName ||= blk.hostName;
      existing.user ||= blk.user;
      existing.port ||= blk.port;
      existing.identityFile ||= blk.identityFile;
      existing.proxyJump ||= blk.proxyJump;
    }
  }

  return {
    hosts: Array.from(byAlias.values()),
    skippedGit: Array.from(new Set(skippedGit)),
  };
}

/**
 * Parse unhashed entries from `~/.ssh/known_hosts` that are not already present
 * in `~/.ssh/config` aliases or `HostName` targets.
 */
function parseKnownHostsContent(text, existingHosts = new Set(), { includeGit = false } = {}) {
  const found = new Map();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("@")) continue;
    const firstField = trimmed.split(/\s+/)[0];
    if (!firstField || firstField.startsWith("|")) continue; // hashed host

    for (const item of firstField.split(",")) {
      let host = item.trim();
      let port = 22;
      const bracketMatch = host.match(/^\[([^\]]+)\]:(\d+)$/);
      if (bracketMatch) {
        host = bracketMatch[1];
        port = Number(bracketMatch[2]);
      }
      if (!host) continue;
      if (!includeGit && isGitForgeHost(host)) continue;
      const normKey = `${host.toLowerCase()}:${port}`;
      if (existingHosts.has(host.toLowerCase()) || existingHosts.has(normKey)) continue;
      if (!found.has(normKey)) {
        found.set(normKey, {
          alias: port === 22 ? host : `${host}-${port}`,
          hostName: host,
          user: null,
          port: port === 22 ? null : port,
          identityFile: null,
          proxyJump: null,
          origin: "known_hosts",
        });
      }
    }
  }
  return Array.from(found.values());
}

function discoverSshInventory({
  sshDir = path.join(os.homedir(), ".ssh"),
  includeKnownHosts = false,
  includeGit = false,
} = {}) {
  const cfgPath = path.join(sshDir, "config");
  const parsedCfg = fs.existsSync(cfgPath)
    ? parseSshConfigFile(cfgPath, { sshDir, includeGit })
    : { hosts: [], skippedGit: [] };

  const seenNames = new Set();
  for (const h of parsedCfg.hosts) {
    seenNames.add(h.alias.toLowerCase());
    if (h.hostName) seenNames.add(h.hostName.toLowerCase());
    if (h.hostName && h.port) seenNames.add(`${h.hostName.toLowerCase()}:${h.port}`);
  }
  for (const g of parsedCfg.skippedGit) {
    seenNames.add(g.toLowerCase());
  }

  let knownHostEntries = [];
  if (includeKnownHosts) {
    const khPath = path.join(sshDir, "known_hosts");
    if (fs.existsSync(khPath)) {
      knownHostEntries = parseKnownHostsContent(
        fs.readFileSync(khPath, "utf8"),
        seenNames,
        { includeGit }
      );
    }
  }

  return {
    sshDir,
    configExists: fs.existsSync(cfgPath),
    configHosts: parsedCfg.hosts,
    knownHosts: knownHostEntries,
    skippedGit: parsedCfg.skippedGit,
    allCandidates: [...parsedCfg.hosts, ...knownHostEntries],
  };
}

/** Parse keyed stdout from REMOTE_PROBE_SCRIPT. */
function parseProbeOutput(stdout) {
  const startMarker = "__CCS_PROBE__";
  const endMarker = "__CCS_PROBE_END__";
  const text = String(stdout || "");
  const startIdx = text.indexOf(startMarker);
  if (startIdx < 0) return null;
  const endIdx = text.indexOf(endMarker, startIdx + startMarker.length);
  const slice =
    endIdx >= 0
      ? text.slice(startIdx + startMarker.length, endIdx)
      : text.slice(startIdx + startMarker.length);

  let hostname = "";
  let home = "";
  let isWsl = false;
  let hasPython3 = false;
  let hasNode = false;
  const tools = new Set();

  for (const rawLine of slice.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("H:")) hostname = line.slice(2).trim();
    else if (line.startsWith("D:")) home = line.slice(2).trim();
    else if (line.startsWith("W:")) isWsl = line.slice(2).trim() === "1";
    else if (line.startsWith("P:")) hasPython3 = line.slice(2).trim() === "1";
    else if (line.startsWith("N:")) hasNode = line.slice(2).trim() === "1";
    else if (line.startsWith("T:")) {
      const t = line.slice(2).trim();
      if (t) tools.add(t);
    }
  }
  return { hostname, home, isWsl, hasPython3, hasNode, tools: Array.from(tools) };
}

function defaultSshProbeRunner(candidate, { timeoutMs = 6000 } = {}) {
  const sshBin = resolveSshExecutable();
  const targetHost =
    candidate.origin === "ssh_config"
      ? candidate.alias
      : candidate.hostName || candidate.alias;
  const target =
    candidate.origin !== "ssh_config" && candidate.user
      ? `${candidate.user}@${targetHost}`
      : targetHost;
  const args = ["-o", "BatchMode=yes", "-o", `ConnectTimeout=${Math.max(2, Math.floor(timeoutMs / 1000))}`];
  if (candidate.origin !== "ssh_config" && candidate.port && candidate.port !== 22) {
    args.push("-p", String(candidate.port));
  }
  args.push(target, REMOTE_PROBE_SCRIPT);

  return new Promise((resolve) => {
    execFile(
      sshBin,
      args,
      { encoding: "utf8", windowsHide: true, timeout: timeoutMs + 2000 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            error: String(stderr || err.message || err).trim(),
            probe: null,
          });
          return;
        }
        const parsed = parseProbeOutput(stdout);
        resolve({
          ok: Boolean(parsed),
          error: parsed ? null : "Unexpected probe output from host",
          probe: parsed,
        });
      }
    );
  });
}

function isDuplicateOfLocalWsl(candidate, probeResult, wslScan) {
  if (!probeResult?.ok || !probeResult.probe?.isWsl) return false;
  if (!wslScan || wslScan.homes.length === 0) return false;
  const targetAddr = candidate.hostName || candidate.alias;
  const localWinHost = os.hostname().toLowerCase();
  const sameMachine =
    isLoopbackHost(targetAddr) ||
    probeResult.probe.hostname.toLowerCase() === localWinHost;
  if (!sameMachine) return false;

  const remoteHomeUser = probeResult.probe.home
    ? path.posix.basename(probeResult.probe.home)
    : candidate.user;
  return wslScan.homes.some(
    (h) => !remoteHomeUser || h.user.toLowerCase() === remoteHomeUser.toLowerCase()
  );
}

/**
 * Inspect locally installed & running WSL distributions plus discovered tool directories.
 */
async function scanLocalWslEnvironment({ includeStopped = false } = {}) {
  if (process.platform !== "win32") {
    return { installed: [], running: [], homes: [] };
  }
  const installed = listInstalledWslDistros();
  const running = listRunningWslDistros();
  const discovered = await discoverWslHomes({ onlyRunning: !includeStopped });

  const homes = [];
  for (const h of discovered) {
    const files = await discoverToolFilesForHome(h.homeRoot).catch(() => []);
    const tools = Array.from(new Set(files.map((f) => f.tool)));
    homes.push({
      distro: h.distro,
      user: h.user,
      homeRoot: h.homeRoot,
      tools,
      fileCount: files.length,
    });
  }
  return { installed, running, homes };
}

function buildSshSourceFromCandidate(candidate, enabled = true) {
  const useConfigAlias = candidate.origin === "ssh_config";
  const host = useConfigAlias
    ? candidate.alias
    : candidate.hostName || candidate.alias;
  const idBase = (candidate.alias || host)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const label = candidate.alias || host;

  return sanitizeSource({
    id: idBase === "wsl" ? "ssh-wsl" : idBase,
    type: "ssh",
    label,
    host,
    ...(useConfigAlias
      ? {}
      : {
          ...(candidate.user ? { user: candidate.user } : {}),
          ...(candidate.port && candidate.port !== 22 ? { port: candidate.port } : {}),
        }),
    enabled,
  });
}

/**
 * Automated discovery + setup orchestrator:
 * 1. Scans local WSL distros & user homes.
 * 2. Scans ~/.ssh/config (+ optional known_hosts) and tests BatchMode connectivity.
 * 3. Deduplicates SSH endpoints pointing at the same local WSL user home.
 * 4. Safely merges discovered sources into ~/.cc-switch/remote-sync.json.
 * 5. Installs hidden Windows autostart + runs an initial sync pass (unless skipped/dry-run).
 */
async function runAutoInstall({
  configPath = getPaths().configPath,
  ccSwitchDbPath = getPaths().ccSwitchDbPath,
  stateDbPath = getPaths().stateDbPath,
  logPath = getPaths().logPath,
  sshDir = path.join(os.homedir(), ".ssh"),
  dryRun = false,
  includeKnownHosts = false,
  includeGit = false,
  includeStoppedWsl = false,
  addUnreachable = false,
  preferSshWsl = false,
  skipSshProbe = false,
  noAutostart = false,
  noSync = false,
  probeTimeoutMs = 6000,
  wslScanner = scanLocalWslEnvironment,
  sshProbeRunner = defaultSshProbeRunner,
  autostartInstaller = installAutoStart,
  syncRunner = runSyncPass,
} = {}) {
  const existingConfig = fs.existsSync(configPath)
    ? loadConfig(configPath)
    : null;
  const nextConfig = existingConfig
    ? { ...existingConfig, sources: [...existingConfig.sources] }
    : {
        version: 1,
        pollIntervalMs: 30000,
        providerLabelFormat: "{source} · {provider}",
        sources: [],
      };

  // 1. Discover local WSL
  const wslEnv = await wslScanner({ includeStopped: includeStoppedWsl });
  const hasWsl = wslEnv.installed.length > 0 || wslEnv.homes.length > 0;

  let wslAction = "none";
  const existingWsl = nextConfig.sources.find((s) => s.type === "wsl");
  if (hasWsl && !preferSshWsl) {
    if (!existingWsl) {
      nextConfig.sources.unshift(defaultWslSource());
      wslAction = "added";
    } else if (!existingConfig) {
      wslAction = "added";
    } else {
      wslAction = existingWsl.enabled ? "kept_enabled" : "kept_disabled";
    }
  } else if (existingWsl && preferSshWsl) {
    existingWsl.enabled = false;
    wslAction = "disabled_for_ssh";
  }

  // 2. Discover local SSH records
  const sshInv = discoverSshInventory({ sshDir, includeKnownHosts, includeGit });
  const sshEvaluations = [];

  for (const cand of sshInv.allCandidates) {
    let probeRes = { ok: false, error: "skipped", probe: null };
    if (!skipSshProbe) {
      probeRes = await sshProbeRunner(cand, { timeoutMs: probeTimeoutMs });
    }

    const dupWsl = isDuplicateOfLocalWsl(cand, probeRes, wslEnv);
    const matchesExisting = nextConfig.sources.find(
      (s) =>
        s.type === "ssh" &&
        (s.host.toLowerCase() === cand.alias.toLowerCase() ||
          (cand.hostName && s.host.toLowerCase() === cand.hostName.toLowerCase()))
    );

    let action = "skipped";
    let reason = "";
    let createdSource = null;

    if (matchesExisting) {
      action = matchesExisting.enabled ? "already_configured" : "already_configured_disabled";
      if (dupWsl && preferSshWsl && !matchesExisting.enabled) {
        matchesExisting.enabled = true;
        action = "enabled_ssh_wsl";
      }
    } else if (dupWsl && !preferSshWsl) {
      action = "skipped_wsl_duplicate";
      reason = "与本机已启用的 WSL 源指向同一用户主目录（防重复计费，可用 --prefer-ssh-wsl 改用 SSH）";
    } else if (skipSshProbe) {
      if (cand.origin === "ssh_config") {
        createdSource = buildSshSourceFromCandidate(cand, true);
        nextConfig.sources.push(createdSource);
        action = "added_without_probe";
      } else {
        action = "skipped_known_host_unprobed";
      }
    } else if (probeRes.ok) {
      const runtimeReady = probeRes.probe.hasPython3 || probeRes.probe.hasNode;
      if (!runtimeReady) {
        action = addUnreachable ? "added_disabled" : "skipped_no_runtime";
        reason = "远端缺少 python3 与 node";
        if (addUnreachable) {
          createdSource = buildSshSourceFromCandidate(cand, false);
          nextConfig.sources.push(createdSource);
        }
      } else {
        createdSource = buildSshSourceFromCandidate(cand, true);
        // Avoid accidental source id collision cleanly
        if (nextConfig.sources.some((s) => s.id === createdSource.id)) {
          createdSource.id = `ssh-${createdSource.id}`;
        }
        nextConfig.sources.push(createdSource);
        action = dupWsl ? "added_ssh_wsl" : "added";
      }
    } else if (addUnreachable && cand.origin === "ssh_config") {
      createdSource = buildSshSourceFromCandidate(cand, false);
      nextConfig.sources.push(createdSource);
      action = "added_disabled";
      reason = probeRes.error || "BatchMode SSH unreachable";
    } else {
      action = "skipped_unreachable";
      reason = probeRes.error || "BatchMode 免密连接不可用";
    }

    sshEvaluations.push({
      alias: cand.alias,
      hostName: cand.hostName || cand.alias,
      user: cand.user || null,
      port: cand.port || 22,
      origin: cand.origin,
      reachable: probeRes.ok,
      isWslDuplicate: dupWsl,
      probe: probeRes.probe,
      action,
      reason,
      sourceId: matchesExisting?.id || createdSource?.id || null,
    });
  }

  // Fallback if no WSL & no SSH discovered at all: still keep valid empty or default config
  let savedConfig = nextConfig;
  let autostartResult = null;
  let syncResult = null;
  const ccDbExists = fs.existsSync(ccSwitchDbPath);

  if (!dryRun) {
    savedConfig = saveConfig(nextConfig, configPath);
    if (!noSync && ccDbExists) {
      syncResult = await syncRunner({
        configPath,
        ccSwitchDbPath,
        stateDbPath,
        logPath,
      });
    }
    if (!noAutostart) {
      if (autostartInstaller === installAutoStart) {
        ensureConfigFile(configPath);
      }
      autostartResult = autostartInstaller();
    }
  }

  return {
    dryRun,
    configPath,
    ccSwitchDbPath,
    ccDbExists,
    wsl: {
      ...wslEnv,
      action: wslAction,
    },
    ssh: {
      configExists: sshInv.configExists,
      skippedGit: sshInv.skippedGit,
      candidates: sshEvaluations,
    },
    config: savedConfig,
    autostart: autostartResult,
    sync: syncResult,
  };
}

module.exports = {
  GIT_FORGE_HOSTS,
  parseSshConfigContent,
  parseSshConfigFile,
  parseKnownHostsContent,
  discoverSshInventory,
  parseProbeOutput,
  defaultSshProbeRunner,
  scanLocalWslEnvironment,
  runAutoInstall,
};
