"use strict";

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { DATA_SOURCE_REMOTE, getPaths } = require("./config");
const { INPUT_TOKEN_SEMANTICS_FRESH, PricingCatalog } = require("./pricing");

const REQUIRED_LOG_COLUMNS = [
  "request_id",
  "provider_id",
  "app_type",
  "model",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_creation_tokens",
  "total_cost_usd",
  "status_code",
  "created_at",
];

function sleepMs(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

function isSqliteBusyError(err) {
  const msg = String(err?.message || err || "");
  return (
    err?.errcode === 5 ||
    err?.code === "ERR_SQLITE_ERROR" && /busy|locked/i.test(msg)
  );
}

function runWithBusyRetry(fn, maxAttempts = 6) {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt >= maxAttempts) {
        throw err;
      }
      sleepMs(80 * attempt + Math.floor(Math.random() * 60));
    }
  }
}

class CcSwitchDb {
  constructor(dbPath = getPaths().ccSwitchDbPath) {
    this.dbPath = dbPath;
    if (!fs.existsSync(dbPath)) {
      throw new Error(`CC Switch database not found at ${dbPath}`);
    }
    this.db = new DatabaseSync(dbPath);
    // Preserve CC Switch's existing WAL / auto_vacuum PRAGMAs; only set concurrency/FK pragmas.
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.schemaInfo = this.inspectSchema();
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  /**
   * Dynamically inspect `proxy_request_logs` columns and `user_version` so
   * future CC Switch migrations (v29 -> v30+) never break external writes.
   */
  inspectSchema() {
    const versionRow = this.db.prepare("PRAGMA user_version").get();
    const userVersion = Number(versionRow?.user_version || 0);
    const cols = this.db.prepare("PRAGMA table_info(proxy_request_logs)").all();
    const colSet = new Set(cols.map((c) => c.name));
    const missing = REQUIRED_LOG_COLUMNS.filter((c) => !colSet.has(c));
    if (missing.length > 0) {
      throw new Error(
        `CC Switch schema unsupported (user_version=${userVersion}); missing columns: ${missing.join(", ")}`
      );
    }
    return {
      userVersion,
      columns: colSet,
    };
  }

  loadPricingCatalog() {
    return PricingCatalog.fromDatabase(this.db);
  }

  /** Count rows written by this plugin across raw logs and rolled-up history. */
  getRemoteRowCount() {
    const logs = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM proxy_request_logs WHERE data_source = ?`
      )
      .get(DATA_SOURCE_REMOTE);
    let rollupsCnt = 0;
    try {
      const rollups = this.db
        .prepare(
          `SELECT COALESCE(SUM(request_count), 0) AS cnt
           FROM usage_daily_rollups
           WHERE provider_id NOT LIKE '\\_%' ESCAPE '\\'
             AND NOT EXISTS (
               SELECT 1 FROM providers p
               WHERE p.id = usage_daily_rollups.provider_id
                 AND p.app_type = usage_daily_rollups.app_type
             )
             AND request_count > 0`
        )
        .get();
      rollupsCnt = Number(rollups?.cnt || 0);
    } catch {
      rollupsCnt = 0;
    }
    return {
      proxyLogs: Number(logs?.cnt || 0),
      rollupsEstimated: rollupsCnt,
    };
  }

  /** Check whether cc-switch.db lost remote_sync rows compared to sidecar tombstones. */
  hasAnyRemoteDataForResetCheck(sourceLabels = []) {
    const logs = this.db
      .prepare(`SELECT EXISTS(SELECT 1 FROM proxy_request_logs WHERE data_source = ? LIMIT 1) AS hit`)
      .get(DATA_SOURCE_REMOTE);
    if (Number(logs?.hit || 0) > 0) return true;

    for (const label of sourceLabels) {
      if (!label) continue;
      const hit = this.db
        .prepare(
          `SELECT EXISTS(
             SELECT 1 FROM usage_daily_rollups
             WHERE provider_id = ? OR provider_id LIKE ? LIMIT 1
           ) AS hit`
        )
        .get(label, `${label} · %`);
      if (Number(hit?.hit || 0) > 0) return true;
    }
    return false;
  }

  /** Build ordered column specs adapted to current `cc-switch.db` schema. */
  buildInsertSpec() {
    const candidates = [
      ["request_id", (r) => r.requestId],
      ["provider_id", (r) => r.providerId],
      ["app_type", (r) => r.appType],
      ["model", (r) => r.model || "unknown"],
      ["request_model", (r) => r.requestModel || r.model || "unknown"],
      ["pricing_model", (r) => r.pricingModel ?? null],
      ["input_tokens", (r) => Math.max(0, Math.trunc(r.inputTokens || 0))],
      ["output_tokens", (r) => Math.max(0, Math.trunc(r.outputTokens || 0))],
      ["cache_read_tokens", (r) => Math.max(0, Math.trunc(r.cacheReadTokens || 0))],
      ["cache_creation_tokens", (r) => Math.max(0, Math.trunc(r.cacheCreationTokens || 0))],
      ["input_cost_usd", (r) => r.inputCostUsd || "0"],
      ["output_cost_usd", (r) => r.outputCostUsd || "0"],
      ["cache_read_cost_usd", (r) => r.cacheReadCostUsd || "0"],
      ["cache_creation_cost_usd", (r) => r.cacheCreationCostUsd || "0"],
      ["total_cost_usd", (r) => r.totalCostUsd || "0"],
      ["latency_ms", (r) => Math.max(0, Math.trunc(r.latencyMs || 0))],
      ["first_token_ms", (r) => (r.firstTokenMs != null ? Math.max(0, Math.trunc(r.firstTokenMs)) : null)],
      ["duration_ms", (r) => (r.durationMs != null ? Math.max(0, Math.trunc(r.durationMs)) : null)],
      ["status_code", (r) => Math.trunc(r.statusCode ?? 200)],
      ["error_message", (r) => r.errorMessage ?? null],
      ["session_id", (r) => r.sessionId ?? null],
      ["provider_type", (r) => r.providerType || DATA_SOURCE_REMOTE],
      ["is_streaming", (r) => (r.isStreaming === 0 ? 0 : 1)],
      ["cost_multiplier", (r) => r.costMultiplier || "1.0"],
      ["created_at", (r) => Math.trunc(r.createdAt || 0)],
      ["data_source", (r) => r.dataSource || DATA_SOURCE_REMOTE],
      ["input_token_semantics", (r) => r.inputTokenSemantics ?? INPUT_TOKEN_SEMANTICS_FRESH],
    ];

    const active = candidates.filter(([col]) => this.schemaInfo.columns.has(col));
    const colNames = active.map(([col]) => `"${col}"`).join(", ");
    const placeholders = active.map(() => "?").join(", ");
    const sql = `INSERT OR IGNORE INTO proxy_request_logs (${colNames}) VALUES (${placeholders})`;
    return {
      sql,
      extractParams: (record) => active.map(([, fn]) => fn(record)),
    };
  }

  /**
   * Insert parsed usage records into `proxy_request_logs` in small atomic
   * WAL transactions (`chunkSize = 400`) to avoid blocking the CC Switch GUI.
   */
  insertRequests(records, { chunkSize = 400 } = {}) {
    if (!records || records.length === 0) {
      return { inserted: 0, ignored: 0 };
    }

    const spec = this.buildInsertSpec();
    const stmt = this.db.prepare(spec.sql);
    let inserted = 0;
    let ignored = 0;

    for (let i = 0; i < records.length; i += chunkSize) {
      const slice = records.slice(i, i + chunkSize);
      runWithBusyRetry(() => {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          for (const rec of slice) {
            const info = stmt.run(...spec.extractParams(rec));
            if (Number(info.changes || 0) > 0) inserted += 1;
            else ignored += 1;
          }
          this.db.exec("COMMIT");
        } catch (err) {
          try {
            this.db.exec("ROLLBACK");
          } catch {
            /* ignore */
          }
          throw err;
        }
      });
    }

    return { inserted, ignored };
  }

  /**
   * Enrich previously imported remote_sync rows (e.g. Agy native timing/model
   * or Kimi/Claude timing & model refinement) without recreating already-pruned rows.
   */
  enrichExistingRequests(records) {
    if (!records || records.length === 0) return 0;
    const stmt = this.db.prepare(
      `UPDATE proxy_request_logs
       SET model = ?, request_model = ?, pricing_model = ?,
           input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_creation_tokens = ?,
           input_cost_usd = ?, output_cost_usd = ?, cache_read_cost_usd = ?,
           cache_creation_cost_usd = ?, total_cost_usd = ?,
           latency_ms = CASE WHEN ? > 0 THEN ? ELSE latency_ms END,
           first_token_ms = COALESCE(?, first_token_ms),
           created_at = CASE WHEN ? > 0 THEN ? ELSE created_at END
         WHERE request_id = ? AND data_source = ?
         AND (
           model IS NOT ?
           OR request_model IS NOT ?
           OR input_tokens != ?
           OR output_tokens != ?
           OR cache_read_tokens != ?
           OR total_cost_usd != ?
           OR (? > 0 AND latency_ms != ?)
           OR (? IS NOT NULL AND first_token_ms IS NOT ?)
           OR (? > 0 AND created_at != ?)
         )`
    );
    let updated = 0;
    runWithBusyRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const r of records) {
          const model = r.model || "unknown";
          const reqModel = r.requestModel || model;
          const inTok = Math.max(0, Math.trunc(r.inputTokens || 0));
          const outTok = Math.max(0, Math.trunc(r.outputTokens || 0));
          const crTok = Math.max(0, Math.trunc(r.cacheReadTokens || 0));
          const ccTok = Math.max(0, Math.trunc(r.cacheCreationTokens || 0));
          const totCost = r.totalCostUsd || "0";
          const latency = Math.max(0, Math.trunc(r.latencyMs || 0));
          const ttft = r.firstTokenMs != null ? Math.max(0, Math.trunc(r.firstTokenMs)) : null;
          const created = Math.max(0, Math.trunc(r.createdAt || 0));

          const info = stmt.run(
            model,
            reqModel,
            r.pricingModel ?? null,
            inTok,
            outTok,
            crTok,
            ccTok,
            r.inputCostUsd || "0",
            r.outputCostUsd || "0",
            r.cacheReadCostUsd || "0",
            r.cacheCreationCostUsd || "0",
            totCost,
            latency,
            latency,
            ttft,
            created,
            created,
            r.requestId,
            DATA_SOURCE_REMOTE,
            model,
            reqModel,
            inTok,
            outTok,
            crTok,
            totCost,
            latency,
            latency,
            ttft,
            ttft,
            created,
            created
          );
          updated += Number(info.changes || 0);
        }
        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw err;
      }
    });
    return updated;
  }

  /** Recompute costs for zero-cost `remote_sync` rows using current `model_pricing`. */
  backfillMissingCosts() {
    const catalog = this.loadPricingCatalog();
    const rows = this.db
      .prepare(
        `SELECT request_id, app_type, model, request_model, pricing_model,
                input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                input_token_semantics, cost_multiplier
         FROM proxy_request_logs
         WHERE data_source = ?
           AND CAST(total_cost_usd AS REAL) <= 0
           AND (input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_creation_tokens > 0)`
      )
      .all(DATA_SOURCE_REMOTE);
    if (rows.length === 0) return 0;

    const updateStmt = this.db.prepare(
      `UPDATE proxy_request_logs
       SET input_cost_usd = ?, output_cost_usd = ?, cache_read_cost_usd = ?,
           cache_creation_cost_usd = ?, total_cost_usd = ?
       WHERE request_id = ?`
    );

    let updated = 0;
    runWithBusyRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const r of rows) {
          const mult = Number(r.cost_multiplier ?? "1");
          if (mult === 0) continue;
          const costs = catalog.calculateCostColumns({
            appType: r.app_type,
            pricingModel: r.pricing_model,
            model: r.model,
            inputTokens: r.input_tokens,
            outputTokens: r.output_tokens,
            cacheReadTokens: r.cache_read_tokens,
            cacheCreationTokens: r.cache_creation_tokens,
            inputTokenSemantics: Number(r.input_token_semantics ?? INPUT_TOKEN_SEMANTICS_FRESH),
          });
          if (costs.totalCostUsd === "0") continue;
          updateStmt.run(
            costs.inputCostUsd,
            costs.outputCostUsd,
            costs.cacheReadCostUsd,
            costs.cacheCreationCostUsd,
            costs.totalCostUsd,
            r.request_id
          );
          updated += 1;
        }
        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw err;
      }
    });
    return updated;
  }

  /** Consistent SQLite snapshot backup via VACUUM INTO before destructive resets. */
  createSafetyBackup(backupsDir = getPaths().backupsDir) {
    fs.mkdirSync(backupsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = path.join(backupsDir, `cc-switch.pre-remote-reset-${stamp}.db`);
    const escaped = target.replace(/'/g, "''");
    runWithBusyRetry(() => {
      this.db.exec(`VACUUM INTO '${escaped}'`);
    });
    return target;
  }

  /** Remove ONLY rows inserted by this plugin (`remote_sync`), preserving local data. */
  resetRemoteUsage({ sourceId = null, sourceLabel = null } = {}) {
    let deletedLogs = 0;
    let deletedRollups = 0;
    runWithBusyRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (sourceId) {
          const prefix = `remote:${sourceId}:%`;
          deletedLogs = Number(
            this.db
              .prepare(
                `DELETE FROM proxy_request_logs WHERE data_source = ? AND request_id LIKE ?`
              )
              .run(DATA_SOURCE_REMOTE, prefix).changes || 0
          );
          if (sourceLabel) {
            deletedRollups = Number(
              this.db
                .prepare(
                  `DELETE FROM usage_daily_rollups WHERE provider_id = ? OR provider_id LIKE ?`
                )
                .run(sourceLabel, `${sourceLabel} · %`).changes || 0
            );
          }
        } else {
          deletedLogs = Number(
            this.db
              .prepare(`DELETE FROM proxy_request_logs WHERE data_source = ?`)
              .run(DATA_SOURCE_REMOTE).changes || 0
          );
          if (sourceLabel) {
            deletedRollups = Number(
              this.db
                .prepare(
                  `DELETE FROM usage_daily_rollups WHERE provider_id = ? OR provider_id LIKE ?`
                )
                .run(sourceLabel, `${sourceLabel} · %`).changes || 0
            );
          }
        }
        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw err;
      }
    });
    return { deletedLogs, deletedRollups };
  }

  /** Summarize remote_sync data inside `cc-switch.db` by app and provider. */
  getRemoteUsageBreakdown() {
    return this.db
      .prepare(
        `SELECT app_type, provider_id, COUNT(*) AS requests,
                SUM(input_tokens) AS input_tokens,
                SUM(output_tokens) AS output_tokens,
                SUM(cache_read_tokens) AS cache_read_tokens,
                ROUND(SUM(CAST(total_cost_usd AS REAL)), 6) AS total_cost_usd,
                MIN(created_at) AS min_ts, MAX(created_at) AS max_ts
         FROM proxy_request_logs
         WHERE data_source = ?
         GROUP BY app_type, provider_id
         ORDER BY app_type, provider_id`
      )
      .all(DATA_SOURCE_REMOTE);
  }
}

module.exports = {
  CcSwitchDb,
  REQUIRED_LOG_COLUMNS,
};
