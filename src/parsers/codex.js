"use strict";

const path = require("path");
const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_TOTAL } = require("../pricing");
const {
  nonNegInt,
  parseTimestampMs,
  parseTimestampSec,
  splitCompleteLines,
} = require("../tools");
const { decompressZstdFrames } = require("../zstd-frames");

function normalizeCodexModel(raw) {
  if (!raw || typeof raw !== "string") return "unknown";
  let name = raw.trim().toLowerCase();
  if (!name) return "unknown";
  const slash = name.lastIndexOf("/");
  if (slash >= 0) name = name.slice(slash + 1);
  if (name.length > 11 && /^-\d{4}-\d{2}-\d{2}$/.test(name.slice(-11))) {
    name = name.slice(0, -11);
  } else {
    const dash = name.lastIndexOf("-");
    if (dash > 0) {
      const sfx = name.slice(dash + 1);
      if (sfx.length === 8 && /^[0-9]+$/.test(sfx)) {
        name = name.slice(0, dash);
      }
    }
  }
  return name || "unknown";
}

function logicalCodexFilename(relPath) {
  let name = path.posix.basename(relPath.replace(/\\/g, "/"));
  for (const sfx of [".zst", ".zstd"]) {
    if (name.endsWith(sfx)) {
      name = name.slice(0, -sfx.length);
      break;
    }
  }
  return name;
}

function parseUsageCounters(obj) {
  if (!obj || typeof obj !== "object") return null;
  const input = nonNegInt(obj.input_tokens);
  const cachedInput = nonNegInt(
    obj.cached_input_tokens ?? obj.cache_read_input_tokens
  );
  const cacheWriteInput = nonNegInt(obj.cache_write_input_tokens);
  const output = nonNegInt(obj.output_tokens);
  const reasoning = nonNegInt(obj.reasoning_output_tokens);
  const total = nonNegInt(obj.total_tokens);
  return {
    input,
    cachedInput,
    cacheWriteInput,
    output,
    reasoning,
    total,
  };
}

function isUsageZero(u) {
  return (
    !u ||
    (u.input === 0 &&
      u.cachedInput === 0 &&
      u.cacheWriteInput === 0 &&
      u.output === 0)
  );
}

function usageEqual(a, b) {
  return (
    Boolean(a && b) &&
    a.input === b.input &&
    a.cachedInput === b.cachedInput &&
    a.cacheWriteInput === b.cacheWriteInput &&
    a.output === b.output
  );
}

function tokenSignature(info) {
  const tot = parseUsageCounters(info?.total_token_usage);
  const last = parseUsageCounters(info?.last_token_usage);
  if (!tot && !last) return null;
  return JSON.stringify([
    tot
      ? [tot.input, tot.cachedInput, tot.output, tot.reasoning, tot.total]
      : null,
    last
      ? [last.input, last.cachedInput, last.output, last.reasoning, last.total]
      : null,
  ]);
}

function computeDelta(prev, cur) {
  if (!prev) {
    return {
      input: cur.input,
      cachedInput: cur.cachedInput,
      cacheWriteInput: cur.cacheWriteInput,
      output: cur.output,
    };
  }
  return {
    input: Math.max(0, cur.input - prev.input),
    cachedInput: Math.max(0, cur.cachedInput - prev.cachedInput),
    cacheWriteInput: Math.max(0, cur.cacheWriteInput - prev.cacheWriteInput),
    output: Math.max(0, cur.output - prev.output),
  };
}

/**
 * Codex rollout parser (`~/.codex/{sessions,archived_sessions}/.../rollout-*.jsonl[.zst|.zstd]`).
 * Aligned with CC Switch `services/session_usage_codex.rs`:
 * - Decodes `.zst` / `.zstd` rollouts in addition to plain `.jsonl`
 * - Deduplicates repeated rate-limit/heartbeat `token_count` snapshots
 * - Prefers exact `last_token_usage`, falling back to cumulative delta
 * - Picks up `token_usage_record` followed by zero `last_token_usage`
 * - Stores `INPUT_TOKEN_SEMANTICS_TOTAL = 1` (`input_tokens` includes cache read/write)
 */
function parseCodexFile(fileDelta, ctx) {
  const isZstd =
    fileDelta.relPath.endsWith(".zst") || fileDelta.relPath.endsWith(".zstd");
  let textBuf;
  if (isZstd) {
    textBuf = decompressZstdFrames(fileDelta.dataBuffer, 0).data;
  } else {
    const res = splitCompleteLines(fileDelta.dataBuffer);
    textBuf = fileDelta.dataBuffer.subarray(0, res.consumedBytes);
  }

  const lines = textBuf
    .toString("utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);

  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(fileDelta.mtimeNs / 1e9)
      : Math.floor(Date.now() / 1000);
  const logicalName = logicalCodexFilename(fileDelta.relPath);

  let threadId = null;
  let sessionTimestamp = null;
  let currentModel = "unknown";
  let requestStartMs = null;
  let firstOutputMs = null;
  let totalHighWater = null;
  let previousSignature = null;
  const lastSigBySource = new Map();
  let pendingUsageRecord = null;
  let nonzeroIndex = 0;

  const events = [];

  function pushRecord({ requestSuffix, delta, model, tsStr, latencyMs, firstTokenMs }) {
    if (
      delta.input === 0 &&
      delta.cachedInput === 0 &&
      delta.cacheWriteInput === 0 &&
      delta.output === 0
    ) {
      return;
    }
    const createdAt = parseTimestampSec(tsStr, sessionTimestamp || fileFallbackSec);
    const idKey = requestSuffix
      ? `${logicalName}:${requestSuffix}`
      : `${logicalName}:${nonzeroIndex}`;
    const normModel = normalizeCodexModel(model);

    events.push({
      requestId: `remote:${ctx.source.id}:codex:codex_session:${idKey}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        "Codex",
        ctx.providerLabelFormat
      ),
      appType: "codex",
      model: normModel,
      requestModel: normModel,
      pricingModel: normModel,
      inputTokens: delta.input,
      outputTokens: delta.output,
      cacheReadTokens: delta.cachedInput,
      cacheCreationTokens: delta.cacheWriteInput,
      cacheCreation1hTokens: 0,
      latencyMs,
      firstTokenMs,
      durationMs: latencyMs > 0 ? latencyMs : null,
      statusCode: 200,
      errorMessage: null,
      sessionId: threadId || logicalName.replace(/^rollout-|\.jsonl$/g, ""),
      providerType: DATA_SOURCE_REMOTE,
      isStreaming: 1,
      costMultiplier: "1.0",
      createdAt,
      dataSource: DATA_SOURCE_REMOTE,
      inputTokenSemantics: INPUT_TOKEN_SEMANTICS_TOTAL,
    });
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    let val;
    try {
      val = JSON.parse(lines[lineIdx]);
    } catch {
      continue;
    }
    if (!val || typeof val !== "object") continue;
    const type = val.type;
    const payload = val.payload;
    if (!payload || typeof payload !== "object") continue;
    const tsMs = parseTimestampMs(val.timestamp);

    if (type === "session_meta") {
      if (!threadId && typeof payload.id === "string" && payload.id.trim()) {
        threadId = payload.id.trim();
      } else if (
        !threadId &&
        typeof payload.session_id === "string" &&
        payload.session_id.trim()
      ) {
        threadId = payload.session_id.trim();
      }
      if (!sessionTimestamp) {
        const s = parseTimestampSec(payload.timestamp || val.timestamp, 0);
        if (s > 0) sessionTimestamp = s;
      }
      continue;
    }

    if (type === "turn_context") {
      const m =
        payload.model || payload.collaboration_mode?.settings?.model || null;
      if (typeof m === "string" && m.trim()) {
        currentModel = m.trim();
      }
      continue;
    }

    if (type === "response_item") {
      if (payload.type === "message" && payload.role === "user") {
        if (tsMs != null) {
          requestStartMs = tsMs;
          firstOutputMs = null;
        }
      } else if (
        payload.type === "message" ||
        payload.type === "reasoning" ||
        payload.type === "function_call" ||
        payload.type === "custom_tool_call"
      ) {
        if (firstOutputMs == null && tsMs != null) firstOutputMs = tsMs;
      }
      continue;
    }

    if (type !== "event_msg") continue;
    const kind = payload.type;

    if (kind === "task_started" || kind === "user_message") {
      if (tsMs != null) {
        requestStartMs = tsMs;
        firstOutputMs = null;
      }
      continue;
    }

    if (kind === "token_usage_record") {
      pendingUsageRecord = null;
      const usage = parseUsageCounters(payload.usage);
      if (isUsageZero(usage)) continue;
      const respId =
        typeof payload.response_id === "string" && payload.response_id.trim()
          ? payload.response_id.trim()
          : `line${lineIdx + 1}`;
      pendingUsageRecord = {
        key: `resp:${respId}`,
        usage,
        tsStr: val.timestamp,
        tsMs,
        model: currentModel,
      };
      continue;
    }

    if (kind === "token_count") {
      const info = payload.info;
      if (!info || typeof info !== "object") continue;

      if (typeof payload.model === "string" && payload.model.trim()) {
        currentModel = payload.model.trim();
      }

      const snapshotSource =
        typeof payload.rate_limits?.limit_id === "string"
          ? payload.rate_limits.limit_id
          : "";
      const tot = parseUsageCounters(info.total_token_usage);
      const last = parseUsageCounters(info.last_token_usage);

      if (pendingUsageRecord) {
        const covered = last && usageEqual(last, pendingUsageRecord.usage);
        if (!covered && last && isUsageZero(last)) {
          const p = pendingUsageRecord;
          const endMs = p.tsMs ?? tsMs;
          const latencyMs =
            requestStartMs != null && endMs != null && endMs >= requestStartMs
              ? Math.min(endMs - requestStartMs, 3600 * 1000)
              : 0;
          pushRecord({
            requestSuffix: p.key,
            delta: {
              input: p.usage.input,
              cachedInput: p.usage.cachedInput,
              cacheWriteInput: p.usage.cacheWriteInput,
              output: p.usage.output,
            },
            model: p.model,
            tsStr: p.tsStr,
            latencyMs,
            firstTokenMs: null,
          });
        }
        pendingUsageRecord = null;
      }

      if (!tot && !last) continue;

      const sig = tokenSignature(info);
      const duplicate =
        tot != null &&
        sig != null &&
        (lastSigBySource.get(snapshotSource) === sig ||
          previousSignature === sig);
      if (tot != null && sig != null) {
        lastSigBySource.set(snapshotSource, sig);
      }
      if (sig != null) previousSignature = sig;

      let delta;
      if (duplicate) {
        delta = { input: 0, cachedInput: 0, cacheWriteInput: 0, output: 0 };
      } else if (last) {
        delta = {
          input: last.input,
          cachedInput: last.cachedInput,
          cacheWriteInput: last.cacheWriteInput,
          output: last.output,
        };
      } else {
        delta = computeDelta(totalHighWater, tot);
      }

      if (tot) {
        if (!totalHighWater) {
          totalHighWater = { ...tot };
        } else {
          totalHighWater.input = Math.max(totalHighWater.input, tot.input);
          totalHighWater.cachedInput = Math.max(
            totalHighWater.cachedInput,
            tot.cachedInput
          );
          totalHighWater.cacheWriteInput = Math.max(
            totalHighWater.cacheWriteInput,
            tot.cacheWriteInput
          );
          totalHighWater.output = Math.max(totalHighWater.output, tot.output);
        }
      }

      const billable =
        delta.input > 0 ||
        delta.cachedInput > 0 ||
        delta.cacheWriteInput > 0 ||
        delta.output > 0;
      if (billable) {
        nonzeroIndex += 1;
        const latencyMs =
          requestStartMs != null && tsMs != null && tsMs >= requestStartMs
            ? Math.min(tsMs - requestStartMs, 3600 * 1000)
            : 0;
        const firstTokenMs =
          latencyMs > 0 &&
          firstOutputMs != null &&
          requestStartMs != null &&
          firstOutputMs >= requestStartMs &&
          firstOutputMs - requestStartMs <= latencyMs
            ? firstOutputMs - requestStartMs
            : null;
        pushRecord({
          requestSuffix: null,
          delta,
          model: currentModel,
          tsStr: val.timestamp,
          latencyMs,
          firstTokenMs,
        });
        requestStartMs = tsMs;
        firstOutputMs = null;
      }
    }
  }

  // Flush trailing unmatched token_usage_record at EOF
  if (pendingUsageRecord) {
    const p = pendingUsageRecord;
    const latencyMs =
      requestStartMs != null && p.tsMs != null && p.tsMs >= requestStartMs
        ? Math.min(p.tsMs - requestStartMs, 3600 * 1000)
        : 0;
    pushRecord({
      requestSuffix: p.key,
      delta: {
        input: p.usage.input,
        cachedInput: p.usage.cachedInput,
        cacheWriteInput: p.usage.cacheWriteInput,
        output: p.usage.output,
      },
      model: p.model,
      tsStr: p.tsStr,
      latencyMs,
      firstTokenMs: null,
    });
  }

  return {
    records: events,
    enrichRecords: [],
    nextByteOffset: fileDelta.dataBuffer.length,
    nextLineOffset: lines.length,
    nextParserState: null,
  };
}

module.exports = {
  parseCodexFile,
  normalizeCodexModel,
};
