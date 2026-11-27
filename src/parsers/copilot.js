"use strict";

const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_FRESH } = require("../pricing");
const {
  nonNegInt,
  parseTimestampMs,
  parseTimestampSec,
  splitCompleteLines,
} = require("../tools");

/**
 * GitHub Copilot CLI (`~/.copilot/session-state/<session>/events.jsonl`) parser.
 * Aligned with CC Switch `services/session_usage_copilot.rs`.
 */
function parseCopilotFile(fileDelta, ctx) {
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
  let selectedModel = prevState.selectedModel || null;

  const norm = fileDelta.relPath.replace(/\\/g, "/");
  const parts = norm.split("/");
  const sessionId = parts.length >= 2 ? parts[parts.length - 2] : "unknown";
  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(fileDelta.mtimeNs / 1e9)
      : Math.floor(Date.now() / 1000);

  const records = [];
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== "object") continue;

    if (ev.type === "session.start" || ev.type === "session.resume") {
      if (typeof ev.data?.selectedModel === "string") {
        selectedModel = ev.data.selectedModel;
      }
      continue;
    }
    if (ev.type === "session.model_change") {
      if (typeof ev.data?.newModel === "string") {
        selectedModel = ev.data.newModel;
      }
      continue;
    }
    if (ev.type !== "session.usage_record") continue;

    const usage = ev.data?.usage;
    if (!usage || typeof usage !== "object") continue;

    const details = Array.isArray(usage.copilotUsage?.tokenDetails)
      ? usage.copilotUsage.tokenDetails
      : [];
    const detailOf = (kind) => {
      const hit = details.find((d) => d && d.tokenType === kind);
      return hit && hit.tokenCount != null ? nonNegInt(hit.tokenCount) : null;
    };

    const cacheReadTokens = detailOf("cache_read") ?? nonNegInt(usage.cacheReadTokens);
    const cacheCreationTokens =
      detailOf("cache_write") ?? nonNegInt(usage.cacheWriteTokens);
    const inputTokens =
      detailOf("input") ??
      Math.max(
        0,
        nonNegInt(usage.inputTokens) - cacheReadTokens - cacheCreationTokens
      );
    const outputTokens = detailOf("output") ?? nonNegInt(usage.outputTokens);
    if (
      inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0
    ) {
      continue;
    }

    const model =
      typeof usage.model === "string" && usage.model.trim()
        ? usage.model.trim()
        : "unknown";
    const identity =
      typeof ev.id === "string" && ev.id.trim()
        ? ev.id.trim()
        : usage.accounting?.sequence != null
          ? `seq${usage.accounting.sequence}`
          : null;
    if (!identity) continue;

    const createdAt = parseTimestampSec(ev.timestamp, fileFallbackSec);
    const latencyMs = nonNegInt(usage.duration);
    const ttftRaw = Number(usage.timeToFirstTokenMs);
    const firstTokenMs =
      Number.isFinite(ttftRaw) && ttftRaw > 0 ? Math.round(ttftRaw) : null;

    let provTag = "Copilot";
    if (selectedModel && selectedModel.includes("/")) {
      const card = selectedModel.split("/")[0].trim();
      if (card) provTag = `Copilot · ${card}`;
    }

    records.push({
      requestId: `remote:${ctx.source.id}:copilot:copilot:${sessionId}:${identity}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        provTag,
        ctx.providerLabelFormat
      ),
      appType: "copilot",
      model,
      requestModel: model,
      pricingModel: model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      cacheCreation1hTokens: 0,
      latencyMs,
      firstTokenMs,
      durationMs: latencyMs > 0 ? latencyMs : null,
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

  return {
    records,
    enrichRecords: [],
    nextByteOffset: fileDelta.baseOffset + consumedBytes,
    nextLineOffset: (fileDelta.cursor?.lineOffset || 0) + lines.length,
    nextParserState: JSON.stringify({ selectedModel }),
  };
}

module.exports = {
  parseCopilotFile,
};
