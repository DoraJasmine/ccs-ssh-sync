"use strict";

const path = require("path");
const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_FRESH } = require("../pricing");
const { nonNegInt, parseTimestampSec, splitCompleteLines } = require("../tools");

function stripCustomPrefix(model) {
  const s = String(model || "").trim();
  const idx = s.indexOf(":");
  if (idx > 0 && s.slice(0, idx).startsWith("custom-")) {
    const rest = s.slice(idx + 1).trim();
    if (rest) return rest;
  }
  return s;
}

function extractCodebuddyTokens(providerData) {
  if (!providerData || typeof providerData !== "object") return null;

  const raw = providerData.rawUsage;
  if (raw && typeof raw === "object") {
    const prompt = nonNegInt(raw.prompt_tokens);
    const cacheRead = Math.max(
      nonNegInt(raw.prompt_cache_hit_tokens),
      nonNegInt(raw.cache_read_input_tokens),
      nonNegInt(raw.cached_tokens),
      nonNegInt(raw.prompt_tokens_details?.cached_tokens)
    );
    const cacheWrite = Math.max(
      nonNegInt(raw.prompt_cache_write_tokens),
      nonNegInt(raw.cache_creation_input_tokens)
    );
    return {
      inputTokens: Math.max(0, prompt - cacheRead - cacheWrite),
      outputTokens: nonNegInt(raw.completion_tokens),
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheWrite,
    };
  }

  const usage = providerData.usage;
  if (!usage || typeof usage !== "object") return null;
  const prompt = nonNegInt(usage.inputTokens);
  let cacheRead = 0;
  if (Array.isArray(usage.inputTokensDetails)) {
    for (const d of usage.inputTokensDetails) {
      cacheRead += nonNegInt(d?.cached_tokens);
    }
  }
  return {
    inputTokens: Math.max(0, prompt - cacheRead),
    outputTokens: nonNegInt(usage.outputTokens),
    cacheReadTokens: cacheRead,
    cacheCreationTokens: 0,
  };
}

/**
 * CodeBuddy JSONL parser (`~/.codebuddy/projects/<proj>/<session>.jsonl` & `.../subagents/*.jsonl`).
 */
function parseCodebuddyFile(fileDelta, ctx) {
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

  const norm = fileDelta.relPath.replace(/\\/g, "/");
  const subMatch = norm.match(/\/([^/]+)\/subagents\/[^/]+\.jsonl$/);
  const parentSession = subMatch ? subMatch[1] : null;
  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(fileDelta.mtimeNs / 1e9)
      : Math.floor(Date.now() / 1000);

  const records = [];
  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;

    const isAssistantMsg = rec.type === "message" && rec.role === "assistant";
    const isFuncCall = rec.type === "function_call";
    if (!isAssistantMsg && !isFuncCall) continue;

    const pd = rec.providerData;
    const tokens = extractCodebuddyTokens(pd);
    if (!tokens) continue;
    if (
      tokens.inputTokens +
        tokens.outputTokens +
        tokens.cacheReadTokens +
        tokens.cacheCreationTokens ===
      0
    ) {
      continue;
    }

    const session =
      typeof rec.sessionId === "string" && rec.sessionId.trim()
        ? rec.sessionId.trim()
        : path.posix.basename(norm, ".jsonl");
    const msgId =
      typeof pd.messageId === "string" && pd.messageId.trim()
        ? pd.messageId.trim()
        : null;
    const stepSeq = pd.stepSeq != null ? String(pd.stepSeq) : null;
    const nativeId =
      msgId && stepSeq != null
        ? `codebuddy:${session}:${msgId}:${stepSeq}`
        : typeof rec.id === "string" && rec.id.trim()
          ? `codebuddy:${session}:${rec.id.trim()}`
          : null;
    if (!nativeId) continue;

    const rawModel = pd.requestModelId || pd.model || "unknown";
    const model = stripCustomPrefix(rawModel) || "unknown";
    const createdAt = parseTimestampSec(rec.timestamp, fileFallbackSec);

    records.push({
      requestId: `remote:${ctx.source.id}:codebuddy:${nativeId}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        "CodeBuddy",
        ctx.providerLabelFormat
      ),
      appType: "codebuddy",
      model,
      requestModel: model,
      pricingModel: model,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      cacheReadTokens: tokens.cacheReadTokens,
      cacheCreationTokens: tokens.cacheCreationTokens,
      cacheCreation1hTokens: 0,
      latencyMs: 0,
      firstTokenMs: null,
      durationMs: null,
      statusCode: 200,
      errorMessage: null,
      sessionId: parentSession || session,
      providerType: DATA_SOURCE_REMOTE,
      isStreaming: 1,
      costMultiplier: "1.0",
      createdAt,
      dataSource: DATA_SOURCE_REMOTE,
      inputTokenSemantics: INPUT_TOKEN_SEMANTICS_FRESH,
    });
  }

  return {
    records,
    enrichRecords: [],
    nextByteOffset: fileDelta.baseOffset + consumedBytes,
    nextLineOffset: (fileDelta.cursor?.lineOffset || 0) + lines.length,
    nextParserState: null,
  };
}

module.exports = {
  parseCodebuddyFile,
};
