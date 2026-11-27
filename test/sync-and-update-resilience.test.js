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

test("Retroactive parser upgrade and depth-6 workflow discovery enrich existing remote_sync rows", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-upgrade-test-"));
  try {
    const dbPath = path.join(tmpRoot, "cc-switch.db");
    const statePath = path.join(tmpRoot, "remote-sync-state.db");
    const cfgPath = path.join(tmpRoot, "remote-sync.json");
    const logPath = path.join(tmpRoot, "sync.log");
    const homeDir = path.join(tmpRoot, "linux-home");
    createMockCcSwitchDb(dbPath, 28);

    // Seed: (1) Agy transcript + conversations/<sid>.db
    const agySid = "11111111-2222-3333-4444-555555555555";
    const agyLogDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", agySid, ".system_generated", "logs");
    const agyConvDir = path.join(homeDir, ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(agyLogDir, { recursive: true });
    fs.mkdirSync(agyConvDir, { recursive: true });
    const agyTranscriptPath = path.join(agyLogDir, "transcript_full.jsonl");
    const agyContent =
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "unknown",
        input_tokens: 400,
        output_tokens: 90,
        cache_read_tokens: 1000,
        created_at: "2026-11-27T06:00:00Z",
      }) + "\n";
    fs.writeFileSync(agyTranscriptPath, agyContent, "utf8");

    const convDb = new DatabaseSync(path.join(agyConvDir, `${agySid}.db`));
    convDb.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);`);
    const pbVarint = (v) => {
      let n = BigInt(v);
      const out = [];
      do { let b = Number(n & 0x7fn); n >>= 7n; if (n > 0n) b |= 0x80; out.push(b); } while (n > 0n);
      return Buffer.from(out);
    };
    const pbTag = (f, w) => pbVarint((BigInt(f) << 3n) | BigInt(w));
    const pbBytes = (f, b) => Buffer.concat([pbTag(f, 2), pbVarint(b.length), b]);
    const pbDur = (ms) => {
      const s = Math.floor(ms / 1000);
      const ns = (ms % 1000) * 1_000_000;
      return Buffer.concat([
        s ? Buffer.concat([pbTag(1, 0), pbVarint(s)]) : Buffer.alloc(0),
        ns ? Buffer.concat([pbTag(2, 0), pbVarint(ns)]) : Buffer.alloc(0),
      ]);
    };
    // step idx=1, step_type=15 -> field 20 -> field 3 = varint 2 (genIdx=2)
    const stepMeta = pbBytes(20, Buffer.concat([pbTag(3, 0), pbVarint(2)]));
    // gen idx=2 -> field 1 -> { f11=Duration(1500ms), f12=Duration(2500ms), f19="Gemini 4 Neon (High)" }
    const inner = Buffer.concat([
      pbBytes(11, pbDur(1500)),
      pbBytes(12, pbDur(2500)),
      pbBytes(19, Buffer.from("Gemini 4 Neon (High)", "utf8")),
    ]);
    convDb.prepare(`INSERT INTO steps VALUES (1, 15, ?)`).run(stepMeta);
    convDb.prepare(`INSERT INTO gen_metadata VALUES (2, ?)`).run(pbBytes(1, inner));
    convDb.close();

    // Seed: (2) Depth-6 Claude subagent workflow JSONL
    const wfDir = path.join(homeDir, ".claude", "projects", "proj-a", "sess-root", "subagents", "workflows", "wf_1");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(
      path.join(wfDir, "agent-wf.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-27T06:01:00Z",
        sessionId: "sess-root",
        requestId: "req-wf1",
        message: {
          id: "msg-wf1",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }) + "\n"
    );

    // Pre-seed old v0.1.0 cursor (no `steps` in parserState), old tombstone, and old un-enriched proxy_request_logs row!
    const stStats = fs.statSync(agyTranscriptPath, { bigint: true });
    const oldReqId = `remote:dev:agy:agy:${agySid}:1`;
    const seedCc = new DatabaseSync(dbPath);
    seedCc.prepare(
      `INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, request_model, input_tokens, output_tokens, cache_read_tokens, total_cost_usd, latency_ms, first_token_ms, status_code, created_at, data_source, input_token_semantics)
       VALUES (?, 'DEV · Antigravity', 'agy', 'unknown', 'unknown', 400, 90, 1000, '0', 0, NULL, 200, 1795759200, 'remote_sync', 2)`
    ).run(oldReqId);
    seedCc.close();

    const preState = new StateStore(statePath);
    try {
      preState.recordSyncedRequests([{ requestId: oldReqId, sourceId: "dev", appType: "agy", createdAt: 1795759200 }]);
      preState.upsertCursorsBatch("dev", [
        {
          relPath: `dir/.gemini/antigravity-cli/brain/${agySid}/.system_generated/logs/transcript_full.jsonl`,
          absPath: agyTranscriptPath,
          lastModifiedNs: stStats.mtimeNs.toString(),
          fileSize: Number(stStats.size),
          byteOffset: Buffer.byteLength(agyContent),
          lineOffset: 1,
          parserState: null,
        },
      ]);
    } finally {
      preState.close();
    }

    saveConfig(
      {
        sources: [{ id: "dev", type: "dir", label: "DEV", enabled: true, path: homeDir }],
      },
      cfgPath
    );

    const res = await runSyncPass({
      configPath: cfgPath,
      ccSwitchDbPath: dbPath,
      stateDbPath: statePath,
      logPath,
    });
    assert.equal(res.ok, true);
    assert.equal(res.sources[0].enriched >= 1, true);
    assert.equal(res.totalImported, 1); // ONLY depth-6 claude subagent inserted; agy step was enriched in-place!

    const checkDb = new DatabaseSync(dbPath);
    const updated = checkDb.prepare(`SELECT model, latency_ms, first_token_ms FROM proxy_request_logs WHERE request_id = ?`).get(oldReqId);
    const agyCount = checkDb.prepare(`SELECT COUNT(*) AS c FROM proxy_request_logs WHERE request_id = ?`).get(oldReqId).c;
    const wfRow = checkDb.prepare(`SELECT model FROM proxy_request_logs WHERE request_id = 'remote:dev:claude:msg-wf1:req-wf1'`).get();
    checkDb.close();

    assert.equal(agyCount, 1);
    assert.equal(updated.model, "gemini-4-neon-high");
    assert.equal(updated.latency_ms, 4000);
    assert.equal(updated.first_token_ms, 1500);
    assert.equal(wfRow.model, "claude-sonnet-4-6");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
