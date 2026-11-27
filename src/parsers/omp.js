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

function parsePositiveDecimalStr(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    const s = val.toFixed(12).replace(/0+$/, "");
    const dot = s.indexOf(".");
    if (dot >= 0) {
      const fracLen = s.length - dot - 1;
      return fracLen < 6 ? val.toFixed(6) : s;
    }
    return `${s}000000`;
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val.trim());
    if (Number.isFinite(num) && num > 0) return val.trim();
  }
  return null;
}

function parseReportedCosts(costObj) {
  if (!costObj || typeof costObj !== "object") return null;
  const total = parsePositiveDecimalStr(costObj.total);
  const input = parsePositiveDecimalStr(costObj.input) || "0";
  const output = parsePositiveDecimalStr(costObj.output) || "0";
  const cacheRead = parsePositiveDecimalStr(costObj.cacheRead) || "0";
  const cacheWrite = parsePositiveDecimalStr(costObj.cacheWrite) || "0";
  if (!total) return null;
  return {
    inputCostUsd: input,
    outputCostUsd: output,
    cacheReadCostUsd: cacheRead,
    cacheCreationCostUsd: cacheWrite,
    totalCostUsd: total,
  };
}

/**
 * Shared parser for Oh My Pi (`omp`) and Pi (`pi`) JSONL session files
 * matching CC Switch `services/session_usage_pi.rs` & `session_usage_omp.rs`.
 */
function parsePiOrOmpFile(fileDelta, ctx, forcedAppType = null) {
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

  let sessionId =
    prevState.sessionId ||
    path.posix.basename(fileDelta.relPath.replace(/\\/g, "/"), ".jsonl");
  let sessionTimestampSec = prevState.sessionTimestampSec || null;
  let appType = forcedAppType || prevState.appType || "omp";

  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(fileDelta.mtimeNs / 1e9)
      : Math.floor(Date.now() / 1000);

  let lineNo = fileDelta.mode === "delta" ? fileDelta.cursor?.lineOffset || 0 : 0;
  const records = [];

  for (let i = 0; i < lines.length; i++) {
    lineNo += 1;
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;

    if (lineNo === 1 && !forcedAppType) {
      if (entry.type === "title") appType = "omp";
    }
    if (entry.type === "session") {
      if (typeof entry.id === "string" && entry.id.trim()) {
        sessionId = entry.id.trim();
      }
      const ts = parseTimestampSec(entry.timestamp, 0);
      if (ts > 0) sessionTimestampSec = ts;
      continue;
    }

    let kind = null;
    let usageObj = null;
    let carrier = null;

    if (entry.type === "message" && entry.message && typeof entry.message === "object") {
      const m = entry.message;
      if (m.role === "assistant" && m.usage) {
        kind = "assistant";
        usageObj = m.usage;
        carrier = m;
      } else if (m.role === "toolResult" && m.usage) {
        // OMP subagents (`task` tool) keep their own session files, while Pi `subagent`
        // extension projects into toolResult only for `--no-session` children.
        if (appType === "omp") continue;
        kind = "tool_result";
        usageObj = m.usage;
        carrier = m;
      }
    } else if (entry.type === "compaction" && entry.usage) {
      kind = "compaction";
      usageObj = entry.usage;
    } else if (entry.type === "branch_summary" && entry.usage) {
      kind = "branch_summary";
      usageObj = entry.usage;
    } else if (entry.type === "model_usage" && appType === "omp" && entry.usage) {
      kind = "model_usage";
      usageObj = entry.usage;
      carrier = entry;
    }

    if (!kind || !usageObj || typeof usageObj !== "object") continue;

    const attributed = kind === "assistant" || kind === "model_usage";
    const inputTokens = nonNegInt(usageObj.input);
    const outputTokens = nonNegInt(usageObj.output);
    const cacheReadTokens = nonNegInt(usageObj.cacheRead);
    const cacheCreationTokens = nonNegInt(usageObj.cacheWrite);

    const stopReason =
      attributed && typeof carrier?.stopReason === "string"
        ? carrier.stopReason.trim()
        : null;
    const failed = stopReason === "error" || stopReason === "aborted";
    if (
      inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0 &&
      !failed
    ) {
      continue;
    }

    const rawProvider =
      attributed && typeof carrier?.provider === "string" && carrier.provider.trim()
        ? carrier.provider.trim().slice(0, 128)
        : appType === "omp"
          ? "OMP"
          : "Pi";
    const requestedModel =
      attributed && typeof carrier?.model === "string" && carrier.model.trim()
        ? carrier.model.trim().slice(0, 256)
        : "unknown";
    const actualModel =
      attributed &&
      typeof carrier?.responseModel === "string" &&
      carrier.responseModel.trim()
        ? carrier.responseModel.trim().slice(0, 256)
        : requestedModel;

    const entryTsMs =
      parseTimestampMs(entry.timestamp) ?? parseTimestampMs(carrier?.timestamp);
    const createdAt = entryTsMs
      ? Math.floor(entryTsMs / 1000)
      : sessionTimestampSec || fileFallbackSec;

    let latencyMs = 0;
    if (attributed) {
      const dur = Number(carrier?.duration);
      if (Number.isFinite(dur) && dur > 0) {
        latencyMs = Math.min(Math.round(dur), 3600 * 1000);
      } else {
        const startMs = parseTimestampMs(carrier?.timestamp);
        const endMs = parseTimestampMs(entry.timestamp);
        if (startMs && endMs && endMs >= startMs) {
          latencyMs = Math.min(endMs - startMs, 3600 * 1000);
        }
      }
    }

    const entryId =
      typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : null;
    const identityHash = crypto
      .createHash("sha256")
      .update(
        entryId
          ? `${appType}:${kind}:${entryId}`
          : `${fileDelta.relPath}:${lineNo}:${JSON.stringify(usageObj)}:${entryTsMs || 0}`
      )
      .digest("hex");

    const statusCode =
      stopReason === "aborted" ? 499 : stopReason === "error" ? 500 : 200;
    const errorMessage = failed
      ? String(
          carrier?.errorMessage ||
            `${appType.toUpperCase()} request ${stopReason}`
        ).slice(0, 1024)
      : null;

    const providerLabel =
      rawProvider.toUpperCase() === appType.toUpperCase()
        ? appType === "omp"
          ? "OMP"
          : "Pi"
        : `${appType === "omp" ? "OMP" : "Pi"} · ${rawProvider}`;

    const reportedCosts = attributed ? parseReportedCosts(usageObj.cost) : null;

    records.push({
      requestId: `remote:${ctx.source.id}:${appType}:${identityHash}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        providerLabel,
        ctx.providerLabelFormat
      ),
      appType,
      model: actualModel,
      requestModel: requestedModel,
      pricingModel: actualModel,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      cacheCreation1hTokens: 0,
      ...(reportedCosts ? { reportedCosts } : {}),
      latencyMs,
      firstTokenMs: null,
      durationMs: latencyMs > 0 ? latencyMs : null,
      statusCode,
      errorMessage,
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
    nextLineOffset: lineNo,
    nextParserState: JSON.stringify({ sessionId, sessionTimestampSec, appType }),
  };
}

module.exports = {
  parsePiOrOmpFile,
};
