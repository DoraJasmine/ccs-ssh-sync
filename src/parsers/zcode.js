"use strict";

const { DatabaseSync } = require("node:sqlite");
const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_FRESH } = require("../pricing");
const { nonNegInt, parseTimestampSec } = require("../tools");

function mapStatusCode(status) {
  if (status === "error") return 500;
  if (status === "cancelled") return 499;
  return 200;
}

function formatZcodeError(row) {
  if (row.status === "completed") return null;
  if (row.error_message && String(row.error_message).trim()) {
    return String(row.error_message).trim();
  }
  const t = row.error_type ? String(row.error_type).trim() : "";
  const c = row.error_code ? String(row.error_code).trim() : "";
  if (t && c) return `${t} (${c})`;
  return t || c || null;
}

/**
 * Parse a ZCode SQLite database file snapshot (copied safely with -wal/-shm).
 * Matches CC Switch `services/session_usage_zcode.rs`:
 * ZCode `input_tokens` is total input (includes cache_read + cache_creation),
 * so we convert to fresh input for CC Switch (`INPUT_TOKEN_SEMANTICS_FRESH = 2`).
 */
function parseZcodeDbFile(snapshotPath, fileDelta, ctx) {
  const db = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    const tableExists = db
      .prepare(
        `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_usage') AS ok`
      )
      .get();
    if (!tableExists?.ok) return [];

    const cols = new Set(
      db
        .prepare(`PRAGMA table_info(model_usage)`)
        .all()
        .map((c) => c.name)
    );

    const errTypeExpr = cols.has("error_type") ? "error_type" : "NULL AS error_type";
    const errCodeExpr = cols.has("error_code") ? "error_code" : "NULL AS error_code";
    const errMsgExpr = cols.has("error_message")
      ? "error_message"
      : "NULL AS error_message";

    const rows = db
      .prepare(
        `SELECT id, provider_id, model_id,
                COALESCE(input_tokens, 0) AS input_tokens,
                COALESCE(output_tokens, 0) AS output_tokens,
                COALESCE(reasoning_tokens, 0) AS reasoning_tokens,
                COALESCE(cache_read_input_tokens, 0) AS cache_read_tokens,
                COALESCE(cache_creation_input_tokens, 0) AS cache_creation_tokens,
                duration_ms, time_to_first_token_ms,
                COALESCE(status, 'completed') AS status,
                started_at, session_id,
                ${errTypeExpr}, ${errCodeExpr}, ${errMsgExpr}
         FROM model_usage
         WHERE status IS NULL OR status != 'running'`
      )
      .all();

    const fileFallbackSec =
      fileDelta.mtimeNs > 0
        ? Math.floor(fileDelta.mtimeNs / 1e9)
        : Math.floor(Date.now() / 1000);
    const records = [];

    for (const row of rows) {
      const iTotal = nonNegInt(row.input_tokens);
      const oTokens = nonNegInt(row.output_tokens);
      const rTokens = nonNegInt(row.reasoning_tokens);
      const crTokens = nonNegInt(row.cache_read_tokens);
      const ccTokens = nonNegInt(row.cache_creation_tokens);

      if (
        row.status !== "error" &&
        iTotal + oTokens + rTokens + crTokens + ccTokens === 0
      ) {
        continue;
      }

      const freshInput = Math.max(0, iTotal - crTokens - ccTokens);
      const modelId =
        row.model_id && String(row.model_id).trim()
          ? String(row.model_id).trim()
          : "unknown";
      const createdAt = parseTimestampSec(row.started_at, fileFallbackSec);
      const provRaw =
        row.provider_id && String(row.provider_id).trim()
          ? String(row.provider_id).trim()
          : "";
      const provLabel = provRaw ? `ZCode · ${provRaw}` : "ZCode";

      records.push({
        requestId: `remote:${ctx.source.id}:zcode:zcode_session:${row.id}`,
        sourceId: ctx.source.id,
        providerId: formatRemoteProviderId(
          ctx.source.label,
          provLabel,
          ctx.providerLabelFormat
        ),
        appType: "zcode",
        model: modelId,
        requestModel: modelId,
        pricingModel: modelId,
        inputTokens: freshInput,
        outputTokens: oTokens,
        cacheReadTokens: crTokens,
        cacheCreationTokens: ccTokens,
        cacheCreation1hTokens: 0,
        latencyMs: row.duration_ms != null ? nonNegInt(row.duration_ms) : 0,
        firstTokenMs:
          row.time_to_first_token_ms != null
            ? nonNegInt(row.time_to_first_token_ms)
            : null,
        durationMs: row.duration_ms != null ? nonNegInt(row.duration_ms) : null,
        statusCode: mapStatusCode(row.status),
        errorMessage: formatZcodeError(row),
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
  parseZcodeDbFile,
};
