"use strict";

const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_FRESH } = require("../pricing");
const { nonNegInt, parseTimestampSec, splitCompleteLines } = require("../tools");

function modelIdOf(display) {
  const s = String(display || "").trim();
  if (!s) return "unknown";
  if (!s.includes(" ")) return s;
  return s
    .toLowerCase()
    .replace(/ \(/g, "-")
    .replace(/[()]/g, "")
    .trim()
    .split(/\s+/)
    .join("-");
}

function extractAgySessionId(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.indexOf("/brain/");
  if (idx >= 0) {
    const rest = norm.slice(idx + "/brain/".length);
    const parts = rest.split("/");
    // Handle subagent nested dirs vs top-level brain/<sessionId>/.system_generated/logs
    const sysIdx = parts.indexOf(".system_generated");
    if (sysIdx > 0) return parts[sysIdx - 1];
    if (parts[0]) return parts[0];
  }
  return "unknown";
}

/**
 * Antigravity (`agy` CLI & Desktop) transcript JSONL parser.
 * Reads `<root>/brain/<sid>[/<subagent>]/.system_generated/logs/transcript{_full,}.jsonl`.
 */
function parseAgyFile(fileDelta, ctx) {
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
  const seenSteps =
    prevState.seen && typeof prevState.seen === "object" ? { ...prevState.seen } : {};

  const sessionId = extractAgySessionId(fileDelta.relPath);
  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(fileDelta.mtimeNs / 1e9)
      : Math.floor(Date.now() / 1000);

  const byStep = new Map();
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object") continue;
    if (row.type !== "PLANNER_RESPONSE") continue;

    const status = String(row.status || "").toUpperCase();
    const inputTokens = nonNegInt(row.input_tokens);
    const outputTokens = nonNegInt(row.output_tokens);
    const cacheReadTokens = nonNegInt(row.cache_read_tokens);
    const cacheCreationTokens = nonNegInt(row.cache_creation_tokens);
    if (
      status !== "DONE" &&
      inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0
    ) {
      continue;
    }
    if (inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0) {
      continue;
    }

    const stepIndex = row.step_index != null ? String(row.step_index) : null;
    if (!stepIndex) continue;

    const rawModel =
      typeof row.model === "string" && row.model.trim()
        ? row.model.trim()
        : "unknown";
    const model = modelIdOf(rawModel);
    const createdAt = parseTimestampSec(row.created_at, fileFallbackSec);
    const latencyMs = nonNegInt(row.latency_ms);
    const firstTokenMs =
      row.first_token_ms != null ? nonNegInt(row.first_token_ms) : null;
    const fp = `${model}|${inputTokens}|${outputTokens}|${cacheReadTokens}|${cacheCreationTokens}|${latencyMs}`;

    byStep.set(stepIndex, {
      stepIndex,
      fp,
      requestId: `remote:${ctx.source.id}:agy:agy:${sessionId}:${stepIndex}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        "Antigravity",
        ctx.providerLabelFormat
      ),
      appType: "agy",
      model,
      requestModel: rawModel,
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

  const records = [];
  const enrichRecords = [];
  for (const rec of byStep.values()) {
    const prevFp = seenSteps[rec.stepIndex];
    if (!prevFp) {
      records.push(rec);
      seenSteps[rec.stepIndex] = rec.fp;
    } else if (prevFp !== rec.fp) {
      enrichRecords.push(rec);
      seenSteps[rec.stepIndex] = rec.fp;
    }
  }

  const allKeys = Object.keys(seenSteps);
  const trimmedSeen =
    allKeys.length > 800
      ? Object.fromEntries(allKeys.slice(-800).map((k) => [k, seenSteps[k]]))
      : seenSteps;

  return {
    records,
    enrichRecords,
    nextByteOffset: fileDelta.baseOffset + consumedBytes,
    nextLineOffset: (fileDelta.cursor?.lineOffset || 0) + lines.length,
    nextParserState: JSON.stringify({ seen: trimmedSeen }),
  };
}

module.exports = {
  parseAgyFile,
  modelIdOf,
};
