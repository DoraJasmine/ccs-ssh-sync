"use strict";

const crypto = require("crypto");
const path = require("path");
const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_FRESH } = require("../pricing");
const {
  nonNegInt,
  parseTimestampMs,
  splitCompleteLines,
} = require("../tools");

const MAX_PLAUSIBLE_LATENCY_MS = 3_600_000;

function usageTupleKey(usage) {
  return [
    nonNegInt(usage?.inputOther),
    nonNegInt(usage?.output),
    nonNegInt(usage?.inputCacheRead),
    nonNegInt(usage?.inputCacheCreation),
  ].join(":");
}

function validModelName(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "agent-loop" || trimmed === "unknown") return null;
  return trimmed;
}

function cleanKimiModel(rawModel) {
  const v = validModelName(rawModel);
  if (!v) return "unknown";
  const idx = v.indexOf("/");
  if (idx > 0 && v.slice(0, idx).toLowerCase() === "kimi-code") {
    return v.slice(idx + 1) || v;
  }
  return v;
}

function parseKimiDurationMs(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > MAX_PLAUSIBLE_LATENCY_MS) return null;
  return Math.round(n);
}

function parseKimiTimestampMs(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return parseTimestampMs(val);
  const ms = n < 1e12 ? n * 1000 : n;
  return Math.floor(ms);
}

function estLatencyMs(startMs, endMs) {
  if (startMs == null || endMs == null) return null;
  const diff = endMs - startMs;
  if (diff < 100 || diff > MAX_PLAUSIBLE_LATENCY_MS) return null;
  return Math.round(diff);
}

function completedMs(started, latency, committed) {
  return Math.min(started + latency, committed);
}

/**
 * Kimi Code `wire.jsonl` parser aligned 1:1 with CC Switch `kimi_session.rs` (`RequestIndex`)
 * and `session_usage_kimi.rs` (`step-usage-v2`):
 * - Resolves `agent-loop` synthetic models via `llm.request` + `step.end` + `usage.record`
 * - Computes `latency_ms` & `first_token_ms` excluding tool execution idle windows
 * - Dates batch-committed turns accurately via `completedMs(started, latency, committed)`
 */
function parseKimiFile(fileDelta, ctx) {
  const { lines } = splitCompleteLines(fileDelta.dataBuffer);
  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(Number(fileDelta.mtimeNs) / 1e9)
      : Math.floor(Date.now() / 1000);

  const normalizedRel = fileDelta.relPath.replace(/\\/g, "/");
  const parts = normalizedRel.split("/");
  const agent = parts.length >= 2 ? parts[parts.length - 2] : "main";
  const session =
    parts.length >= 4 ? parts[parts.length - 4] : path.posix.basename(normalizedRel);
  const main = agent === "main";
  const ownAgent = main ? "main" : agent;

  // Port of RequestIndex from src-tauri/src/kimi_session.rs
  let activeStep = null;
  const msgIndex = new Map();
  const usageModels = new Map();
  const pending = [];

  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;
    if (typeof rec.agentId === "string" && rec.agentId !== ownAgent) continue;

    // 1. Track RequestIndex observations
    if (rec.type === "agent.switched" || rec.type === "agent.turn.started") {
      activeStep = null;
      usageModels.clear();
    } else if (rec.type === "llm.request") {
      if (!rec.kind || rec.kind === "loop") {
        if (activeStep) {
          const expected = activeStep.turnStep;
          const actual = typeof rec.turnStep === "string" ? rec.turnStep : null;
          if (!expected || !actual || expected === actual) {
            activeStep.model = validModelName(rec.model);
            activeStep.requestMs = parseKimiTimestampMs(rec.time);
            activeStep.responseMs = null;
            activeStep.hasTools = false;
          }
        }
      }
    } else if (rec.type === "context.append_loop_event") {
      const ev = rec.event || {};
      if (ev.type === "step.begin") {
        usageModels.clear();
        activeStep = ev.uuid
          ? {
              uuid: String(ev.uuid),
              turnStep:
                typeof ev.turnId === "string" && ev.step != null
                  ? `${ev.turnId}.${ev.step}`
                  : null,
              model: null,
              requestMs: null,
              responseMs: null,
              hasTools: false,
            }
          : null;
      } else if (ev.type === "content.part" || ev.type === "tool.call") {
        if (activeStep && ev.stepUuid === activeStep.uuid) {
          if (ev.type === "tool.call") {
            activeStep.hasTools = true;
          } else {
            const t = parseKimiTimestampMs(rec.time);
            if (t != null && (activeStep.responseMs == null || t > activeStep.responseMs)) {
              activeStep.responseMs = t;
            }
          }
        }
      } else if (ev.type === "step.end") {
        const matchesStep = !activeStep || ev.uuid === activeStep.uuid;
        if (matchesStep) {
          const finishedStep = activeStep || {};
          activeStep = null;
          const msgId = typeof ev.messageId === "string" && ev.messageId ? ev.messageId : null;
          if (msgId) {
            const ftMs = parseKimiDurationMs(ev.llmFirstTokenLatencyMs);
            const streamMs = parseKimiDurationMs(ev.llmStreamDurationMs);
            const nativeLatency =
              ftMs != null && streamMs != null
                ? estLatencyMs(0, ftMs + streamMs)
                : null;
            const endMs =
              finishedStep.responseMs ??
              (!finishedStep.hasTools ? parseKimiTimestampMs(rec.time) : null);
            const latencyMs =
              nativeLatency ??
              estLatencyMs(finishedStep.requestMs, endMs) ??
              0;

            const prevInfo = msgIndex.get(msgId) || {
              model: null,
              latencyMs: 0,
              firstTokenMs: null,
              requestMs: null,
            };
            prevInfo.model = finishedStep.model || prevInfo.model;
            prevInfo.requestMs = finishedStep.requestMs || prevInfo.requestMs;
            if (latencyMs > 0) {
              prevInfo.latencyMs = latencyMs;
              prevInfo.firstTokenMs =
                (ftMs != null && ftMs <= latencyMs ? ftMs : null) ??
                (prevInfo.firstTokenMs != null && prevInfo.firstTokenMs <= latencyMs
                  ? prevInfo.firstTokenMs
                  : null);
            }
            msgIndex.set(msgId, prevInfo);
          }
        }
      }
    }

    // 2. Capture usage.record model queue
    if (rec.type === "usage.record") {
      const m = validModelName(rec.model);
      const key = usageTupleKey(rec.usage);
      if (!usageModels.has(key)) usageModels.set(key, []);
      usageModels.get(key).push(m);
      continue;
    }

    // 3. Emit committed usage from legacy projections or step.end
    const legacyMain =
      main &&
      (rec.type === "agent.message.appended" ||
        rec.type === "human.agent.message.appended");

    let meta;
    let usage;
    if (legacyMain) {
      if (rec.message?.message?.role !== "assistant") continue;
      meta = rec.message?.meta || {};
      usage = meta.usage;
      if (!usage) continue;
    } else if (
      rec.type === "context.append_loop_event" &&
      rec.event?.type === "step.end"
    ) {
      const stepModels = new Map(usageModels);
      usageModels.clear();
      usage = rec.event.usage;
      if (!usage) continue;
      const q = stepModels.get(usageTupleKey(usage));
      const matchedModel = q && q.length > 0 ? q.shift() : null;
      const provider = main ? "agent-loop" : "subagent";
      meta = {
        messageId: rec.event.messageId,
        model: { provider, model: matchedModel },
      };
    } else {
      continue;
    }

    const committedMs = parseKimiTimestampMs(rec.time);
    const inputTokens = nonNegInt(usage.inputOther);
    const outputTokens = nonNegInt(usage.output);
    const cacheReadTokens = nonNegInt(usage.inputCacheRead);
    const cacheCreationTokens = nonNegInt(usage.inputCacheCreation);
    if (
      inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0
    ) {
      continue;
    }

    const msgIdStr =
      typeof meta.messageId === "string" && meta.messageId.trim()
        ? meta.messageId.trim()
        : null;
    const identity =
      msgIdStr ||
      crypto.createHash("sha256").update(JSON.stringify(rec)).digest("hex");
    const wireProvider =
      typeof meta.model?.provider === "string" && meta.model.provider.trim()
        ? meta.model.provider.trim()
        : "unknown";
    const nativeId = `kimi:${wireProvider}:${identity}`;

    pending.push({
      nativeId,
      msgIdStr,
      metaModel: validModelName(meta.model?.model),
      usage,
      committedMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
    });
  }

  let prevState = {};
  if (
    !fileDelta.enrichExisting &&
    fileDelta.cursor?.parserState &&
    fileDelta.cursor.parserState.startsWith("{")
  ) {
    try {
      prevState = JSON.parse(fileDelta.cursor.parserState);
    } catch {
      prevState = {};
    }
  }
  const seenFps =
    prevState.seen && typeof prevState.seen === "object" ? { ...prevState.seen } : {};

  const records = [];
  const enrichRecords = [];

  for (const item of pending) {
    const info = item.msgIdStr ? msgIndex.get(item.msgIdStr) : null;
    const rawModel = info?.model || item.metaModel || "unknown";
    const model = cleanKimiModel(rawModel);
    const latencyMs = info?.latencyMs || 0;
    const firstTokenMs = info?.firstTokenMs ?? null;
    const startedMs = info?.requestMs ?? null;
    const finalMs =
      startedMs != null && item.committedMs != null
        ? completedMs(startedMs, latencyMs, item.committedMs)
        : item.committedMs;
    const createdAt = finalMs ? Math.floor(finalMs / 1000) : fileFallbackSec;

    const record = {
      requestId: `remote:${ctx.source.id}:kimi:${item.nativeId}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        "Kimi",
        ctx.providerLabelFormat
      ),
      appType: "kimi",
      model,
      requestModel: model,
      pricingModel: model,
      inputTokens: item.inputTokens,
      outputTokens: item.outputTokens,
      cacheReadTokens: item.cacheReadTokens,
      cacheCreationTokens: item.cacheCreationTokens,
      cacheCreation1hTokens: 0,
      latencyMs,
      firstTokenMs,
      durationMs: null,
      statusCode: 200,
      errorMessage: null,
      sessionId: session,
      providerType: DATA_SOURCE_REMOTE,
      isStreaming: 1,
      costMultiplier: "1.0",
      createdAt,
      dataSource: DATA_SOURCE_REMOTE,
      inputTokenSemantics: INPUT_TOKEN_SEMANTICS_FRESH,
    };

    const fp = `${model}|${latencyMs}|${firstTokenMs ?? ""}|${createdAt}|${item.outputTokens}`;
    const prevFp = seenFps[item.nativeId];
    if (!prevFp) {
      records.push(record);
      seenFps[item.nativeId] = fp;
    } else if (prevFp !== fp) {
      enrichRecords.push(record);
      seenFps[item.nativeId] = fp;
    }
  }

  const allKeys = Object.keys(seenFps);
  const trimmedSeen =
    allKeys.length > 600
      ? Object.fromEntries(allKeys.slice(-600).map((k) => [k, seenFps[k]]))
      : seenFps;

  return {
    records,
    enrichRecords,
    nextByteOffset: fileDelta.dataBuffer.length,
    nextLineOffset: lines.length,
    nextParserState: JSON.stringify({ v: "step-usage-v2", seen: trimmedSeen }),
  };
}

module.exports = {
  parseKimiFile,
};
