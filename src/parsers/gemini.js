"use strict";

const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_TOTAL } = require("../pricing");
const { nonNegInt, parseTimestampSec } = require("../tools");

/**
 * Gemini CLI session parser (`~/.gemini/tmp/<project>/chats/session-*.json[l]`).
 * Output merges `thoughts` into `output_tokens` (matching CC Switch `session_usage_gemini.rs`),
 * with `INPUT_TOKEN_SEMANTICS_TOTAL` since `tokens.input` includes cached tokens.
 */
function parseGeminiDocumentText(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Support JSONL record list (Gemini newer builds write JSONL checkpoints)
    const messages = [];
    let sessionId = null;
    for (const line of trimmed.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        const item = JSON.parse(s);
        if (!sessionId && typeof item.sessionId === "string") sessionId = item.sessionId;
        if (Array.isArray(item.messages)) messages.push(...item.messages);
        else if (item.type === "gemini") messages.push(item);
      } catch {
        /* ignore bad line */
      }
    }
    return messages.length > 0 ? { sessionId, messages } : null;
  }
}

function parseGeminiFile(fileDelta, ctx) {
  const doc = parseGeminiDocumentText(fileDelta.dataBuffer.toString("utf8"));
  if (!doc || !Array.isArray(doc.messages)) {
    return {
      records: [],
      enrichRecords: [],
      nextByteOffset: fileDelta.dataBuffer.length,
      nextLineOffset: 0,
      nextParserState: null,
    };
  }

  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(fileDelta.mtimeNs / 1e9)
      : Math.floor(Date.now() / 1000);
  const sessionId =
    typeof doc.sessionId === "string" && doc.sessionId.trim()
      ? doc.sessionId.trim()
      : null;

  const records = [];
  for (const msg of doc.messages) {
    if (!msg || typeof msg !== "object" || msg.type !== "gemini") continue;
    const t = msg.tokens;
    if (!t || typeof t !== "object") continue;

    const inputTokens = nonNegInt(t.input);
    const outputTokens = nonNegInt(t.output) + nonNegInt(t.thoughts);
    const cacheReadTokens = nonNegInt(t.cached);
    if (inputTokens + outputTokens + cacheReadTokens === 0) continue;

    const msgId =
      typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : "unknown";
    const model =
      typeof msg.model === "string" && msg.model.trim()
        ? msg.model.trim()
        : "unknown";
    const createdAt = parseTimestampSec(msg.timestamp, fileFallbackSec);

    records.push({
      requestId: `remote:${ctx.source.id}:gemini:gemini_session:${msgId}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        "Gemini",
        ctx.providerLabelFormat
      ),
      appType: "gemini",
      model,
      requestModel: model,
      pricingModel: model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens: 0,
      cacheCreation1hTokens: 0,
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
      inputTokenSemantics: INPUT_TOKEN_SEMANTICS_TOTAL,
    });
  }

  return {
    records,
    enrichRecords: [],
    nextByteOffset: fileDelta.dataBuffer.length,
    nextLineOffset: records.length,
    nextParserState: null,
  };
}

module.exports = {
  parseGeminiFile,
};
