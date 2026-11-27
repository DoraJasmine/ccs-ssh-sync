"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { DatabaseSync } = require("node:sqlite");

const { decompressZstdFrames, scanZstdFrames } = require("../src/zstd-frames");
const { parseChangedFile } = require("../src/parsers");
const { INPUT_TOKEN_SEMANTICS_TOTAL } = require("../src/pricing");

const CTX = {
  source: { id: "wsl", label: "WSL", type: "wsl" },
  providerLabelFormat: "{source} · {provider}",
};

test("zstd-frames decodes concatenated multi-frame streams and defers truncated tail", () => {
  const f1 = zlib.zstdCompressSync(Buffer.from('{"type":"session"}\n'));
  const f2 = zlib.zstdCompressSync(
    Buffer.from('{"type":"assistant/message","seq":1}\n')
  );
  const partialTail = f2.subarray(0, Math.max(5, Math.floor(f2.length / 2)));
  const combined = Buffer.concat([f1, f2, partialTail]);

  const scan = scanZstdFrames(combined);
  assert.equal(scan.frames.length, 2);
  assert.equal(scan.incompleteStart, f1.length + f2.length);

  const dec1 = decompressZstdFrames(combined, 0);
  assert.equal(dec1.frameCount, 2);
  assert.equal(dec1.hasIncompleteTail, true);
  assert.equal(dec1.nextOffset, f1.length + f2.length);
  assert.equal(
    dec1.data.toString("utf8"),
    '{"type":"session"}\n{"type":"assistant/message","seq":1}\n'
  );

  // Once the 3rd frame completes, incremental resume from dec1.nextOffset reads only frame 3
  const f3 = zlib.zstdCompressSync(Buffer.from('{"type":"step/start"}\n'));
  const completed = Buffer.concat([f1, f2, f3]);
  const dec2 = decompressZstdFrames(completed, dec1.nextOffset);
  assert.equal(dec2.frameCount, 1);
  assert.equal(dec2.hasIncompleteTail, false);
  assert.equal(dec2.data.toString("utf8"), '{"type":"step/start"}\n');
});

test("Claude parser handles incremental deltas and stream-update enrichment", () => {
  const chunk1 = Buffer.from(
    [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-27T01:00:00Z",
        sessionId: "sess-c1",
        requestId: "req-1",
        message: {
          id: "msg-1",
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: 100,
            output_tokens: 12,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 0,
          },
        },
      }),
      '{"type":"assistant","partial":true', // incomplete line without newline
    ].join("\n"),
    "utf8"
  );

  const p1 = parseChangedFile(
    {
      tool: "claude",
      relPath: "Ubuntu-22.04/dora/.claude/projects/p/sess-c1.jsonl",
      absPath: "fake",
      mode: "full",
      baseOffset: 0,
      mtimeNs: 1795780000000000000,
      dataBuffer: chunk1,
      cursor: null,
    },
    CTX
  );
  assert.equal(p1.records.length, 1);
  assert.equal(p1.records[0].providerId, "WSL · Claude");
  assert.equal(p1.records[0].outputTokens, 12);

  // Next tick finishes partial line AND appends final stop_reason for msg-1
  const chunk2 = Buffer.from(
    [
      '{"type":"assistant","partial":true', // won't match valid message
      "",
    ].join("") +
      "\n" +
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-27T01:00:02Z",
        sessionId: "sess-c1",
        requestId: "req-1",
        message: {
          id: "msg-1",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          usage: {
            input_tokens: 100,
            output_tokens: 245,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 200,
            cache_creation: { ephemeral_1h_input_tokens: 200 },
          },
        },
      }) +
      "\n",
    "utf8"
  );

  const p2 = parseChangedFile(
    {
      tool: "claude",
      relPath: "Ubuntu-22.04/dora/.claude/projects/p/sess-c1.jsonl",
      absPath: "fake",
      mode: "delta",
      baseOffset: p1.nextByteOffset,
      mtimeNs: 1795780005000000000,
      dataBuffer: chunk2,
      cursor: {
        lineOffset: p1.nextLineOffset,
        parserState: p1.nextParserState,
      },
    },
    CTX
  );
  assert.equal(p2.records.length, 0);
  assert.equal(p2.enrichRecords.length, 1);
  assert.equal(p2.enrichRecords[0].outputTokens, 245);
  assert.equal(p2.enrichRecords[0].cacheCreation1hTokens, 200);
});

test("Codex parser suppresses duplicate snapshots, supports compressed zst, and captures token_usage_record", () => {
  const lines = [
    JSON.stringify({
      timestamp: "2026-11-27T02:00:00.000Z",
      type: "session_meta",
      payload: { id: "thread-abc", timestamp: "2026-11-27T02:00:00.000Z" },
    }),
    JSON.stringify({
      timestamp: "2026-11-27T02:00:01.000Z",
      type: "turn_context",
      payload: { model: "openai/gpt-6.2-sol-2026-11-01" },
    }),
    JSON.stringify({
      timestamp: "2026-11-27T02:00:05.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: { limit_id: "codex" },
        info: {
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 },
        },
      },
    }),
    // Exact duplicate heartbeat snapshot -> must be ignored
    JSON.stringify({
      timestamp: "2026-11-27T02:00:06.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: { limit_id: "codex" },
        info: {
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 },
        },
      },
    }),
    // Remote compaction token_usage_record followed by zeroed last_token_usage
    JSON.stringify({
      timestamp: "2026-11-27T02:00:10.000Z",
      type: "event_msg",
      payload: {
        type: "token_usage_record",
        response_id: "resp_compact_1",
        usage: { input_tokens: 300, cached_input_tokens: 0, output_tokens: 20 },
      },
    }),
    JSON.stringify({
      timestamp: "2026-11-27T02:00:10.500Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
        },
      },
    }),
  ].join("\n") + "\n";

  const zstBuf = zlib.zstdCompressSync(Buffer.from(lines, "utf8"));
  const res = parseChangedFile(
    {
      tool: "codex",
      relPath: "Ubuntu-22.04/dora/.codex/archived_sessions/rollout-thread-abc.jsonl.zst",
      absPath: "fake",
      mode: "full",
      baseOffset: 0,
      mtimeNs: 1795780000000000000,
      dataBuffer: zstBuf,
      cursor: null,
    },
    CTX
  );
  assert.equal(res.records.length, 2);
  assert.equal(res.records[0].model, "gpt-6.2-sol");
  assert.equal(res.records[0].providerId, "WSL · Codex");
  assert.equal(res.records[0].inputTokenSemantics, INPUT_TOKEN_SEMANTICS_TOTAL);
  assert.equal(res.records[0].inputTokens, 1000);
  assert.equal(res.records[1].requestId.endsWith("resp:resp_compact_1"), true);
  assert.equal(res.records[1].inputTokens, 300);
});

test("Kimi, DSH, OMP, Agy, Gemini, Copilot, CodeBuddy, ZCode, and OpenCode parsers match CC Switch semantics", () => {
  // 1. Kimi
  const kimiWire = [
    JSON.stringify({ type: "usage.record", agentId: "main", model: "kimi-code/k3.1-pro", usage: { inputOther: 100, output: 20, inputCacheRead: 500, inputCacheCreation: 0 }, time: 1795000001000 }),
    JSON.stringify({ type: "context.append_loop_event", agentId: "main", time: 1795000002000, event: { type: "step.end", messageId: "m1", usage: { inputOther: 100, output: 20, inputCacheRead: 500, inputCacheCreation: 0 }, llmFirstTokenLatencyMs: 300, llmStreamDurationMs: 700 } }),
  ].join("\n") + "\n";
  const kr = parseChangedFile(
    { tool: "kimi", relPath: "wsl/dora/.kimi-code/sessions/wd_1/s1/agents/main/wire.jsonl", mode: "full", baseOffset: 0, mtimeNs: 0, dataBuffer: Buffer.from(kimiWire) },
    CTX
  );
  assert.equal(kr.records.length, 1);
  assert.equal(kr.records[0].model, "k3.1-pro");
  assert.equal(kr.records[0].latencyMs, 1000);
  assert.equal(kr.records[0].firstTokenMs, 300);

  // 2. DSH zstd multi-frame
  const dshF1 = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: "step/start", time: 1795000000000, data: { turn: 1, step: 1 } }) + "\n"));
  const dshF2 = zlib.zstdCompressSync(Buffer.from(JSON.stringify({
    type: "assistant/message",
    time: 1795000005000,
    data: {
      turn: 1,
      step: 1,
      stream: [{ time0: 1795000001200 }],
      message: { id: "dsh-msg-1", source: { provider: "deepseek-account", model: "global:deepseek-v4.1-flash" } },
      usage: { inputTokens: 200, outputTokens: 80, cacheReadTokens: 1000, cacheWriteTokens: 0 },
    },
  }) + "\n"));
  const dr = parseChangedFile(
    { tool: "dsh", relPath: "wsl/dora/.dsh/sessions/proj/sess-1/session.v4.jsonl.zstd", mode: "full", baseOffset: 0, mtimeNs: 0, dataBuffer: Buffer.concat([dshF1, dshF2]) },
    CTX
  );
  assert.equal(dr.records.length, 1);
  assert.equal(dr.records[0].providerId, "WSL · DSH Account");
  assert.equal(dr.records[0].pricingModel, "deepseek-v4.1-flash");
  assert.equal(dr.records[0].latencyMs, 5000);
  assert.equal(dr.records[0].firstTokenMs, 1200);

  // 3. OMP
  const ompText = [
    JSON.stringify({ type: "title", title: "Session Title" }),
    JSON.stringify({ type: "session", id: "omp-s1", timestamp: "2026-11-27T01:00:00Z" }),
    JSON.stringify({
      type: "message",
      id: "e1",
      timestamp: "2026-11-27T01:00:05Z",
      message: {
        role: "assistant",
        provider: "openai-codex",
        model: "gpt-6.2-sol",
        duration: 1234,
        usage: {
          input: 50,
          output: 10,
          cacheRead: 200,
          cacheWrite: 0,
          cost: { input: 0.001, output: 0.002, cacheRead: 0.0003, cacheWrite: 0, total: 0.0033 },
        },
      },
    }),
  ].join("\n") + "\n";
  const or = parseChangedFile(
    { tool: "omp", relPath: "wsl/dora/.omp/agent/sessions/p/s.jsonl", mode: "full", baseOffset: 0, mtimeNs: 0, dataBuffer: Buffer.from(ompText) },
    CTX
  );
  assert.equal(or.records.length, 1);
  assert.equal(or.records[0].providerId, "WSL · OMP · openai-codex");
  assert.equal(or.records[0].latencyMs, 1234);
  assert.equal(or.records[0].reportedCosts?.totalCostUsd, "0.003300");

  // 4. Agy
  const agyText = JSON.stringify({
    step_index: 4,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    model: "Gemini 4 Hydrogen (High)",
    input_tokens: 500,
    output_tokens: 100,
    cache_read_tokens: 2000,
    created_at: "2026-11-27T03:00:00Z",
  }) + "\n";
  const ar = parseChangedFile(
    { tool: "agy", relPath: "wsl/dora/.gemini/antigravity-cli/brain/agy-sess/.system_generated/logs/transcript_full.jsonl", mode: "full", baseOffset: 0, mtimeNs: 0, dataBuffer: Buffer.from(agyText) },
    CTX
  );
  assert.equal(ar.records.length, 1);
  assert.equal(ar.records[0].model, "gemini-4-hydrogen-high");
  assert.equal(ar.records[0].sessionId, "agy-sess");

  // 5. Gemini
  const gemText = JSON.stringify({
    sessionId: "gem-1",
    messages: [
      { id: "gm1", type: "gemini", model: "gemini-3.8-flash", timestamp: "2026-11-27T03:00:00Z", tokens: { input: 1000, output: 100, thoughts: 50, cached: 600 } },
    ],
  });
  const gr = parseChangedFile(
    { tool: "gemini", relPath: "wsl/dora/.gemini/tmp/h/chats/session-1.json", mode: "full", baseOffset: 0, mtimeNs: 0, dataBuffer: Buffer.from(gemText) },
    CTX
  );
  assert.equal(gr.records.length, 1);
  assert.equal(gr.records[0].outputTokens, 150);
  assert.equal(gr.records[0].inputTokenSemantics, INPUT_TOKEN_SEMANTICS_TOTAL);

  // 6. Copilot
  const copText = [
    JSON.stringify({ type: "session.start", data: { selectedModel: "card-1/gpt-6-luna" } }),
    JSON.stringify({
      type: "session.usage_record",
      id: "ev-1",
      timestamp: "2026-11-27T03:00:00Z",
      data: {
        usage: {
          model: "gpt-6-luna",
          duration: 400,
          timeToFirstTokenMs: 120,
          inputTokens: 1000,
          outputTokens: 50,
          cacheReadTokens: 800,
          copilotUsage: {
            tokenDetails: [
              { tokenType: "input", tokenCount: 200 },
              { tokenType: "output", tokenCount: 50 },
              { tokenType: "cache_read", tokenCount: 800 },
            ],
          },
        },
      },
    }),
  ].join("\n") + "\n";
  const cop = parseChangedFile(
    { tool: "copilot", relPath: "wsl/dora/.copilot/session-state/cop-s1/events.jsonl", mode: "full", baseOffset: 0, mtimeNs: 0, dataBuffer: Buffer.from(copText) },
    CTX
  );
  assert.equal(cop.records.length, 1);
  assert.equal(cop.records[0].providerId, "WSL · Copilot · card-1");
  assert.equal(cop.records[0].inputTokens, 200);

  // 7. CodeBuddy
  const cbText = JSON.stringify({
    type: "message",
    role: "assistant",
    sessionId: "cb-s1",
    timestamp: 1795000000000,
    providerData: {
      messageId: "m1",
      stepSeq: 1,
      requestModelId: "custom-local:deepseek-v4.1-flash",
      rawUsage: { prompt_tokens: 1000, completion_tokens: 80, prompt_cache_hit_tokens: 700, prompt_cache_write_tokens: 100 },
    },
  }) + "\n";
  const cbr = parseChangedFile(
    { tool: "codebuddy", relPath: "wsl/dora/.codebuddy/projects/p/cb-s1.jsonl", mode: "full", baseOffset: 0, mtimeNs: 0, dataBuffer: Buffer.from(cbText) },
    CTX
  );
  assert.equal(cbr.records.length, 1);
  assert.equal(cbr.records[0].model, "deepseek-v4.1-flash");
  assert.equal(cbr.records[0].inputTokens, 200);

  // 8. ZCode & OpenCode SQLite snapshots
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-test-sql-"));
  try {
    const zPath = path.join(tmpDir, "zcode.db");
    const zdb = new DatabaseSync(zPath);
    zdb.exec(`CREATE TABLE model_usage (id TEXT PRIMARY KEY, provider_id TEXT, model_id TEXT, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, status TEXT, started_at INTEGER, session_id TEXT);`);
    zdb.prepare(`INSERT INTO model_usage VALUES ('z1', 'account:plan', 'glm-5.3-flash', 1000, 100, 0, 800, 50, 500, 90, 'completed', 1795000000000, 'zs1')`).run();
    zdb.prepare(`INSERT INTO model_usage VALUES ('z2', 'account:plan', 'glm-5.3-flash', 500, 0, 0, 0, 0, null, null, 'running', 1795000005000, 'zs1')`).run();
    zdb.close();
    const zr = parseChangedFile(
      { tool: "zcode", scanMode: "sqlite", relPath: "zcode/db.sqlite", mtimeNs: 0, stageSnapshot: () => ({ snapshotPath: zPath, cleanup: () => {} }) },
      CTX
    );
    assert.equal(zr.records.length, 1);
    assert.equal(zr.records[0].inputTokens, 150);
    assert.equal(zr.records[0].providerId, "WSL · ZCode · account:plan");

    const oPath = path.join(tmpDir, "opencode.db");
    const odb = new DatabaseSync(oPath);
    odb.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER); CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);`);
    odb.prepare(`INSERT INTO session_v2 VALUES ('os1', 1795000005000)`).run();
    odb.prepare(`INSERT INTO session_message VALUES ('om1', 'os1', 'assistant', ?, 1795000000000, 1795000005000)`).run(
      JSON.stringify({
        model: { id: "k3.1-pro", providerID: "kimi-code" },
        tokens: { input: 300, output: 40, reasoning: 10, cache: { read: 600, write: 0 } },
        time: { created: 1795000000000, streamed: 1795000002500, completed: 1795000004000 },
      })
    );
    odb.close();
    const opr = parseChangedFile(
      { tool: "opencode", scanMode: "sqlite", relPath: "opencode/opencode.db", mtimeNs: 0, stageSnapshot: () => ({ snapshotPath: oPath, cleanup: () => {} }) },
      CTX
    );
    assert.equal(opr.records.length, 1);
    assert.equal(opr.records[0].outputTokens, 50);
    assert.equal(opr.records[0].latencyMs, 2500);
    assert.equal(opr.records[0].providerId, "WSL · OpenCode · kimi-code");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function pbVarint(v) {
  let n = BigInt(v);
  const out = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    out.push(b);
  } while (n > 0n);
  return Buffer.from(out);
}

function pbTag(fieldNo, wireType) {
  return pbVarint((BigInt(fieldNo) << 3n) | BigInt(wireType));
}

function pbBytes(fieldNo, buf) {
  return Buffer.concat([pbTag(fieldNo, 2), pbVarint(buf.length), buf]);
}

function pbStr(fieldNo, s) {
  return pbBytes(fieldNo, Buffer.from(s, "utf8"));
}

function pbInt(fieldNo, v) {
  return Buffer.concat([pbTag(fieldNo, 0), pbVarint(v)]);
}

function pbDuration(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return Buffer.concat([
    sec ? pbInt(1, sec) : Buffer.alloc(0),
    nanos ? pbInt(2, nanos) : Buffer.alloc(0),
  ]);
}

function buildAgyNativeConvDb(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  const insStep = db.prepare(`INSERT OR REPLACE INTO steps (idx, step_type, metadata) VALUES (?, 15, ?)`);
  const insGen = db.prepare(`INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)`);
  for (const r of rows) {
    insStep.run(r.stepIndex, pbBytes(20, r.genIdx === 0 ? Buffer.alloc(0) : pbInt(3, r.genIdx)));
    const inner = Buffer.concat([
      pbBytes(11, pbDuration(r.ttftMs)),
      pbBytes(12, pbDuration(r.streamMs)),
      r.display ? pbStr(19, r.display) : Buffer.alloc(0),
      r.modelId ? pbStr(21, r.modelId) : Buffer.alloc(0),
    ]);
    insGen.run(r.genIdx, pbBytes(1, inner));
  }
  db.close();
}

test("Agy native DB protobuf, Kimi RequestIndex, and Claude timing chains match CC Switch", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-test-enrich-"));
  try {
    // 1. Antigravity companion conversations/<sid>.db resolves unknown + orchestrator aliases + latency/ttft
    const convDbPath = path.join(tmpDir, "agy-native.db");
    buildAgyNativeConvDb(convDbPath, [
      { stepIndex: 10, genIdx: 0, ttftMs: 1450, streamMs: 3550, display: "Gemini 4 Neon (XHigh)", modelId: "" },
      { stepIndex: 11, genIdx: 1, ttftMs: 900, streamMs: 2100, display: "Orchestrator", modelId: "gemini-4-hydrogen-high" },
    ]);
    const agyTranscript = [
      JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", status: "DONE", model: "unknown", input_tokens: 400, output_tokens: 120, cache_read_tokens: 1000, created_at: "2026-11-27T04:00:00Z" }),
      JSON.stringify({ step_index: 11, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-pro-orchestrator-g1-pro", input_tokens: 300, output_tokens: 80, cache_read_tokens: 0, created_at: "2026-11-27T04:01:00Z" }),
    ].join("\n") + "\n";

    const ar1 = parseChangedFile(
      {
        tool: "agy",
        relPath: "wsl/dora/.gemini/antigravity/brain/sess-agy-nat/.system_generated/logs/transcript_full.jsonl",
        mode: "full",
        baseOffset: 0,
        mtimeNs: 0,
        nativeSig: "100:200:0:0",
        dataBuffer: Buffer.from(agyTranscript),
        stageNativeSnapshot: () => ({ snapshotPath: convDbPath, cleanup: () => {} }),
      },
      CTX
    );
    assert.equal(ar1.records.length, 2);
    assert.equal(ar1.records[0].model, "gemini-4-neon-xhigh");
    assert.equal(ar1.records[0].latencyMs, 5000);
    assert.equal(ar1.records[0].firstTokenMs, 1450);
    assert.equal(ar1.records[1].model, "gemini-4-hydrogen-high");
    assert.equal(ar1.records[1].latencyMs, 3000);
    assert.equal(ar1.records[1].firstTokenMs, 900);

    // Subsequent native DB update (transcript untouched, delta dataBuffer empty) emits enrichRecords
    buildAgyNativeConvDb(convDbPath, [
      { stepIndex: 10, genIdx: 0, ttftMs: 1450, streamMs: 4550, display: "Gemini 4 Neon (XHigh)", modelId: "" },
    ]);
    const ar2 = parseChangedFile(
      {
        tool: "agy",
        relPath: "wsl/dora/.gemini/antigravity/brain/sess-agy-nat/.system_generated/logs/transcript_full.jsonl",
        mode: "delta",
        baseOffset: agyTranscript.length,
        mtimeNs: 0,
        nativeSig: "200:200:0:0",
        dataBuffer: Buffer.alloc(0),
        cursor: { lineOffset: 2, parserState: ar1.nextParserState },
        stageNativeSnapshot: () => ({ snapshotPath: convDbPath, cleanup: () => {} }),
      },
      CTX
    );
    assert.equal(ar2.records.length, 0);
    assert.equal(ar2.enrichRecords.length, 1);
    assert.equal(ar2.enrichRecords[0].latencyMs, 6000);

    // 2. Kimi RequestIndex (agent-loop agents/main/wire.jsonl: step.begin -> llm.request -> content.part -> step.end)
    const kimiWire2 = [
      JSON.stringify({ type: "context.append_loop_event", agentId: "main", time: 1795000000000, event: { type: "step.begin", uuid: "st-1", turnId: "t1", step: 1, messageId: "km-1" } }),
      JSON.stringify({ type: "llm.request", agentId: "main", time: 1795000000100, turnStep: "t1.1", model: "kimi-code/k3-256k" }),
      JSON.stringify({ type: "context.append_loop_event", agentId: "main", time: 1795000004100, event: { type: "content.part", stepUuid: "st-1", partType: "text" } }),
      JSON.stringify({ type: "context.append_loop_event", agentId: "main", time: 1795000004100, event: { type: "step.end", uuid: "st-1", messageId: "km-1", llmFirstTokenLatencyMs: 1200, llmStreamDurationMs: 2800, usage: { inputOther: 500, output: 120, inputCacheRead: 2000, inputCacheCreation: 0 } } }),
    ].join("\n") + "\n";
    const kr = parseChangedFile(
      {
        tool: "kimi",
        relPath: "wsl/dora/.kimi/sessions/w1/s1/agents/main/wire.jsonl",
        mode: "full",
        baseOffset: 0,
        mtimeNs: 0,
        dataBuffer: Buffer.from(kimiWire2),
      },
      CTX
    );
    assert.equal(kr.records.length, 1);
    assert.equal(kr.records[0].model, "k3-256k");
    assert.equal(kr.records[0].latencyMs, 4000);
    assert.equal(kr.records[0].firstTokenMs, 1200);

    // 3. Claude parent chain + thinkingDurationMs timing estimation
    const claudeLines = [
      JSON.stringify({ type: "user", uuid: "u-1", timestamp: "2026-11-27T04:00:00.000Z", sessionId: "cs-1" }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-1",
        parentUuid: "u-1",
        timestamp: "2026-11-27T04:00:03.200Z",
        thinkingDurationMs: 1200,
        sessionId: "cs-1",
        requestId: "req-c1",
        message: {
          id: "msg-c1",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "ok" }],
          usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
    ].join("\n") + "\n";
    const cr = parseChangedFile(
      {
        tool: "claude",
        relPath: "wsl/dora/.claude/projects/p/cs-1.jsonl",
        mode: "full",
        baseOffset: 0,
        mtimeNs: 0,
        dataBuffer: Buffer.from(claudeLines),
        cursor: null,
      },
      CTX
    );
    assert.equal(cr.records.length, 1);
    assert.equal(cr.records[0].latencyMs, 3200);
    assert.equal(cr.records[0].firstTokenMs, 2000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
