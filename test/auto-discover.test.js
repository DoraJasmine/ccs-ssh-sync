"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  discoverSshInventory,
  parseKnownHostsContent,
  parseProbeOutput,
  parseSshConfigContent,
  runAutoInstall,
  scanLocalWslEnvironment,
} = require("../src/auto-discover");
const { loadConfig, saveConfig } = require("../src/config");

test("OpenSSH config parser supports Include globs, Host aliases, wildcards, and Git forge filtering", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-sshcfg-"));
  try {
    const confD = path.join(tmpDir, "conf.d");
    fs.mkdirSync(confD, { recursive: true });
    fs.writeFileSync(
      path.join(confD, "cluster.conf"),
      [
        "# included cluster file",
        "Host gpu-a100",
        "  HostName 10.20.30.40",
        "  User ubuntu",
        "  Port=2222",
        '  IdentityFile "C:/keys/cluster key"',
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(tmpDir, "config"),
      [
        "Include conf.d/*.conf",
        "",
        "Host github.com",
        "  HostName ssh.github.com",
        "  User git",
        "",
        "Host wsl",
        "  HostName 127.0.0.1",
        "  User dora",
        "",
        "Match host *.internal exec true",
        "  User jump",
        "",
        "Host dev-box dev-box-alt",
        "  HostName dev.internal",
        "  User alice",
        "",
        "Host *",
        "  ServerAliveInterval 60",
      ].join("\n"),
      "utf8"
    );

    const khPath = path.join(tmpDir, "known_hosts");
    fs.writeFileSync(
      khPath,
      [
        "|1|hashedsalt|hashedhost ssh-ed25519 AAAA",
        "github.com ssh-ed25519 AAAA",
        "[build01.example.com]:2200,192.168.50.8 ssh-ed25519 AAAA",
        "10.20.30.40 ssh-ed25519 AAAA", // already covered via HostName of gpu-a100
      ].join("\n"),
      "utf8"
    );

    const inv = discoverSshInventory({ sshDir: tmpDir, includeKnownHosts: true });
    assert.deepEqual(inv.skippedGit, ["github.com"]);
    assert.deepEqual(
      inv.configHosts.map((h) => h.alias),
      ["gpu-a100", "wsl", "dev-box", "dev-box-alt"]
    );
    const gpu = inv.configHosts.find((h) => h.alias === "gpu-a100");
    assert.equal(gpu.port, 2222);
    assert.equal(gpu.identityFile, "C:/keys/cluster key");

    // known_hosts preserves build01:2200 & 192.168.50.8 while ignoring hashed, github, and 10.20.30.40:22
    assert.deepEqual(
      inv.knownHosts.map((k) => `${k.hostName}:${k.port || 22}`),
      ["build01.example.com:2200", "192.168.50.8:22"]
    );

    // Explicitly verify direct string helper too
    const parsedDirect = parseSshConfigContent("Host gitlab.com\n  User git\nHost h1\n  HostName 1.2.3.4\n");
    assert.deepEqual(parsedDirect.skippedGit, ["gitlab.com"]);
    assert.deepEqual(parsedDirect.hosts.map((h) => h.alias), ["h1"]);

    const khDirect = parseKnownHostsContent("1.2.3.4 ssh-ed25519 A\n8.8.8.8 ssh-ed25519 B\n", new Set(["1.2.3.4"]));
    assert.deepEqual(khDirect.map((k) => k.hostName), ["8.8.8.8"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseProbeOutput ignores MOTD noise and handles keyed probe lines cleanly", () => {
  const raw = [
    "Welcome to Ubuntu 24.04 LTS!",
    "__CCS_PROBE__",
    "H:gpu-node-01",
    "D:/home/ml",
    "W:0",
    "P:1",
    "N:0",
    "T:claude",
    "T:codex",
    "T:claude",
    "__CCS_PROBE_END__",
    "bye",
  ].join("\n");

  const parsed = parseProbeOutput(raw);
  assert.deepEqual(parsed, {
    hostname: "gpu-node-01",
    home: "/home/ml",
    isWsl: false,
    hasPython3: true,
    hasNode: false,
    tools: ["claude", "codex"],
  });
});

test("runAutoInstall auto-detects WSL & reachable SSH hosts, deduplicates loopback WSL, and respects dryRun & order", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-autoinst-"));
  try {
    const sshDir = path.join(tmpDir, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    fs.writeFileSync(
      path.join(sshDir, "config"),
      [
        "Host wsl",
        "  HostName 127.0.0.1",
        "  User dora",
        "Host gpu-a100",
        "  HostName 10.20.30.40",
        "  User ubuntu",
        "Host offline-box",
        "  HostName 10.99.99.99",
        "  User root",
      ].join("\n"),
      "utf8"
    );

    const cfgPath = path.join(tmpDir, "remote-sync.json");
    const dbPath = path.join(tmpDir, "cc-switch.db");
    const statePath = path.join(tmpDir, "state.db");
    const logPath = path.join(tmpDir, "sync.log");
    fs.writeFileSync(dbPath, ""); // existence marker for mocked syncRunner

    const fakeWslScanner = async () => ({
      installed: ["Ubuntu-22.04"],
      running: ["Ubuntu-22.04"],
      homes: [
        {
          distro: "Ubuntu-22.04",
          user: "dora",
          homeRoot: "\\\\wsl.localhost\\Ubuntu-22.04\\home\\dora",
          tools: ["claude", "codex"],
          fileCount: 12,
        },
      ],
    });

    const fakeProbe = async (cand) => {
      if (cand.alias === "wsl") {
        return {
          ok: true,
          probe: { hostname: os.hostname(), home: "/home/dora", isWsl: true, hasPython3: true, hasNode: true, tools: ["claude"] },
        };
      }
      if (cand.alias === "gpu-a100") {
        return {
          ok: true,
          probe: { hostname: "gpu-a100", home: "/home/ubuntu", isWsl: false, hasPython3: true, hasNode: false, tools: ["codex"] },
        };
      }
      return { ok: false, error: "Connection timed out", probe: null };
    };

    const callOrder = [];
    const fakeSync = async () => {
      callOrder.push("sync");
      return { ok: true, durationMs: 12, totalImported: 5, totalEnriched: 0, totalFilesScanned: 1 };
    };
    const fakeAutostart = () => {
      callOrder.push("autostart");
      return { installed: true, daemon: { running: true, pid: 9999 } };
    };

    // 1. Dry run touches nothing on disk
    const dry = await runAutoInstall({
      configPath: cfgPath,
      ccSwitchDbPath: dbPath,
      stateDbPath: statePath,
      logPath,
      sshDir,
      dryRun: true,
      wslScanner: fakeWslScanner,
      sshProbeRunner: fakeProbe,
      syncRunner: fakeSync,
      autostartInstaller: fakeAutostart,
    });
    assert.equal(fs.existsSync(cfgPath), false);
    assert.equal(callOrder.length, 0);
    assert.equal(dry.config.sources.length, 2); // wsl + gpu-a100 (loopback wsl & offline skipped)

    // 2. Real install adds wsl + gpu-a100, skips wsl SSH duplicate & offline, syncs BEFORE autostart
    const res = await runAutoInstall({
      configPath: cfgPath,
      ccSwitchDbPath: dbPath,
      stateDbPath: statePath,
      logPath,
      sshDir,
      wslScanner: fakeWslScanner,
      sshProbeRunner: fakeProbe,
      syncRunner: fakeSync,
      autostartInstaller: fakeAutostart,
    });
    assert.deepEqual(callOrder, ["sync", "autostart"]);
    assert.equal(fs.existsSync(cfgPath), true);
    const saved = loadConfig(cfgPath);
    assert.deepEqual(
      saved.sources.map((s) => `${s.id}:${s.type}:${s.enabled}`),
      ["wsl:wsl:true", "gpu-a100:ssh:true"]
    );
    const wslCand = res.ssh.candidates.find((c) => c.alias === "wsl");
    assert.equal(wslCand.action, "skipped_wsl_duplicate");
    const offlineCand = res.ssh.candidates.find((c) => c.alias === "offline-box");
    assert.equal(offlineCand.action, "skipped_unreachable");

    // 3. preferSshWsl disables wsl source & enables ssh-wsl cleanly, plus preserves custom dir source
    saveConfig(
      {
        version: 1,
        pollIntervalMs: 30000,
        providerLabelFormat: "{source} · {provider}",
        sources: [
          ...saved.sources,
          { id: "custom-dir", type: "dir", label: "Custom", path: tmpDir, enabled: true },
        ],
      },
      cfgPath
    );
    const resPreferSsh = await runAutoInstall({
      configPath: cfgPath,
      ccSwitchDbPath: dbPath,
      stateDbPath: statePath,
      logPath,
      sshDir,
      preferSshWsl: true,
      addUnreachable: true,
      wslScanner: fakeWslScanner,
      sshProbeRunner: fakeProbe,
      syncRunner: fakeSync,
      autostartInstaller: fakeAutostart,
    });
    assert.equal(resPreferSsh.wsl.action, "disabled_for_ssh");
    const saved2 = loadConfig(cfgPath);
    assert.deepEqual(
      saved2.sources.map((s) => `${s.id}:${s.enabled}`),
      ["wsl:false", "gpu-a100:true", "custom-dir:true", "ssh-wsl:true", "offline-box:false"]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("scanLocalWslEnvironment enumerates distros cleanly without throwing", async () => {
  const res = await scanLocalWslEnvironment({ includeStopped: false });
  assert.equal(Array.isArray(res.installed), true);
  assert.equal(Array.isArray(res.running), true);
  assert.equal(Array.isArray(res.homes), true);
});
