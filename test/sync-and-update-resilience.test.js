"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const { saveConfig } = require("../src/config");
const { CcSwitchDb } = require("../src/ccswitch-db");
const { runSyncPass } = require("../src/sync-engine");
const { StateStore } = require("../src/state-store");

function createMockCcSwitchDb(dbPath, userVersion = 28) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA user_version = ${userVersion};
    CREATE TABLE providers (id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (id, app_type));
    CREATE TABLE model_pricing (
      model_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      input_cost_per_million TEXT NOT NULL,
      output_cost_per_million TEXT NOT NULL,
      cache_read_cost_per_million TEXT NOT NULL DEFAULT '0',
      cache_creation_cost_per_million TEXT NOT NULL DEFAULT '0'
    );
    CREATE TABLE proxy_request_logs (
      request_id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      app_type TEXT NOT NULL,
      model TEXT NOT NULL,
      request_model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      input_cost_usd TEXT NOT NULL DEFAULT '0',
      output_cost_usd TEXT NOT NULL DEFAULT '0',
      cache_read_cost_usd TEXT NOT NULL DEFAULT '0',
      cache_creation_cost_usd TEXT NOT NULL DEFAULT '0',
      total_cost_usd TEXT NOT NULL DEFAULT '0',
      latency_ms INTEGER NOT NULL DEFAULT 0,
      first_token_ms INTEGER,
      duration_ms INTEGER,
      status_code INTEGER NOT NULL,
      error_message TEXT,
      session_id TEXT,
      provider_type TEXT,
      is_streaming INTEGER NOT NULL DEFAULT 0,
      cost_multiplier TEXT NOT NULL DEFAULT '1.0',
      created_at INTEGER NOT NULL,
      data_source TEXT NOT NULL DEFAULT 'proxy',
      pricing_model TEXT,
      input_token_semantics INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE usage_daily_rollups (
      date TEXT NOT NULL,
      app_type TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL,
      request_model TEXT NOT NULL DEFAULT '',
      pricing_model TEXT NOT NULL DEFAULT '',
      request_count INTEGER NOT NULL DEFAULT 0,
      success_count INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      total_cost_usd TEXT NOT NULL DEFAULT '0',
      avg_latency_ms INTEGER NOT NULL DEFAULT 0,
      input_token_semantics INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, app_type, provider_id, model, request_model, pricing_model)
    );
  `);
  db.prepare(`INSERT INTO model_pricing VALUES ('gpt-6.2-sol', 'GPT 6.2 Sol', '1.75', '14', '0.175', '0')`).run();
  db.prepare(`INSERT INTO model_pricing VALUES ('claude-sonnet-4-6-20260217', 'Sonnet 4.6', '3', '15', '0.30', '3.75')`).run();
  // Existing Windows local Codex usage row that must remain untouched
  db.prepare(
    `INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, input_tokens, output_tokens, total_cost_usd, latency_ms, status_code, created_at, data_source, input_token_semantics)
     VALUES ('codex_session:local-1', '_codex_session', 'codex', 'gpt-6.2-sol', 100, 10, '0.001', 100, 200, 1795000000, 'codex_session', 1)`
  ).run();
  db.close();
}

function seedToolHome(homeDir) {
  const codexDir = path.join(homeDir, ".codex", "sessions", "2026", "11", "27");
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, "rollout-2026-11-27-11111111-1111-1111-1111-111111111111.jsonl"),
    [
      JSON.stringify({ timestamp: "2026-11-27T05:00:00Z", type: "session_meta", payload: { id: "codex-wsl-s1" } }),
      JSON.stringify({ timestamp: "2026-11-27T05:00:01Z", type: "turn_context", payload: { model: "gpt-6.2-sol" } }),
      JSON.stringify({
        timestamp: "2026-11-27T05:00:05Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 },
          },
        },
      }),
    ].join("\n") + "\n"
  );

  const claudeDir = path.join(homeDir, ".claude", "projects", "demo");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, "sess-1.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-27T05:05:00Z",
      sessionId: "sess-1",
      requestId: "r-1",
      message: {
        id: "m-1",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
      },
    }) + "\n"
  );
}

test("end-to-end dir sync, schema upgrade survival, prune tombstone safety, reset safety, and SSH agent parity", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-e2e-"));
  try {
    const dbPath = path.join(tmpRoot, "cc-switch.db");
    const statePath = path.join(tmpRoot, "remote-sync-state.db");
    const cfgPath = path.join(tmpRoot, "remote-sync.json");
    const logPath = path.join(tmpRoot, "remote-sync.log");
    const wslHome = path.join(tmpRoot, "fake-wsl-home");
    const sshHome = path.join(tmpRoot, "fake-ssh-home");

    createMockCcSwitchDb(dbPath, 28);
    seedToolHome(wslHome);
    seedToolHome(sshHome);

    saveConfig(
      {
        version: 1,
        pollIntervalMs: 30000,
        sources: [
          { id: "wsl-mock", type: "dir", label: "WSL", path: wslHome, enabled: true },
          { id: "gpu-mock", type: "ssh", label: "GPU-01", host: "gpu01.internal", enabled: true },
        ],
      },
      cfgPath
    );

    // Execute real ssh-probe.js inside sshHome to verify SSH protocol framing end-to-end
    const fakeSshRunner = async (_bin, _args, stdinScript) => {
      const match = stdinScript.match(/__CCS_REQ_B64__'\n([^\n]+)\n__CCS_REQ_B64__/);
      assert.ok(match, "SSH script must carry req payload");
      const reqJson = Buffer.from(match[1], "base64").toString("utf8");
      const probeReqFile = path.join(tmpRoot, "ssh-probe-req.json");
      fs.writeFileSync(probeReqFile, reqJson, "utf8");
      const stdout = execFileSync(
        process.execPath,
        [path.resolve(__dirname, "../src/sources/ssh-probe.js"), probeReqFile],
        {
          env: { ...process.env, USERPROFILE: sshHome, HOME: sshHome },
          encoding: "utf8",
        }
      );
      return { stdout, stderr: "" };
    };

    const r1 = await runSyncPass({
      configPath: cfgPath,
      ccSwitchDbPath: dbPath,
      stateDbPath: statePath,
      logPath,
      sshRunner: fakeSshRunner,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.totalImported, 4);

    // Steady-state second run skips everything
    const r2 = await runSyncPass({
      configPath: cfgPath,
      ccSwitchDbPath: dbPath,
      stateDbPath: statePath,
      logPath,
      sshRunner: fakeSshRunner,
    });
    assert.equal(r2.totalImported, 0);
    assert.equal(r2.sources[0].changedFiles, 0);
    assert.equal(r2.sources[1].changedFiles, 0);

    // Simulate CC Switch future schema upgrade (v28 -> v31) adding new columns + rollup pruning
    const upgradeDb = new DatabaseSync(dbPath);
    upgradeDb.exec(`
      PRAGMA user_version = 31;
      ALTER TABLE proxy_request_logs ADD COLUMN future_flag INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE proxy_request_logs ADD COLUMN future_tag TEXT;
      DELETE FROM proxy_request_logs WHERE app_type = 'claude' AND data_source = 'remote_sync';
      INSERT INTO usage_daily_rollups (date, app_type, provider_id, model, request_count, success_count, input_tokens, output_tokens, total_cost_usd, input_token_semantics)
      VALUES ('2026-10-01', 'claude', 'WSL · Claude', 'claude-sonnet-4-6', 1, 1, 10, 20, '0.0003', 2);
      -- Also simulate CC Switch native reset_codex_usage: must NOT remove WSL · Codex or GPU-01 · Codex
      DELETE FROM proxy_request_logs WHERE data_source = 'codex_session';
    `);
    upgradeDb.close();

    // Append a new Claude message in fake WSL; pruned message must NOT re-import (tombstone check)
    fs.appendFileSync(
      path.join(wslHome, ".claude", "projects", "demo", "sess-1.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-27T05:10:00Z",
        sessionId: "sess-1",
        requestId: "r-2",
        message: {
          id: "m-2",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 50, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }) + "\n"
    );

    const r3 = await runSyncPass({
      configPath: cfgPath,
      ccSwitchDbPath: dbPath,
      stateDbPath: statePath,
      logPath,
      sshRunner: fakeSshRunner,
    });
    assert.equal(r3.dbUserVersion, 31);
    assert.equal(r3.totalImported, 1); // ONLY m-2, never re-importing pruned m-1!

    // Simulate user wiping cc-switch.db completely -> plugin auto-reconciles and re-backfills all 5 rows
    fs.unlinkSync(dbPath);
    createMockCcSwitchDb(dbPath, 31);
    const r4 = await runSyncPass({
      configPath: cfgPath,
      ccSwitchDbPath: dbPath,
      stateDbPath: statePath,
      logPath,
      sshRunner: fakeSshRunner,
    });
    assert.equal(r4.dbResetDetected, true);
    assert.equal(r4.totalImported, 5);

    // Verify reset removes ONLY remote_sync rows while preserving local Windows rows
    const cc = new CcSwitchDb(dbPath);
    const backup = cc.createSafetyBackup(path.join(tmpRoot, "backups"));
    assert.equal(fs.existsSync(backup), true);
    const del = cc.resetRemoteUsage();
    assert.equal(del.deletedLogs, 5);
    const remaining = cc.db.prepare(`SELECT COUNT(*) AS c FROM proxy_request_logs`).get().c;
    assert.equal(remaining, 1); // codex_session:local-1 preserved!
    cc.close();

    const st = new StateStore(statePath);
    st.clearAll();
    assert.equal(st.getSyncedCount(), 0);
    st.close();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
