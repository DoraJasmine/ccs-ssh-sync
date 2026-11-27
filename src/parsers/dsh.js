"use strict";

const crypto = require("crypto");
const path = require("path");
const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_FRESH } = require("../pricing");
const { nonNegInt, parseTimestampMs, splitCompleteLines } = require("../tools");
const { decompressZstdFrames } = require("../zstd-frames");

const DSH_ACCOUNT_ROUTE = "deepseek-account";

function estimateFirstTokenTime(stream) {
  if (!Array.isArray(stream)) return null;
  let best = null;
  for (const item of stream) {
    if (!item || typeof item !== "object") continue;
    for (const key of ["time", "time0"]) {
      const t = parseTimestampMs(item[key]);
      if (t != null && (best == null || t < best)) best = t;
    }
  }
  return best;
}

/**
 * Incremental DeepSeek Harness (`session.v4.jsonl` / `.jsonl.zstd`) parser.
 * Persists byte offset at exact Zstd frame boundaries + `step_starts` map in `parserState`.
 */
function parseDshFile(fileDelta, ctx) {
  const isZstd =
    fileDelta.relPath.endsWith(".zstd") || fileDelta.relPath.endsWith(".zst");
  let decodedBuf;
  let consumedBytes;

  if (isZstd) {
    const zres = decompressZstdFrames(fileDelta.dataBuffer, 0);
    decodedBuf = zres.data;
    consumedBytes = zres.nextOffset;
  } else {
    const res = splitCompleteLines(fileDelta.dataBuffer);
    decodedBuf = fileDelta.dataBuffer.subarray(0, res.consumedBytes);
    consumedBytes = res.consumedBytes;
  }

  const lines = decodedBuf
    .toString("utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);

  let stepStarts = {};
  if (fileDelta.mode === "delta" && fileDelta.cursor?.parserState) {
    try {
      const parsed = JSON.parse(fileDelta.cursor.parserState);
      if (Array.isArray(parsed)) {
        for (const [k, v] of parsed) stepStarts[`${k[0]}:${k[1]}`] = v;
      } else if (parsed && typeof parsed === "object") {
        stepStarts = { ...parsed };
      }
    } catch {
      stepStarts = {};
    }
  }

  const norm = fileDelta.relPath.replace(/\\/g, "/");
  const parts = norm.split("/");
  const sessionId =
    parts.length >= 2 ? parts[parts.length - 2] : path.posix.basename(norm);
  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(fileDelta.mtimeNs / 1e9)
      : Math.floor(Date.now() / 1000);

  const records = [];
  for (const line of lines) {
    let val;
    try {
      val = JSON.parse(line);
    } catch {
      continue;
    }
    if (!val || typeof val !== "object") continue;

    if (val.type === "step/start") {
      const data = val.data || {};
      const key = `${data.turn ?? "max"}:${data.step ?? "max"}`;
      const t = parseTimestampMs(val.time);
      if (t != null) stepStarts[key] = t;
      continue;
    }

    if (val.type !== "assistant/message") continue;
    const data = val.data;
    if (!data || typeof data !== "object") continue;
    const usage = data.usage;
    if (!usage || typeof usage !== "object") continue;

    const inputTokens = nonNegInt(usage.inputTokens);
    const outputTokens = nonNegInt(usage.outputTokens);
    const cacheReadTokens = nonNegInt(usage.cacheReadTokens);
    const cacheCreationTokens = nonNegInt(usage.cacheWriteTokens);
    if (
      inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0
    ) {
      continue;
    }

    const createdMs = parseTimestampMs(val.time);
    const createdAt = createdMs ? Math.floor(createdMs / 1000) : fileFallbackSec;
    const msg = data.message || {};
    const msgId =
      typeof msg.id === "string" && msg.id.trim()
        ? msg.id.trim()
        : crypto.createHash("sha256").update(line).digest("hex");

    const rawModel = String(msg.source?.model || "").trim() || "unknown";
    const colon = rawModel.indexOf(":");
    const strippedModel =
      colon > 0 && colon < rawModel.length - 1 ? rawModel.slice(colon + 1) : rawModel;

    const viaAccount = msg.source?.provider === DSH_ACCOUNT_ROUTE;
    const key = `${data.turn ?? "max"}:${data.step ?? "max"}`;
    const stepStartMs = stepStarts[key];
    delete stepStarts[key];

    const latencyMs =
      stepStartMs != null && createdMs != null && createdMs > stepStartMs
        ? Math.min(createdMs - stepStartMs, 3600 * 1000)
        : 0;
    const firstOut = estimateFirstTokenTime(data.stream);
    const firstTokenMs =
      latencyMs > 0 &&
      stepStartMs != null &&
      firstOut != null &&
      firstOut >= stepStartMs &&
      firstOut - stepStartMs <= latencyMs
        ? firstOut - stepStartMs
        : null;

    records.push({
      requestId: `remote:${ctx.source.id}:dsh:dsh:${msgId}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        viaAccount ? "DSH Account" : "DSH",
        ctx.providerLabelFormat
      ),
      appType: "dsh",
      model: rawModel,
      requestModel: rawModel,
      pricingModel: strippedModel !== rawModel ? strippedModel : rawModel,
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

  const trimmedStarts = Object.fromEntries(Object.entries(stepStarts).slice(-50));

  return {
    records,
    enrichRecords: [],
    nextByteOffset: fileDelta.baseOffset + consumedBytes,
    nextLineOffset: (fileDelta.cursor?.lineOffset || 0) + lines.length,
    nextParserState: JSON.stringify(trimmedStarts),
  };
}

module.exports = {
  parseDshFile,
};
