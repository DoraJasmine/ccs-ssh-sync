"use strict";

const { DatabaseSync } = require("node:sqlite");

function readVarint(buf, pos) {
  let val = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val, pos };
    shift += 7n;
    if (shift > 70n) throw new Error("protobuf varint too long");
  }
  throw new Error("truncated protobuf varint");
}

function decodeProtoFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = readVarint(buf, pos);
    const tag = Number(tagRes.val);
    pos = tagRes.pos;
    const fieldNo = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      const v = readVarint(buf, pos);
      pos = v.pos;
      fields.push({ fieldNo, wireType, val: v.val });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) break;
      pos += 8;
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, pos);
      const len = Number(lenRes.val);
      pos = lenRes.pos;
      if (pos + len > buf.length) break;
      fields.push({ fieldNo, wireType, val: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) break;
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

function decodeDurationMs(buf) {
  let seconds = 0n;
  let nanos = 0n;
  for (const f of decodeProtoFields(buf)) {
    if (f.fieldNo === 1 && f.wireType === 0) seconds = BigInt.asIntN(64, f.val);
    else if (f.fieldNo === 2 && f.wireType === 0) nanos = BigInt.asIntN(32, f.val);
  }
  const ms = Number(seconds * 1000n + nanos / 1_000_000n);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function mapOrchestratorAlias(baseModel) {
  switch (baseModel) {
    case "gemini-pro-orchestrator":
      return "gemini-4-carbon";
    case "gemini-pro-orchestrator-argon":
    case "gemini-pro-orchestrator-g1-pro":
      return "gemini-4-argon";
    case "gemini-pro-orchestrator-neon":
      return "gemini-4-neon";
    case "gemini-flash-worker-agy":
      return "gemini-4-hydrogen";
    default:
      return null;
  }
}

/**
 * Decode Antigravity native `conversations/<sid>.db` steps & generation metadata
 * (`gen_metadata` protobuf), returning `Map<stepIndexStr, { model, latencyMs, firstTokenMs }>`.
 * Ports `src-tauri/src/services/session_usage_agy/native_models.rs`.
 */
function readAgyNativeGenerations(dbPath, modelIdOf, isUnresolvedFn) {
  const out = new Map();
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasSteps = db
      .prepare(`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps') AS ok`)
      .get();
    const hasGen = db
      .prepare(`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata') AS ok`)
      .get();
    if (!hasSteps?.ok || !hasGen?.ok) return out;

    const genByIdx = new Map();
    for (const row of db.prepare("SELECT idx, data FROM gen_metadata").all()) {
      if (row?.data) genByIdx.set(Number(row.idx), Buffer.from(row.data));
    }

    for (const row of db.prepare("SELECT idx, metadata FROM steps WHERE step_type = 15").all()) {
      if (!row?.metadata) continue;
      const stepIdx = String(row.idx);
      let genIdx = null;
      try {
        for (const f of decodeProtoFields(Buffer.from(row.metadata))) {
          if (f.fieldNo === 20 && f.wireType === 2) {
            genIdx = 0; // field 3 varint omitted when generation index === 0
            for (const gf of decodeProtoFields(f.val)) {
              if (gf.fieldNo === 3 && gf.wireType === 0) genIdx = Number(gf.val);
            }
          }
        }
      } catch {
        continue;
      }
      if (genIdx == null || !genByIdx.has(genIdx)) continue;

      const gbuf = genByIdx.get(genIdx);
      let baseModel = null;
      let tieredModel = null;
      let firstTokenMs = null;
      let streamingMs = null;

      try {
        for (const f of decodeProtoFields(gbuf)) {
          if (f.fieldNo === 1 && f.wireType === 2) {
            for (const rf of decodeProtoFields(f.val)) {
              if (rf.fieldNo === 19 && rf.wireType === 2) {
                baseModel = rf.val.toString("utf8").trim();
              } else if (rf.fieldNo === 21 && rf.wireType === 2) {
                tieredModel = rf.val.toString("utf8").trim();
              } else if (rf.fieldNo === 11 && rf.wireType === 2) {
                firstTokenMs = decodeDurationMs(rf.val);
              } else if (rf.fieldNo === 12 && rf.wireType === 2) {
                streamingMs = decodeDurationMs(rf.val);
              }
            }
          }
        }
      } catch {
        continue;
      }

      const orchestratorModel = mapOrchestratorAlias(baseModel);
      let filteredTiered = tieredModel || null;
      if (filteredTiered && orchestratorModel) {
        const tid = modelIdOf(filteredTiered).toLowerCase();
        if (isUnresolvedFn(tid)) filteredTiered = null;
      }

      const chosen = [filteredTiered, orchestratorModel, baseModel]
        .map((m) => (m ? String(m).trim() : ""))
        .find((m) => m && m.toLowerCase() !== "unknown");

      const latencyMs =
        firstTokenMs != null && streamingMs != null && firstTokenMs + streamingMs > 0
          ? firstTokenMs + streamingMs
          : null;

      if (chosen || latencyMs != null) {
        out.set(stepIdx, {
          model: chosen || null,
          latencyMs,
          firstTokenMs: latencyMs != null ? firstTokenMs : null,
        });
      }
    }
  } catch {
    return out;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

module.exports = {
  decodeProtoFields,
  decodeDurationMs,
  readAgyNativeGenerations,
};
