"use strict";

const fs = require("fs");
const path = require("path");
const { getPaths, loadConfig } = require("./config");
const { CcSwitchDb } = require("./ccswitch-db");
const { parseChangedFile } = require("./parsers");
const { collectFromLocalOrWslSource } = require("./sources/local-wsl");
const { collectFromSshSource } = require("./sources/ssh");
const { StateStore } = require("./state-store");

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
        const batchRecords = Array.from(uniqueMap.values());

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
