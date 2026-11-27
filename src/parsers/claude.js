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

const MAX_CHAIN_HOPS = 32;
const MIN_LATENCY_MS = 100;
const MAX_LATENCY_MS = 3_600_000;

function resolveChainStartMs(chain, firstParentUuid) {
  let cursor = firstParentUuid;
  for (let i = 0; i < MAX_CHAIN_HOPS && cursor; i++) {
    const node = chain[cursor];
    if (!node) return null;
    if (!node.isAttachment) return node.tsMs ?? null;
    cursor = node.parent || null;
  }
  return null;
}

function resolveRequestStartMs(chain, apiRequests, timing) {
  const chainStart = resolveChainStartMs(chain, timing.firstParent);
  const sentMs = timing.requestRef ? apiRequests[timing.requestRef] ?? null : null;
  if (chainStart != null && sentMs != null) return Math.max(chainStart, sentMs);
  return chainStart ?? sentMs ?? null;
}

function thinkingBlockStartMs(obj, blockEndMs) {
  if (blockEndMs == null) return null;
  const dur = Number(obj.thinkingDurationMs);
  if (!Number.isFinite(dur) || dur <= 0) return null;
  const content = obj.message?.content;
  if (!Array.isArray(content) || content[0]?.type !== "thinking") return null;
  return blockEndMs - Math.round(dur);
}

/**
 * Incremental Claude Code JSONL parser (`~/.claude/projects/.../*.jsonl`).
 * Ports stream chunk coalescing, 1h ephemeral cache write pricing, and
 * parent-chain/api-request timing estimation from CC Switch `session_usage.rs`.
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
  const chain =
    prevState.chain && typeof prevState.chain === "object" ? { ...prevState.chain } : {};
  const apiRequests =
    prevState.apiRequests && typeof prevState.apiRequests === "object"
      ? { ...prevState.apiRequests }
      : {};
  const timings =
    prevState.timings && typeof prevState.timings === "object"
      ? { ...prevState.timings }
      : {};

  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(Number(fileDelta.mtimeNs) / 1e9)
      : Math.floor(Date.now() / 1000);
  const pathSessionFallback = path.posix.basename(
    fileDelta.relPath.replace(/\\/g, "/"),
    ".jsonl"
  );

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

    // Record chain nodes & api-request rows for timing estimation
    const lineTsMs = parseTimestampMs(obj.timestamp);
    if (typeof obj.uuid === "string" && obj.uuid.trim()) {
      chain[obj.uuid.trim()] = {
        parent: typeof obj.parentUuid === "string" ? obj.parentUuid.trim() : null,
        tsMs: lineTsMs,
        isAttachment: obj.type === "attachment",
      };
    }
    if (obj.type === "api-request" && typeof obj.id === "string" && lineTsMs != null) {
      apiRequests[obj.id] = lineTsMs;
    }

    if (obj.type !== "assistant") continue;
    const msg = obj.message;
    if (!msg || typeof msg !== "object") continue;

    const msgId = typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : null;
    if (msgId) {
      let t = timings[msgId];
      if (!t) {
        const startsAtFirst =
          obj.apiBlockIndex == null || Number(obj.apiBlockIndex) === 0;
        t = {
          firstParent: typeof obj.parentUuid === "string" ? obj.parentUuid.trim() : null,
          requestRef: typeof obj.requestRef === "string" ? obj.requestRef : null,
          startsAtFirstBlock: startsAtFirst,
          firstOutputMs: startsAtFirst ? thinkingBlockStartMs(obj, lineTsMs) : null,
          endMs: null,
        };
        timings[msgId] = t;
      }
      if (lineTsMs != null && (t.endMs == null || lineTsMs > t.endMs)) {
        t.endMs = lineTsMs;
      }
    }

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
      msgId,
      hasStop,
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
    if (rec.hasStop && rec.msgId && timings[rec.msgId]?.startsAtFirstBlock) {
      const t = timings[rec.msgId];
      const startMs = resolveRequestStartMs(chain, apiRequests, t);
      if (startMs != null && t.endMs != null) {
        const diff = Math.round(t.endMs - startMs);
        if (diff >= MIN_LATENCY_MS && diff <= MAX_LATENCY_MS) {
          rec.latencyMs = diff;
          if (t.firstOutputMs != null) {
            const ft = Math.round(t.firstOutputMs - startMs);
            if (ft > 0 && ft <= diff) rec.firstTokenMs = ft;
          }
        }
      }
    }

    const fullScore = `${rec.score}|${rec.latencyMs}|${rec.firstTokenMs ?? ""}`;
    const prevScore = seenKeys[rec.dedupIdentity];
    if (prevScore == null) {
      records.push(rec);
      seenKeys[rec.dedupIdentity] = fullScore;
    } else if (prevScore !== fullScore) {
      enrichRecords.push(rec);
      seenKeys[rec.dedupIdentity] = fullScore;
    }
  }

  const trimObj = (obj, max) => {
    const k = Object.keys(obj);
    return k.length > max ? Object.fromEntries(k.slice(-max).map((x) => [x, obj[x]])) : obj;
  };

  return {
    records,
    enrichRecords,
    nextByteOffset: fileDelta.baseOffset + consumedBytes,
    nextLineOffset: lineNo,
    nextParserState: JSON.stringify({
      seen: trimObj(seenKeys, 600),
      chain: trimObj(chain, 250),
      apiRequests: trimObj(apiRequests, 100),
      timings: trimObj(timings, 100),
    }),
  };
}

module.exports = {
  parseClaudeFile,
};
