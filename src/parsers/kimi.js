"use strict";

const crypto = require("crypto");
const path = require("path");
const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_FRESH } = require("../pricing");
const {
  nonNegInt,
  parseTimestampMs,
  parseTimestampSec,
  splitCompleteLines,
} = require("../tools");

function usageTupleKey(usage) {
  return [
    nonNegInt(usage?.inputOther),
    nonNegInt(usage?.output),
    nonNegInt(usage?.inputCacheRead),
    nonNegInt(usage?.inputCacheCreation),
  ].join(":");
}

function cleanKimiModel(rawModel) {
  if (!rawModel || typeof rawModel !== "string") return "unknown";
  const trimmed = rawModel.trim();
  if (!trimmed || trimmed === "agent-loop" || trimmed === "unknown") return "unknown";
  // Match CC Switch Kimi importer (`k3.1-pro` rather than `kimi-code/k3.1-pro` when namespaced).
  const idx = trimmed.indexOf("/");
  if (idx > 0 && trimmed.slice(0, idx).toLowerCase() === "kimi-code") {
    return trimmed.slice(idx + 1) || trimmed;
  }
  return trimmed;
}

/**
 * Kimi Code `wire.jsonl` parser (`step-usage-v2` parity with CC Switch `session_usage_kimi.rs`).
 * Re-reads changed wire.jsonl from offset 0 so `usage.record` -> `step.end` & request timing
 * across the wire file stay exact, while fast mtime+size cursors skip unchanged files.
 */
function parseKimiFile(fileDelta, ctx) {
  const { lines } = splitCompleteLines(fileDelta.dataBuffer);
  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(fileDelta.mtimeNs / 1e9)
      : Math.floor(Date.now() / 1000);

  const normalizedRel = fileDelta.relPath.replace(/\\/g, "/");
  // Expected shape: .../<workspace>/<session>/agents/<agent>/wire.jsonl
  const parts = normalizedRel.split("/");
  const agent = parts.length >= 2 ? parts[parts.length - 2] : "main";
  const session = parts.length >= 4 ? parts[parts.length - 4] : path.posix.basename(normalizedRel);
  const main = agent === "main";

  const usageModels = new Map();
  const requestsByMeta = new Map();
  let lastBoundModel = null;
  let lastStartedMs = null;
  const pending = [];

  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;
    if (typeof rec.agentId === "string" && rec.agentId !== agent) continue;

    if (rec.type === "profile.bind" && typeof rec.modelAlias === "string") {
      lastBoundModel = rec.modelAlias.trim() || lastBoundModel;
    }

    if (
      rec.type === "agent.switched" ||
      rec.type === "agent.turn.started" ||
      (rec.type === "context.append_loop_event" && rec.event?.type === "step.begin")
    ) {
      usageModels.clear();
      if (rec.type === "context.append_loop_event" && rec.event?.type === "step.begin") {
        lastStartedMs = parseTimestampMs(rec.time);
      }
      continue;
    }

    if (rec.type === "usage.record") {
      const m =
        typeof rec.model === "string" &&
        rec.model.trim() &&
        rec.model !== "agent-loop" &&
        rec.model !== "unknown"
          ? rec.model.trim()
          : null;
      const key = usageTupleKey(rec.usage);
      if (!usageModels.has(key)) usageModels.set(key, []);
      usageModels.get(key).push(m);
      const tMs = parseTimestampMs(rec.time);
      if (tMs) {
        requestsByMeta.set(key, {
          model: m,
          requestMs: lastStartedMs,
          endMs: tMs,
        });
      }
      continue;
    }

    const legacyMain =
      main &&
      (rec.type === "agent.message.appended" ||
        rec.type === "human.agent.message.appended");

    let meta;
    let usage;
    let firstTokenMs = null;
    let latencyMs = 0;

    if (legacyMain) {
      if (rec.message?.message?.role !== "assistant") continue;
      meta = rec.message?.meta || {};
      usage = meta.usage;
      if (!usage) continue;
    } else if (
      rec.type === "context.append_loop_event" &&
      rec.event?.type === "step.end"
    ) {
      const ev = rec.event;
      const modelMap = new Map(usageModels);
      usageModels.clear();
      usage = ev.usage;
      if (!usage) {
        continue;
      }
      const uKey = usageTupleKey(usage);
      const q = modelMap.get(uKey);
      const matchedModel = q && q.length > 0 ? q.shift() : null;
      const provider = main ? "agent-loop" : "subagent";
      meta = {
        messageId: ev.messageId,
        model: { provider, model: matchedModel || lastBoundModel || "unknown" },
      };

      const ft = nonNegInt(ev.llmFirstTokenLatencyMs);
      const streamMs = nonNegInt(ev.llmStreamDurationMs);
      const serverMs = nonNegInt(ev.llmServerLatencyMs);
      const reqInfo = requestsByMeta.get(uKey);
      if (ft > 0) firstTokenMs = ft;
      if (streamMs > 0 || ft > 0) {
        latencyMs = ft + streamMs;
      } else if (serverMs > 0) {
        latencyMs = serverMs;
      } else if (reqInfo?.requestMs && reqInfo?.endMs && reqInfo.endMs >= reqInfo.requestMs) {
        latencyMs = reqInfo.endMs - reqInfo.requestMs;
      }
    } else {
      continue;
    }

    const createdMs = parseTimestampMs(rec.time);
    const createdAt = createdMs ? Math.floor(createdMs / 1000) : fileFallbackSec;

    const inputTokens = nonNegInt(usage.inputOther);
    const outputTokens = nonNegInt(usage.output);
    const cacheReadTokens = nonNegInt(usage.inputCacheRead);
    const cacheCreationTokens = nonNegInt(usage.inputCacheCreation);
    if (
      inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0
    ) {
      continue;
    }

    const identity =
      typeof meta.messageId === "string" && meta.messageId.trim()
        ? meta.messageId.trim()
        : crypto.createHash("sha256").update(JSON.stringify(rec)).digest("hex");
    const wireProvider =
      typeof meta.model?.provider === "string" && meta.model.provider.trim()
        ? meta.model.provider.trim()
        : "unknown";
    const nativeId = `kimi:${wireProvider}:${identity}`;
    const rawModel =
      meta.model?.model || meta.model?.name || lastBoundModel || "unknown";
    const model = cleanKimiModel(rawModel);

    pending.push({
      requestId: `remote:${ctx.source.id}:kimi:${nativeId}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        "Kimi",
        ctx.providerLabelFormat
      ),
      appType: "kimi",
      model,
      requestModel: String(rawModel || model),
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
      sessionId: session,
      providerType: DATA_SOURCE_REMOTE,
      isStreaming: 1,
      costMultiplier: "1.0",
      createdAt,
      dataSource: DATA_SOURCE_REMOTE,
      inputTokenSemantics: INPUT_TOKEN_SEMANTICS_FRESH,
    });
  }

  return {
    records: pending,
    enrichRecords: [],
    nextByteOffset: fileDelta.dataBuffer.length,
    nextLineOffset: lines.length,
    nextParserState: "step-usage-v2",
  };
}

module.exports = {
  parseKimiFile,
};
