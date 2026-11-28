#!/usr/bin/env node
"use strict";

const { version: PKG_VERSION } = require("../package.json");
const {
  ensureConfigFile,
  getPaths,
  loadConfig,
  sanitizeSource,
  saveConfig,
} = require("./config");
const { CcSwitchDb } = require("./ccswitch-db");
const { getDaemonStatus, runDaemon } = require("./daemon");
const { StateStore } = require("./state-store");
const { runSyncPass } = require("./sync-engine");
const { runAutoInstall } = require("./auto-discover");
const {
  installAutoStart,
  isAutoStartInstalled,
  startDaemonDetached,
  stopDaemon,
  uninstallAutoStart,
} = require("./windows-install");

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next != null && !next.startsWith("--")) {
          if (flags[key] !== undefined) {
            flags[key] = Array.isArray(flags[key])
              ? [...flags[key], next]
              : [flags[key], next];
          } else {
            flags[key] = next;
          }
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { command: positionals[0] || "help", positionals: positionals.slice(1), flags };
}

function printHelp() {
  console.log(`ccs-ssh-sync - CC Switch Remote Usage Sync (SSH Hosts + WSL)

Usage: node src/cli.js <command> [options]

Commands:
  sync [--source <id>] [--force] [--include-stopped] [--json]
      Run one incremental sync pass into cc-switch.db
  status [--json]
      Show daemon status, auto-start state, sources, and synced usage breakdown
  list
      List configured sync sources
  add-ssh <host|user@host> [--id <id>] [--label <label>] [--user <u>] [--port <p>]
          [--key <identityFile>] [--tools <a,b>] [--opt <Key=Value>]
      Add or update a remote SSH host source (agentless incremental delta pull)
  add-wsl [--id <id>] [--label <label>] [--distro <name>] [--user <u>] [--include-stopped]
      Add or update a WSL auto-discovery source (enabled by default)
  add-dir <path> [--id <id>] [--label <label>]
      Add a local/mounted directory containing AI tool session homes
  enable <id> | disable <id> | remove <id>
      Toggle or delete a configured source
  daemon | start | stop | restart
      Run foreground daemon or control background daemon
  install | uninstall
      Install or remove silent Windows logon auto-start + start/stop daemon
  setup | discover
      Auto-detect local WSL distros & ~/.ssh hosts (setup applies & installs autostart; discover is dry-run)
  backfill-costs
      Recalculate zero-cost remote_sync rows using cc-switch.db model_pricing
  reset [--source <id>] [--yes]
      Backup cc-switch.db and delete ONLY remote_sync rows (+ clear local cursors)
`);
}

function formatTs(sec) {
  if (!sec) return "never";
  return new Date(Number(sec) * 1000).toLocaleString();
}

async function main() {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  const jsonOut = Boolean(flags.json);

  switch (command) {
    case "version":
    case "--version":
    case "-v":
      console.log(`ccs-ssh-sync v${PKG_VERSION}`);
      return;

    case "help":
    case "--help":
    case "-h":
      if (flags.version || flags.v) {
        console.log(`ccs-ssh-sync v${PKG_VERSION}`);
        return;
      }
      printHelp();
      return;

    case "sync": {
      ensureConfigFile();
      const maxRounds = flags["no-drain"] ? 1 : 30;
      let finalRes = null;
      let totalImportedAll = 0;
      let totalEnrichedAll = 0;
      for (let round = 0; round < maxRounds; round++) {
        const res = await runSyncPass({
          sourceId: typeof flags.source === "string" ? flags.source : null,
          force: round === 0 ? Boolean(flags.force) : false,
          includeStopped: Boolean(flags["include-stopped"]),
        });
        totalImportedAll += res.totalImported;
        totalEnrichedAll += res.totalEnriched;
        finalRes = res;
        const anyDeferred = res.sources.some((s) => s.deferred > 0 && s.changedFiles > 0);
        if (!anyDeferred) break;
      }
      if (jsonOut) {
        console.log(JSON.stringify({ ...finalRes, totalImported: totalImportedAll, totalEnriched: totalEnrichedAll }, null, 2));
      } else {
        console.log(
          `Sync finished in ${finalRes.durationMs}ms (schema v${finalRes.dbUserVersion}): imported=${totalImportedAll}, enriched=${totalEnrichedAll}, scanned=${finalRes.totalFilesScanned}`
        );
        for (const s of finalRes.sources) {
          const stateStr = s.ok ? "OK" : "FAILED";
          console.log(
            `  [${stateStr}] ${s.id} (${s.type}, label="${s.label}"): discovered=${s.discovered}, changed=${s.changedFiles}, imported=${s.imported}, skipped=${s.skipped}${s.deferred ? `, deferred=${s.deferred}` : ""}`
          );
          for (const e of s.errors) console.log(`    ! ${e}`);
        }
      }
      if (!finalRes.ok) process.exitCode = 1;
      return;
    }

    case "status": {
      const cfg = ensureConfigFile();
      const paths = getPaths();
      const daemon = getDaemonStatus();
      const autoStart = isAutoStartInstalled();
      const state = new StateStore();
      const sourceStates = state.getAllSourceStates();
      const receipts = state.getSyncedCount();
      const cursors = state.getCursorCount();
      const doraWatermarks = loadDoraSkipWatermarks(state);
      state.close();

      let dbInfo = null;
      try {
        const ccDb = new CcSwitchDb();
        dbInfo = {
          userVersion: ccDb.schemaInfo.userVersion,
          counts: ccDb.getRemoteRowCount(),
          breakdown: ccDb.getRemoteUsageBreakdown(),
        };
        ccDb.close();
      } catch (err) {
        dbInfo = { error: err?.message || String(err) };
      }

      const payload = {
        paths,
        daemon,
        autoStartInstalled: autoStart,
        pollIntervalMs: cfg.pollIntervalMs,
        sources: cfg.sources.map((s) => ({
          ...s,
          runtime: sourceStates.find((st) => st.source_id === s.id) || null,
        })),
        sidecar: { receipts, cursors, doraWatermarks },
        ccSwitchDb: dbInfo,
      };

      if (jsonOut) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`CC Switch Remote Usage Sync Status`);
        console.log(`  Plugin Root : ${paths.pluginRoot}`);
        console.log(`  Config File : ${paths.configPath}`);
        console.log(`  CC Switch DB: ${paths.ccSwitchDbPath}${dbInfo?.userVersion ? ` (schema v${dbInfo.userVersion})` : ""}`);
        console.log(`  Daemon      : ${daemon.running ? `RUNNING (PID ${daemon.pid})` : "STOPPED"}`);
        console.log(`  Auto-Start  : ${autoStart ? "INSTALLED (HKCU Run)" : "NOT INSTALLED"}`);
        console.log(`  Poll Rate   : ${cfg.pollIntervalMs}ms`);
        console.log(`  Sidecar     : ${receipts} synced receipts, ${cursors} file cursors`);
        const wmCount = Object.keys(doraWatermarks).length;
        if (wmCount) {
          const latest = Object.entries(doraWatermarks).map(([app, sec]) => `${app} @ ${new Date(sec * 1000).toISOString()}`).join(", ");
          console.log(`  Dora Coexist: resuming after ${latest} (request-level dedup with DoraMonitor bridge)`);
        }
        console.log(`Sources (${cfg.sources.length}):`);
        for (const s of cfg.sources) {
          const st = sourceStates.find((x) => x.source_id === s.id);
          console.log(
            `  - ${s.id} [${s.type}] enabled=${s.enabled} label="${s.label}" lastSuccess=${formatTs(st?.last_success_at)} importedTotal=${st?.imported_total ?? 0}${st?.last_error ? ` err="${st.last_error}"` : ""}`
          );
        }
        if (dbInfo?.breakdown?.length) {
          console.log(`CC Switch DB Remote Breakdown:`);
          for (const row of dbInfo.breakdown) {
            console.log(
              `  - ${row.app_type} | ${row.provider_id}: ${row.requests} reqs, in=${row.input_tokens}, out=${row.output_tokens}, cache_read=${row.cache_read_tokens}, cost=$${row.total_cost_usd}`
            );
          }
        }
      }
      return;
    }

    case "dora-watermark-reset": {
      const state = new StateStore();
      const wms = loadDoraSkipWatermarks(state);
      state.clearMetaValue("dora_bridge_skip_watermarks");
      state.close();
      console.log(`Cleared DoraMonitor bridge watermarks (had ${Object.keys(wms).length} apps). If bridge data still exists, the next sync re-learns it.`);
      return;
    }

    case "list": {
      const cfg = ensureConfigFile();
      console.log(JSON.stringify(cfg.sources, null, 2));
      return;
    }

    case "add-ssh": {
      const target = positionals[0];
      if (!target) {
        throw new Error("Missing SSH host or user@host argument");
      }
      let host = target;
      let user = typeof flags.user === "string" ? flags.user : undefined;
      const atIdx = target.indexOf("@");
      if (atIdx > 0 && !user) {
        user = target.slice(0, atIdx);
        host = target.slice(atIdx + 1);
      }
      const cfg = ensureConfigFile();
      const id =
        typeof flags.id === "string"
          ? flags.id
          : host.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
      const label = typeof flags.label === "string" ? flags.label : host;
      const tools =
        typeof flags.tools === "string"
          ? flags.tools.split(",").map((t) => t.trim()).filter(Boolean)
          : undefined;
      const sshOptions = flags.opt
        ? Array.isArray(flags.opt)
          ? flags.opt.map(String)
          : [String(flags.opt)]
        : undefined;

      const entry = sanitizeSource({
        id,
        type: "ssh",
        label,
        host,
        user,
        port: flags.port != null ? Number(flags.port) : undefined,
        identityFile: typeof flags.key === "string" ? flags.key : undefined,
        sshOptions,
        tools,
        enabled: true,
      });
      if (!entry) throw new Error("Invalid SSH source configuration");

      if (host.toLowerCase() === "wsl" || host === "127.0.0.1") {
        const hasWsl = cfg.sources.some((s) => s.type === "wsl" && s.enabled);
        if (hasWsl) {
          console.log(
            `Note: source "wsl" is already enabled. If SSH "${host}" points to the same WSL user home, disable one with \`disable wsl\` or \`disable ${entry.id}\` to avoid duplicate counting.`
          );
        }
      }

      const idx = cfg.sources.findIndex((s) => s.id === entry.id);
      if (idx >= 0) cfg.sources[idx] = entry;
      else cfg.sources.push(entry);
      saveConfig(cfg);
      console.log(`Saved SSH source "${entry.id}" (label="${entry.label}", host="${entry.host}")`);
      return;
    }

    case "add-wsl": {
      const cfg = ensureConfigFile();
      const entry = sanitizeSource({
        id: typeof flags.id === "string" ? flags.id : "wsl",
        type: "wsl",
        label: typeof flags.label === "string" ? flags.label : "WSL",
        distro: typeof flags.distro === "string" ? flags.distro : null,
        user: typeof flags.user === "string" ? flags.user : undefined,
        onlyRunning: !flags["include-stopped"],
        enabled: true,
      });
      const idx = cfg.sources.findIndex((s) => s.id === entry.id);
      if (idx >= 0) cfg.sources[idx] = entry;
      else cfg.sources.push(entry);
      saveConfig(cfg);
      console.log(`Saved WSL source "${entry.id}" (label="${entry.label}")`);
      return;
    }

    case "add-dir": {
      const dirPath = positionals[0];
      if (!dirPath) throw new Error("Missing directory path");
      const cfg = ensureConfigFile();
      const entry = sanitizeSource({
        id: typeof flags.id === "string" ? flags.id : undefined,
        type: "dir",
        label: typeof flags.label === "string" ? flags.label : undefined,
        path: dirPath,
        enabled: true,
      });
      const idx = cfg.sources.findIndex((s) => s.id === entry.id);
      if (idx >= 0) cfg.sources[idx] = entry;
      else cfg.sources.push(entry);
      saveConfig(cfg);
      console.log(`Saved dir source "${entry.id}" (path="${entry.path}")`);
      return;
    }

    case "enable":
    case "disable": {
      const id = positionals[0];
      if (!id) throw new Error(`Missing source id for ${command}`);
      const cfg = ensureConfigFile();
      const item = cfg.sources.find((s) => s.id === id);
      if (!item) throw new Error(`Source not found: ${id}`);
      item.enabled = command === "enable";
      saveConfig(cfg);
      console.log(`Source "${id}" enabled=${item.enabled}`);
      return;
    }

    case "remove": {
      const id = positionals[0];
      if (!id) throw new Error("Missing source id for remove");
      const cfg = ensureConfigFile();
      const next = cfg.sources.filter((s) => s.id !== id);
      if (next.length === cfg.sources.length) {
        throw new Error(`Source not found: ${id}`);
      }
      cfg.sources = next;
      saveConfig(cfg);
      console.log(`Removed source "${id}" from config`);
      return;
    }

    case "daemon":
      await runDaemon();
      return;

    case "start": {
      const res = startDaemonDetached();
      console.log(JSON.stringify(res));
      return;
    }

    case "stop": {
      const res = stopDaemon();
      console.log(JSON.stringify(res));
      return;
    }

    case "restart": {
      stopDaemon();
      const res = startDaemonDetached();
      console.log(JSON.stringify(res));
      return;
    }

    case "install": {
      if (flags.auto) {
        const res = await runAutoInstall({
          dryRun: Boolean(flags["dry-run"]),
          includeKnownHosts: Boolean(flags["include-known-hosts"]),
          includeGit: Boolean(flags["include-git"]),
          includeStoppedWsl: Boolean(flags["include-stopped"]),
          addUnreachable: Boolean(flags["add-unreachable"]),
          preferSshWsl: Boolean(flags["prefer-ssh-wsl"]),
          skipSshProbe: Boolean(flags["skip-probe"]),
          noAutostart: Boolean(flags["no-autostart"]),
          noSync: Boolean(flags["no-sync"]),
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const res = installAutoStart();
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "setup":
    case "discover": {
      const dryRun = command === "discover" || Boolean(flags["dry-run"]);
      const res = await runAutoInstall({
        dryRun,
        includeKnownHosts: Boolean(flags["include-known-hosts"]),
        includeGit: Boolean(flags["include-git"]),
        includeStoppedWsl: Boolean(flags["include-stopped"]),
        addUnreachable: Boolean(flags["add-unreachable"]),
        preferSshWsl: Boolean(flags["prefer-ssh-wsl"]),
        skipSshProbe: Boolean(flags["skip-probe"]),
        noAutostart: Boolean(flags["no-autostart"]),
        noSync: Boolean(flags["no-sync"]),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "uninstall": {
      const res = uninstallAutoStart();
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "backfill-costs": {
      const ccDb = new CcSwitchDb();
      const updated = ccDb.backfillMissingCosts();
      ccDb.close();
      console.log(`Backfilled costs for ${updated} remote_sync rows`);
      return;
    }

    case "reset": {
      if (!flags.yes) {
        throw new Error("Pass --yes to confirm resetting remote_sync rows in cc-switch.db (a safety backup will be created first)");
      }
      const sourceId = typeof flags.source === "string" ? flags.source : null;
      const cfg = loadConfig();
      const src = sourceId ? cfg.sources.find((s) => s.id === sourceId) : null;

      const ccDb = new CcSwitchDb();
      const backup = ccDb.createSafetyBackup();
      const del = ccDb.resetRemoteUsage({
        sourceId,
        sourceLabel: src?.label || null,
      });
      ccDb.close();

      const state = new StateStore();
      if (sourceId) state.clearSource(sourceId);
      else state.clearAll();
      state.close();

      console.log(
        JSON.stringify({ backup, ...del, clearedStateFor: sourceId || "ALL" }, null, 2)
      );
      return;
    }

    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
