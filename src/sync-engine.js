"use strict";

const fs = require("fs");
const path = require("path");
const { getPaths, loadConfig } = require("./config");
const { CcSwitchDb } = require("./ccswitch-db");
const { parseChangedFile } = require("./parsers");
const { collectFromLocalOrWslSource } = require("./sources/local-wsl");
const { collectFromSshSource } = require("./sources/ssh");
const { StateStore } = require("./state-store");
const { cleanModelIdForPricing } = require("./pricing");

const MAX_LOG_BYTES = 2 * 1024 * 1024;

function appendLog(logPath, level, message) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      const st = fs.statSync(logPath);
      if (st.size > MAX_LOG_BYTES) {
        const tail = fs.readFileSync(logPath).subarray(-512 * 1024);
        fs.writeFileSync(logPath, tail);
      }
    } catch {
      /* ignore missing */
    }
    const ts = new Date().toISOString();
    fs.appendFileSync(logPath, `[${ts}] [${level}] ${message}\n`, "utf8");
  } catch {
    /* ignore log write failure */
  }
}

function applyCosts(record, catalog) {
  if (record.reportedCosts && record.reportedCosts.totalCostUsd !== "0") {
    const { reportedCosts, ...rest } = record;
    return {
      ...rest,
      ...reportedCosts,
    };
  }
  const { reportedCosts: _unused, ...rest } = record;
  const costs = catalog.calculateCostColumns({
    appType: rest.appType,
    pricingModel: rest.pricingModel,
    model: rest.model,
    inputTokens: rest.inputTokens,
    outputTokens: rest.outputTokens,
    cacheReadTokens: rest.cacheReadTokens,
    cacheCreationTokens: rest.cacheCreationTokens,
    cacheCreation1hTokens: rest.cacheCreation1hTokens || 0,
    inputTokenSemantics: rest.inputTokenSemantics,
  });
  return {
    ...rest,
    ...costs,
  };
}

/**
 * Reconcile sidecar cursors & tombstones if the user replaced or wiped `cc-switch.db`.
 */
function reconcileIfCcSwitchReset(ccDb, stateStore, config, logPath) {
  const tombstoneCount = stateStore.getSyncedCount();
  if (tombstoneCount === 0) return false;
  const labels = (config.sources || []).map((s) => s.label).filter(Boolean);
  if (ccDb.hasAnyRemoteDataForResetCheck(labels)) return false;

  stateStore.clearAll();
  appendLog(
    logPath,
    "WARN",
    `Detected reset/replaced cc-switch.db (had ${tombstoneCount} synced receipts, 0 rows in DB); cleared local sync cursors for clean re-backfill.`
  );
  return true;
}

/**
 * Cross-writer coexistence with DoraMonitor's CC Switch bridge: requests at
 * or before the bridge's per-app watermark (`MAX(created_at)` of
 * `data_source = 'dora_bridge'` rows) are already written — skip them and
 * resume incrementally, so the two writers can be switched back and forth
 * without double counting or data resets. The watermark map is a monotonic
 * union persisted in the sidecar meta table — CC Switch's 30-day rollup
 * pruning of dora_bridge rows never regresses it. Boundary requests (just
 * after the watermark) get a usage-fingerprint check to absorb timestamp
 * source differences between the two projects.
 */
const DORA_SKIP_WATERMARKS_META_KEY = "dora_bridge_skip_watermarks";
const DORA_FINGERPRINT_TIME_TOLERANCE_SEC = 10;
const DORA_BOUNDARY_CHECK_WINDOW_SEC = 120;

function readDoraBridgeWatermarks(ccDb) {
  const out = {};
  try {
    const rows = ccDb.db
      .prepare(
        `SELECT app_type, MAX(created_at) AS mx FROM proxy_request_logs
         WHERE data_source = 'dora_bridge' AND created_at > 0 GROUP BY app_type`
      )
      .all();
    for (const r of rows) {
      const v = Number(r && r.mx) || 0;
      if (v > 0 && r.app_type) out[String(r.app_type)] = v;
    }
  } catch {
    /* best effort */
  }
  return out;
}

function loadDoraSkipWatermarks(stateStore) {
  try {
    const raw = stateStore.getMetaValue(DORA_SKIP_WATERMARKS_META_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function mergeWatermarks(stored, live) {
  const out = { ...(stored || {}) };
  let changed = false;
  for (const [app, sec] of Object.entries(live || {})) {
    const n = Math.floor(Number(sec) || 0);
    if (n > 0 && n > (Number(out[app]) || 0)) {
      out[app] = n;
      changed = true;
    }
  }
  return changed ? out : stored || out;
}

function usageFingerprintKey(appType, model, i, o, cr, cc) {
  return [
    String(appType || ""),
    cleanModelIdForPricing(model),
    Math.max(0, Math.trunc(Number(i) || 0)),
    Math.max(0, Math.trunc(Number(o) || 0)),
    Math.max(0, Math.trunc(Number(cr) || 0)),
    Math.max(0, Math.trunc(Number(cc) || 0)),
  ].join("\u0000");
}

function readDoraBoundaryFingerprints(ccDb, sinceSec) {
  const map = new Map();
  try {
    const rows = ccDb.db
      .prepare(
        `SELECT app_type, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, created_at
         FROM proxy_request_logs WHERE data_source = 'dora_bridge' AND created_at >= ?`
      )
      .all(Math.max(0, Math.floor(sinceSec)));
    for (const r of rows) {
      const key = usageFingerprintKey(r.app_type, r.model, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_creation_tokens);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(Number(r.created_at) || 0);
    }
  } catch {
    /* best effort */
  }
  return map;
}

function fingerprintMatched(map, key, createdAt) {
  const times = map.get(key);
  if (!times) return false;
  const t = Math.trunc(Number(createdAt) || 0);
  return times.some((x) => Math.abs(x - t) <= DORA_FINGERPRINT_TIME_TOLERANCE_SEC);
}

/**
 * Run one complete incremental sync pass across configured sources (WSL, SSH, Dir).
 */
async function runSyncPass({
  configPath = getPaths().configPath,
  ccSwitchDbPath = getPaths().ccSwitchDbPath,
  stateDbPath = getPaths().stateDbPath,
  logPath = getPaths().logPath,
  sourceId = null,
  force = false,
  includeStopped = false,
  sshRunner = undefined,
} = {}) {
  const startedAt = Date.now();
  const config = loadConfig(configPath);
  const ccDb = new CcSwitchDb(ccSwitchDbPath);
  const stateStore = new StateStore(stateDbPath);

  try {
    const dbResetDetected = reconcileIfCcSwitchReset(
      ccDb,
      stateStore,
      config,
      logPath
    );
    const catalog = ccDb.loadPricingCatalog();

    const liveWatermarks = readDoraBridgeWatermarks(ccDb);
    const storedWatermarks = loadDoraSkipWatermarks(stateStore);
    const skipWatermarks = mergeWatermarks(storedWatermarks, liveWatermarks);
    if (skipWatermarks !== storedWatermarks) {
      stateStore.setMetaValue(DORA_SKIP_WATERMARKS_META_KEY, JSON.stringify(skipWatermarks));
    }
    const wmValues = Object.values(skipWatermarks);
    const minWm = wmValues.length ? Math.min(...wmValues) : 0;
    const boundaryFingerprints = minWm > 0 ? readDoraBoundaryFingerprints(ccDb, minWm - 300) : new Map();
    let totalOtherWriterSkipped = 0;

    let targets = config.sources.filter((s) =>
      sourceId ? s.id === sourceId : s.enabled !== false
    );
    if (sourceId && targets.length === 0) {
      throw new Error(`Configured source not found: ${sourceId}`);
    }

    const perSource = [];
    let totalImported = 0;
    let totalEnriched = 0;
    let totalFilesScanned = 0;

    for (const rawSource of targets) {
      const source =
        includeStopped && rawSource.type === "wsl"
          ? { ...rawSource, onlyRunning: false }
          : rawSource;

      const cursors = stateStore.getCursorsForSource(source.id);
      const resultEntry = {
        id: source.id,
        type: source.type,
        label: source.label,
        ok: true,
        discovered: 0,
        changedFiles: 0,
        imported: 0,
        enriched: 0,
        skipped: 0,
        deferred: 0,
        errors: [],
      };

      try {
        let collected;
        if (source.type === "wsl" || source.type === "dir") {
          collected = await collectFromLocalOrWslSource({
            source,
            cursors,
            force,
          });
        } else if (source.type === "ssh") {
          collected = await collectFromSshSource({
            source,
            cursors,
            force,
            ...(sshRunner ? { runCommand: sshRunner } : {}),
          });
          if (collected.warnings?.length) {
            resultEntry.errors.push(...collected.warnings);
          }
          resultEntry.deferred = Number(collected.remoteMeta?.deferred || 0);
        } else {
          throw new Error(`Unsupported source type: ${source.type}`);
        }

        resultEntry.discovered = collected.totalDiscovered;
        resultEntry.changedFiles = collected.changedFiles.length;
        totalFilesScanned += collected.totalDiscovered;

        const ctx = {
          source,
          providerLabelFormat: config.providerLabelFormat,
        };

        const parsedCandidates = [];
        const enrichCandidates = [];
        const enrichOnExistingIds = new Set();
        const nextCursors = [];

        for (const fileDelta of collected.changedFiles) {
          try {
            const parsed = parseChangedFile(fileDelta, ctx);
            for (const rec of parsed.records) {
              const costed = applyCosts(rec, catalog);
              parsedCandidates.push(costed);
              if (fileDelta.enrichExisting) {
                enrichOnExistingIds.add(costed.requestId);
              }
            }
            for (const rec of parsed.enrichRecords) {
              enrichCandidates.push(applyCosts(rec, catalog));
            }
            nextCursors.push({
              relPath: fileDelta.relPath,
              absPath: fileDelta.absPath,
              lastModifiedNs: fileDelta.mtimeNs,
              fileSize: fileDelta.size,
              byteOffset: parsed.nextByteOffset,
              lineOffset: parsed.nextLineOffset,
              parserState: parsed.nextParserState,
            });
          } catch (err) {
            resultEntry.errors.push(
              `${fileDelta.relPath}: ${err?.message || String(err)}`
            );
          }
        }

        // Deduplicate within the current batch by requestId (latest/last wins if duplicated).
        const uniqueMap = new Map();
        for (const rec of parsedCandidates) {
          uniqueMap.set(rec.requestId, rec);
        }
        // Time-level resume: records at/before the per-app watermark are
        // already written by the DoraMonitor bridge; boundary records (just
        // after) are fingerprint-checked against its rows.
        const batchRecords = [];
        let otherWriterSkipped = 0;
        for (const rec of Array.from(uniqueMap.values())) {
          const wm = Number(skipWatermarks[rec.appType]) || 0;
          if (wm > 0 && Number(rec.createdAt) <= wm) {
            otherWriterSkipped += 1;
            continue;
          }
          if (
            wm > 0 &&
            Number(rec.createdAt) <= wm + DORA_BOUNDARY_CHECK_WINDOW_SEC &&
            fingerprintMatched(
              boundaryFingerprints,
              usageFingerprintKey(rec.appType, rec.model, rec.inputTokens, rec.outputTokens, rec.cacheReadTokens, rec.cacheCreationTokens),
              rec.createdAt
            )
          ) {
            otherWriterSkipped += 1;
            continue;
          }
          batchRecords.push(rec);
        }
        totalOtherWriterSkipped += otherWriterSkipped;

        const existingTombstones = force
          ? new Set()
          : stateStore.filterUnseenIds(batchRecords.map((r) => r.requestId));

        const unseen = [];
        let alreadySeenCount = 0;
        for (const rec of batchRecords) {
          if (existingTombstones.has(rec.requestId)) {
            alreadySeenCount += 1;
            if (enrichOnExistingIds.has(rec.requestId)) {
              enrichCandidates.push(rec);
            }
          } else {
            unseen.push(rec);
            if (force && enrichOnExistingIds.has(rec.requestId)) {
              enrichCandidates.push(rec);
            }
          }
        }

        const { inserted, ignored } = ccDb.insertRequests(unseen);
        const enriched = ccDb.enrichExistingRequests(enrichCandidates);

        // Persist durable tombstones and cursors ONLY after `cc-switch.db` commits.
        if (unseen.length > 0) {
          stateStore.recordSyncedRequests(unseen);
        }
        if (nextCursors.length > 0) {
          stateStore.upsertCursorsBatch(source.id, nextCursors);
        }

        resultEntry.imported = inserted;
        resultEntry.enriched = enriched;
        resultEntry.skipped = alreadySeenCount + ignored;
        resultEntry.otherWriterSkipped = otherWriterSkipped;
        totalImported += inserted;
        totalEnriched += enriched;

        stateStore.recordSourceRun(source.id, {
          ok: true,
          imported: inserted,
          filesScanned: collected.totalDiscovered,
          error:
            resultEntry.errors.length > 0
              ? resultEntry.errors.slice(0, 3).join("; ")
              : null,
          extra: {
            changedFiles: resultEntry.changedFiles,
            deferred: resultEntry.deferred,
          },
        });
      } catch (err) {
        resultEntry.ok = false;
        const msg = err?.message || String(err);
        resultEntry.errors.push(msg);
        stateStore.recordSourceRun(source.id, {
          ok: false,
          imported: 0,
          filesScanned: 0,
          error: msg,
        });
        appendLog(logPath, "ERROR", `Source "${source.id}" failed: ${msg}`);
      }

      perSource.push(resultEntry);
    }

    const durationMs = Date.now() - startedAt;
    if (totalImported > 0 || totalEnriched > 0) {
      appendLog(
        logPath,
        "INFO",
        `Sync complete in ${durationMs}ms: imported=${totalImported}, enriched=${totalEnriched}, scanned=${totalFilesScanned}`
      );
    }

    return {
      ok: perSource.every((s) => s.ok),
      durationMs,
      dbUserVersion: ccDb.schemaInfo.userVersion,
      dbResetDetected,
      totalImported,
      totalEnriched,
      totalFilesScanned,
      totalOtherWriterSkipped,
      sources: perSource,
    };
  } finally {
    stateStore.close();
    ccDb.close();
  }
}

module.exports = {
  runSyncPass,
  appendLog,
};
