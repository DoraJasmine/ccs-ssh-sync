"use strict";

const { DATA_SOURCE_REMOTE, formatRemoteProviderId } = require("../config");
const { INPUT_TOKEN_SEMANTICS_FRESH } = require("../pricing");
const { readAgyNativeGenerations } = require("../protobuf");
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

function isOrchestratorAlias(model) {
  const id = modelIdOf(String(model || "").trim()).toLowerCase();
  return (
    id === "orchestrator-carbon" ||
    id === "gemini-pro-orchestrator" ||
    id === "orchestrator-argon" ||
    id === "gemini-pro-orchestrator-argon" ||
    id === "gemini-pro-orchestrator-g1-pro" ||
    id === "orchestrator-neon" ||
    id === "gemini-pro-orchestrator-neon"
  );
}

function isUnresolvedWorkerTarget(model) {
  const id = modelIdOf(String(model || "").trim()).toLowerCase();
  return (
    !id ||
    id === "unknown" ||
    isOrchestratorAlias(id) ||
    id === "gemini-flash-worker-agy" ||
    id === "gemini-flash"
  );
}

function extractAgySessionId(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.indexOf("/brain/");
  if (idx >= 0) {
    const rest = norm.slice(idx + "/brain/".length);
    const parts = rest.split("/");
    const sysIdx = parts.indexOf(".system_generated");
    if (sysIdx > 0) return parts[sysIdx - 1];
    if (parts[0]) return parts[0];
  }
  return "unknown";
}

/**
 * Antigravity (`agy` CLI, Desktop, & T3 Code ACP) transcript JSONL parser
 * with companion `conversations/<sid>.db` native protobuf model & timing enrichment.
 */
function parseAgyFile(fileDelta, ctx) {
  const dataBuf = fileDelta.dataBuffer || Buffer.alloc(0);
  const { lines, consumedBytes } =
    dataBuf.length > 0
      ? splitCompleteLines(dataBuf)
      : { lines: [], consumedBytes: 0 };

  let prevState = {};
  if (fileDelta.mode === "delta" && fileDelta.cursor?.parserState) {
    try {
      prevState = JSON.parse(fileDelta.cursor.parserState);
    } catch {
      prevState = {};
    }
  }
  const stepCache =
    prevState.steps && typeof prevState.steps === "object"
      ? { ...prevState.steps }
      : {};

  // Read native generations from companion conversations/<sid>.db when available
  let nativeMap = new Map();
  if (typeof fileDelta.stageNativeSnapshot === "function") {
    const staged = fileDelta.stageNativeSnapshot();
    if (staged) {
      try {
        nativeMap = readAgyNativeGenerations(
          staged.snapshotPath,
          modelIdOf,
          isUnresolvedWorkerTarget
        );
      } finally {
        staged.cleanup();
      }
    }
  }

  const sessionId = extractAgySessionId(fileDelta.relPath);
  const fileFallbackSec =
    fileDelta.mtimeNs > 0
      ? Math.floor(Number(fileDelta.mtimeNs) / 1e9)
      : Math.floor(Date.now() / 1000);

  const newlyParsedSteps = new Map();
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object" || row.type !== "PLANNER_RESPONSE") {
      continue;
    }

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

    const rawTranscriptModel =
      typeof row.model === "string" && row.model.trim()
        ? row.model.trim()
        : "unknown";
    const createdAt = parseTimestampSec(row.created_at, fileFallbackSec);

    newlyParsedSteps.set(stepIndex, {
      rawModel: rawTranscriptModel,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      createdAt,
      latencyMs: nonNegInt(row.latency_ms),
      firstTokenMs:
        row.first_token_ms != null ? nonNegInt(row.first_token_ms) : null,
    });
  }

  // Merge newly parsed steps + any existing cached steps that might benefit from native DB update
  const candidateSteps = new Map();
  if (nativeMap.size > 0) {
    for (const [stepIndex, cached] of Object.entries(stepCache)) {
      if (!newlyParsedSteps.has(stepIndex) && nativeMap.has(stepIndex)) {
        candidateSteps.set(stepIndex, cached);
      }
    }
  }
  for (const [stepIndex, val] of newlyParsedSteps.entries()) {
    candidateSteps.set(stepIndex, val);
  }

  const records = [];
  const enrichRecords = [];

  for (const [stepIndex, base] of candidateSteps.entries()) {
    const nat = nativeMap.get(stepIndex);
    let finalRawModel = base.rawModel || "unknown";
    if (nat?.model && isUnresolvedWorkerTarget(finalRawModel)) {
      finalRawModel = nat.model;
    } else if (nat?.model && finalRawModel.toLowerCase() === "unknown") {
      finalRawModel = nat.model;
    }
    const model = modelIdOf(finalRawModel);
    const requestModel = modelIdOf(
      nat?.model && !isUnresolvedWorkerTarget(nat.model)
        ? nat.model
        : base.rawModel || model
    );

    const latencyMs =
      nat?.latencyMs != null && nat.latencyMs > 0
        ? nat.latencyMs
        : base.latencyMs || 0;
    const firstTokenMs =
      nat?.firstTokenMs != null
        ? nat.firstTokenMs
        : base.firstTokenMs ?? null;

    const fp = `${model}|${requestModel}|${base.inputTokens}|${base.outputTokens}|${base.cacheReadTokens}|${base.cacheCreationTokens}|${latencyMs}|${firstTokenMs ?? ""}`;
    const prev = stepCache[stepIndex];

    const record = {
      requestId: `remote:${ctx.source.id}:agy:agy:${sessionId}:${stepIndex}`,
      sourceId: ctx.source.id,
      providerId: formatRemoteProviderId(
        ctx.source.label,
        "Antigravity",
        ctx.providerLabelFormat
      ),
      appType: "agy",
      model,
      requestModel: requestModel || model,
      pricingModel: model,
      inputTokens: base.inputTokens,
      outputTokens: base.outputTokens,
      cacheReadTokens: base.cacheReadTokens,
      cacheCreationTokens: base.cacheCreationTokens,
      cacheCreation1hTokens: 0,
      latencyMs,
      firstTokenMs,
      durationMs: null,
      statusCode: 200,
      errorMessage: null,
      sessionId,
      providerType: DATA_SOURCE_REMOTE,
      isStreaming: 1,
      costMultiplier: "1.0",
      createdAt: base.createdAt,
      dataSource: DATA_SOURCE_REMOTE,
      inputTokenSemantics: INPUT_TOKEN_SEMANTICS_FRESH,
    };

    if (!prev) {
      records.push(record);
    } else if (prev.fp !== fp) {
      enrichRecords.push(record);
    }

    stepCache[stepIndex] = {
      ...base,
      fp,
    };
  }

  // Retain lightweight step summaries (capped at 600 newest steps) so future
  // native DB updates can retroactively enrich timing/model without re-transferring transcript JSONL.
  const keys = Object.keys(stepCache);
  const trimmedSteps =
    keys.length > 600
      ? Object.fromEntries(keys.slice(-600).map((k) => [k, stepCache[k]]))
      : stepCache;

  const baseTextOff = Number(fileDelta.transcriptBaseOffset ?? fileDelta.baseOffset ?? 0);
  return {
    records,
    enrichRecords,
    nextByteOffset: baseTextOff + consumedBytes,
    nextLineOffset:
      (fileDelta.mode === "delta" ? fileDelta.cursor?.lineOffset || 0 : 0) +
      lines.length,
    nextParserState: JSON.stringify({
      steps: trimmedSteps,
      nativeSig: fileDelta.nativeSig || prevState.nativeSig || null,
    }),
  };
}

module.exports = {
  parseAgyFile,
  modelIdOf,
};
