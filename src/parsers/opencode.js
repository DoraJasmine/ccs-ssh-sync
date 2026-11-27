"use strict";

const { DatabaseSync } = require("node:sqlite");
const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_FRESH } = require("../pricing");
const { nonNegInt, parseTimestampMs, parseTimestampSec } = require("../tools");

function tableExists(db, name) {
  const row = db
    .prepare(
      `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?) AS ok`
    )
    .get(name);
  return Boolean(row?.ok);
}

function detectSchema(db) {
  const hasV2 =
    tableExists(db, "session_v2") && tableExists(db, "session_message");
  const hasV1 = tableExists(db, "session") && tableExists(db, "message");
  if (hasV2 && hasV1) return "mixed";
  if (hasV2) return "v2";
  if (hasV1) return "v1";
  return null;
}

function parseOpenCodeMessage(dataJson, msgType) {
  let value;
  try {
    value = JSON.parse(dataJson);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;

  if (!msgType && value.role !== "assistant") return null;
  if (!value.tokens || typeof value.tokens !== "object") return null;

  const isCompleted =
    msgType === "compaction"
      ? value.status === "completed" || value.status === "failed"
      : value.time?.completed != null;
  if (!isCompleted) return null;

  const t = value.tokens;
  const inputTokens = nonNegInt(t.input);
  const outputTokens = nonNegInt(t.output);
  const reasoningTokens = nonNegInt(t.reasoning);
  const cacheReadTokens = nonNegInt(t.cache?.read);
  const cacheWriteTokens = nonNegInt(t.cache?.write);
  if (
    inputTokens +
      outputTokens +
      reasoningTokens +
      cacheReadTokens +
      cacheWriteTokens ===
    0
  ) {
    return null;
  }

  let modelId = "unknown";
  if (typeof value.modelID === "string" && value.modelID.trim()) {
    modelId = value.modelID.trim();
  } else if (typeof value.model === "string" && value.model.trim()) {
    modelId = value.model.trim();
  } else if (typeof value.model?.id === "string" && value.model.id.trim()) {
    modelId = value.model.id.trim();
  }

  const providerRaw =
    typeof value.model?.providerID === "string" && value.model.providerID.trim()
      ? value.model.providerID.trim()
      : typeof value.providerID === "string" && value.providerID.trim()
        ? value.providerID.trim()
        : "";

  const createdMs = parseTimestampMs(value.time?.created);
  const streamedMs = parseTimestampMs(value.time?.streamed);
  const completedMs = parseTimestampMs(value.time?.completed);
  const endMs =
    streamedMs && createdMs && streamedMs > createdMs ? streamedMs : completedMs;
  const latencyMs =
    createdMs && endMs && endMs > createdMs
      ? Math.min(endMs - createdMs, 3600 * 1000)
      : 0;

  return {
    modelId,
    providerRaw,
    inputTokens,
    outputTokens: outputTokens + reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    createdMs,
    latencyMs,
  };
}

/**
 * Parse an OpenCode SQLite snapshot (`opencode.db` V1, V2, or mixed layout)
 * aligned with CC Switch `services/session_usage_opencode.rs`.
 */
function parseOpenCodeDbFile(snapshotPath, fileDelta, ctx) {
  const db = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    const schema = detectSchema(db);
    if (!schema) return [];

    let sql;
    if (schema === "v1") {
      sql = `SELECT id, session_id, data, NULL AS type, time_updated FROM message ORDER BY time_created`;
    } else if (schema === "v2") {
      sql = `SELECT id, session_id, data, type, time_updated FROM session_message WHERE type IN ('assistant', 'compaction') ORDER BY time_created`;
    } else {
      sql = `
        SELECT id, session_id, data, type FROM (
          SELECT id, session_id, data, type, time_updated, 0 AS layout_priority
          FROM session_message
          WHERE type IN ('assistant', 'compaction')
          UNION ALL
          SELECT id, session_id, data, NULL AS type, time_updated, 1 AS layout_priority
          FROM message
        ) ORDER BY time_updated DESC, layout_priority, id`;
    }

    const fileFallbackSec =
      fileDelta.mtimeNs > 0
        ? Math.floor(fileDelta.mtimeNs / 1e9)
        : Math.floor(Date.now() / 1000);
    const seenIds = new Set();
    const records = [];

    for (const row of db.prepare(sql).all()) {
      if (!row?.id || seenIds.has(row.id)) continue;
      seenIds.add(row.id);

      const parsed = parseOpenCodeMessage(row.data, row.type || null);
      if (!parsed) continue;

      const createdAt = parsed.createdMs
        ? Math.floor(parsed.createdMs / 1000)
        : fileFallbackSec;
      const provTag = parsed.providerRaw
        ? `OpenCode · ${parsed.providerRaw}`
        : "OpenCode";

      records.push({
        requestId: `remote:${ctx.source.id}:opencode:opencode:${row.id}`,
        sourceId: ctx.source.id,
        providerId: formatRemoteProviderId(
          ctx.source.label,
          provTag,
          ctx.providerLabelFormat
        ),
        appType: "opencode",
        model: parsed.modelId,
        requestModel: parsed.modelId,
        pricingModel: parsed.modelId,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        cacheCreationTokens: parsed.cacheWriteTokens,
        cacheCreation1hTokens: 0,
        latencyMs: parsed.latencyMs,
        firstTokenMs: null,
        durationMs: parsed.latencyMs > 0 ? parsed.latencyMs : null,
        statusCode: 200,
        errorMessage: null,
        sessionId: row.session_id ? String(row.session_id) : null,
        providerType: DATA_SOURCE_REMOTE,
        isStreaming: 1,
        costMultiplier: "1.0",
        createdAt,
        dataSource: DATA_SOURCE_REMOTE,
        inputTokenSemantics: INPUT_TOKEN_SEMANTICS_FRESH,
      });
    }

    return records;
  } finally {
    db.close();
  }
}

module.exports = {
  parseOpenCodeDbFile,
};
