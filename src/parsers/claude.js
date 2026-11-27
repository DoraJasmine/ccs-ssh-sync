"use strict";

const crypto = require("crypto");
const path = require("path");
const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_FRESH } = require("../pricing");
const { nonNegInt, parseTimestampSec, splitCompleteLines } = require("../tools");

/**
 * Incremental Claude Code JSONL parser (`~/.claude/projects/.../*.jsonl`).
 * Preserves stream updates across ticks (via `enrichRecords`) and separates
 * 1h ephemeral cache creation tokens for 1.6x cache-write pricing parity.
 */
function parseClaudeFile(fileDelta, ctx) {
  const { lines, consumedBytes } = splitCompleteLines(fileDelta.dataBuffer);
  if (lines.length === 0 && fileDelta.dataBuffer.length > 0) {
    return {
      records: [],
      enrichRecords: [],
      nextByteOffset: fileDelta.baseOffset,
      nextLineOffset: fileDelta.cursor?.lineOffset || 0,
      nextParserState: fileDelta.cursor?.parserState || null,
    };
  }

  let prevState = {};
  if (fileDelta.mode === "delta" && fileDelta.cursor?.parserState) {
    try {
      prevState = JSON.parse(fileDelta.cursor.parserState);
    } catch {
      prevState = {};
    }
  }
  const seenKeys =
    prevState.seen && typeof prevState.seen === "object" ? { ...prevState.seen } : {};

  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(fileDelta.mtimeNs / 1e9)
      : Math.floor(Date.now() / 1000);
  const pathSessionFallback = path.posix.basename(
    fileDelta.relPath.replace(/\\/g, "/"),
    ".jsonl"
  );

  // Coalesce multiple stream chunks for the same message within this delta.
  const entries = new Map();
  let lineNo = fileDelta.mode === "delta" ? fileDelta.cursor?.lineOffset || 0 : 0;

  for (const line of lines) {
    lineNo += 1;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (obj.type !== "assistant") continue;
    const msg = obj.message;
    if (!msg || typeof msg !== "object") continue;
    const usage = msg.usage;
    if (!usage || typeof usage !== "object") continue;

    const model = String(msg.model || "").trim();
    if (!model || model === "<synthetic>") continue;

    const inputTokens = nonNegInt(usage.input_tokens);
    const outputTokens = nonNegInt(usage.output_tokens);
    const cacheReadTokens = nonNegInt(usage.cache_read_input_tokens);
    const cacheCreationTokens = nonNegInt(usage.cache_creation_input_tokens);
    const cacheCreation1hTokens = nonNegInt(
      usage.cache_creation?.ephemeral_1h_input_tokens
    );

    if (
      inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0
    ) {
      continue;
    }

    const msgId = typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : null;
    const reqIdField =
      typeof obj.requestId === "string" && obj.requestId.trim()
        ? obj.requestId.trim()
        : null;
    const dedupIdentity =
      msgId && reqIdField
        ? `${msgId}:${reqIdField}`
        : msgId ||
          reqIdField ||
          crypto
            .createHash("sha256")
            .update(`${fileDelta.relPath}:${lineNo}:${line}`)
            .digest("hex")
            .slice(0, 32);

    const hasStop = typeof msg.stop_reason === "string" && msg.stop_reason.length > 0;
    const score = (hasStop ? 1e12 : 0) + outputTokens;

    const existing = entries.get(dedupIdentity);
    if (existing && existing.score > score) continue;

    const createdAt = parseTimestampSec(obj.timestamp, fileFallbackSec);
    const sessionId =
      typeof obj.sessionId === "string" && obj.sessionId.trim()
        ? obj.sessionId.trim()
        : pathSessionFallback;

    entries.set(dedupIdentity, {
      score,
      dedupIdentity,
      requestId: `remote:${ctx.source.id}:claude:${dedupIdentity}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        "Claude",
        ctx.providerLabelFormat
      ),
      appType: "claude",
      model,
      requestModel: model,
      pricingModel: model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      cacheCreation1hTokens,
      latencyMs: 0,
      firstTokenMs: null,
      durationMs: null,
      statusCode: 200,
      errorMessage: null,
      sessionId,
      providerType: DATA_SOURCE_REMOTE,
      isStreaming: 1,
      costMultiplier: "1.0",
      createdAt,
      dataSource: DATA_SOURCE_REMOTE,
      inputTokenSemantics: INPUT_TOKEN_SEMANTICS_FRESH,
    });
  }

  const records = [];
  const enrichRecords = [];
  for (const rec of entries.values()) {
    const prevScore = seenKeys[rec.dedupIdentity];
    if (prevScore == null) {
      records.push(rec);
      seenKeys[rec.dedupIdentity] = rec.score;
    } else if (rec.score > prevScore) {
      enrichRecords.push(rec);
      seenKeys[rec.dedupIdentity] = rec.score;
    }
  }

  // Bound in-cursor `seen` map to the newest ~600 keys from this session file;
  // older entries remain safely deduplicated in `state-store`'s `synced_requests`.
  const allKeys = Object.keys(seenKeys);
  const trimmedSeen =
    allKeys.length > 600
      ? Object.fromEntries(allKeys.slice(-600).map((k) => [k, seenKeys[k]]))
      : seenKeys;

  return {
    records,
    enrichRecords,
    nextByteOffset: fileDelta.baseOffset + consumedBytes,
    nextLineOffset: lineNo,
    nextParserState: JSON.stringify({ seen: trimmedSeen }),
  };
}

module.exports = {
  parseClaudeFile,
};
