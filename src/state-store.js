"use strict";

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { getPaths } = require("./config");

const STATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS file_cursors (
  source_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  abs_path TEXT,
  last_modified_ns TEXT NOT NULL DEFAULT '0',
  file_size INTEGER NOT NULL DEFAULT 0,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  line_offset INTEGER NOT NULL DEFAULT 0,
  parser_state TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, rel_path)
);

CREATE TABLE IF NOT EXISTS synced_requests (
  request_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  app_type TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_synced_requests_source
  ON synced_requests(source_id, app_type);

CREATE TABLE IF NOT EXISTS source_state (
  source_id TEXT PRIMARY KEY,
  last_sync_at INTEGER,
  last_success_at INTEGER,
  last_error TEXT,
  imported_total INTEGER NOT NULL DEFAULT 0,
  last_imported INTEGER NOT NULL DEFAULT 0,
  files_scanned INTEGER NOT NULL DEFAULT 0,
  extra_json TEXT
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

class StateStore {
  constructor(dbPath = getPaths().stateDbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(STATE_SCHEMA_SQL);
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  getCursorsForSource(sourceId) {
    const rows = this.db
      .prepare(
        `SELECT rel_path, abs_path, CAST(last_modified_ns AS TEXT) AS last_modified_ns_str,
                file_size, byte_offset, line_offset, parser_state, updated_at
         FROM file_cursors WHERE source_id = ?`
      )
      .all(sourceId);
    const map = new Map();
    for (const row of rows) {
      map.set(row.rel_path, {
        relPath: row.rel_path,
        absPath: row.abs_path,
        lastModifiedNs: String(row.last_modified_ns_str || "0"),
        fileSize: Number(row.file_size || 0),
        byteOffset: Number(row.byte_offset || 0),
        lineOffset: Number(row.line_offset || 0),
        parserState: row.parser_state || null,
        updatedAt: Number(row.updated_at || 0),
      });
    }
    return map;
  }

  upsertCursor(sourceId, cursor) {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        `INSERT INTO file_cursors (
          source_id, rel_path, abs_path, last_modified_ns, file_size,
          byte_offset, line_offset, parser_state, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id, rel_path) DO UPDATE SET
          abs_path = excluded.abs_path,
          last_modified_ns = excluded.last_modified_ns,
          file_size = excluded.file_size,
          byte_offset = excluded.byte_offset,
          line_offset = excluded.line_offset,
          parser_state = excluded.parser_state,
          updated_at = excluded.updated_at`
      )
      .run(
        sourceId,
        cursor.relPath,
        cursor.absPath || null,
        String(cursor.lastModifiedNs ?? "0"),
        Math.trunc(Number(cursor.fileSize || 0)),
        Math.trunc(Number(cursor.byteOffset || 0)),
        Math.trunc(Number(cursor.lineOffset || 0)),
        cursor.parserState == null ? null : String(cursor.parserState),
        now
      );
  }

  upsertCursorsBatch(sourceId, cursors) {
    if (!cursors || cursors.length === 0) return;
    const now = Math.floor(Date.now() / 1000);
    const stmt = this.db.prepare(
      `INSERT INTO file_cursors (
        source_id, rel_path, abs_path, last_modified_ns, file_size,
        byte_offset, line_offset, parser_state, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, rel_path) DO UPDATE SET
        abs_path = excluded.abs_path,
        last_modified_ns = excluded.last_modified_ns,
        file_size = excluded.file_size,
        byte_offset = excluded.byte_offset,
        line_offset = excluded.line_offset,
        parser_state = excluded.parser_state,
        updated_at = excluded.updated_at`
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const c of cursors) {
        stmt.run(
          sourceId,
          c.relPath,
          c.absPath || null,
          String(c.lastModifiedNs ?? "0"),
          Math.trunc(Number(c.fileSize || 0)),
          Math.trunc(Number(c.byteOffset || 0)),
          Math.trunc(Number(c.lineOffset || 0)),
          c.parserState == null ? null : String(c.parserState),
          now
        );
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
  }

  /** Filter candidate records down to those not already in durable tombstones. */
  filterUnseenIds(requestIds) {
    if (!requestIds || requestIds.length === 0) return new Set();
    const seen = new Set();
    const chunkSize = 400;
    for (let i = 0; i < requestIds.length; i += chunkSize) {
      const slice = requestIds.slice(i, i + chunkSize);
      const placeholders = slice.map(() => "?").join(",");
      const rows = this.db
        .prepare(`SELECT request_id FROM synced_requests WHERE request_id IN (${placeholders})`)
        .all(...slice);
      for (const r of rows) seen.add(r.request_id);
    }
    return seen;
  }

  recordSyncedRequests(records) {
    if (!records || records.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO synced_requests (request_id, source_id, app_type, created_at)
       VALUES (?, ?, ?, ?)`
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of records) {
        stmt.run(r.requestId, r.sourceId, r.appType, Math.trunc(Number(r.createdAt || 0)));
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
  }

  recordSourceRun(sourceId, stats) {
    const now = Math.floor(Date.now() / 1000);
    const existing = this.db
      .prepare(`SELECT imported_total, last_success_at FROM source_state WHERE source_id = ?`)
      .get(sourceId);
    const importedTotal =
      Number(existing?.imported_total || 0) + Number(stats.imported || 0);
    const lastSuccessAt = stats.ok ? now : existing?.last_success_at ?? null;

    this.db
      .prepare(
        `INSERT INTO source_state (
          source_id, last_sync_at, last_success_at, last_error,
          imported_total, last_imported, files_scanned, extra_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET
          last_sync_at = excluded.last_sync_at,
          last_success_at = excluded.last_success_at,
          last_error = excluded.last_error,
          imported_total = excluded.imported_total,
          last_imported = excluded.last_imported,
          files_scanned = excluded.files_scanned,
          extra_json = excluded.extra_json`
      )
      .run(
        sourceId,
        now,
        lastSuccessAt,
        stats.error ? String(stats.error).slice(0, 1000) : null,
        importedTotal,
        Number(stats.imported || 0),
        Number(stats.filesScanned || 0),
        stats.extra ? JSON.stringify(stats.extra) : null
      );
  }

  getSyncedCount(sourceId = null) {
    if (sourceId) {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM synced_requests WHERE source_id = ?`)
        .get(sourceId);
      return Number(row?.cnt || 0);
    }
    const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM synced_requests`).get();
    return Number(row?.cnt || 0);
  }

  getAllSourceStates() {
    return this.db.prepare(`SELECT * FROM source_state ORDER BY source_id`).all();
  }

  getCursorCount(sourceId = null) {
    if (sourceId) {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM file_cursors WHERE source_id = ?`)
        .get(sourceId);
      return Number(row?.cnt || 0);
    }
    const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM file_cursors`).get();
    return Number(row?.cnt || 0);
  }

  getMetaValue(key) {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key);
    return row ? row.value : null;
  }

  setMetaValue(key, value) {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, String(value));
  }

  clearMetaValue(key) {
    this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }

  clearSource(sourceId) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`DELETE FROM file_cursors WHERE source_id = ?`).run(sourceId);
      this.db.prepare(`DELETE FROM synced_requests WHERE source_id = ?`).run(sourceId);
      this.db.prepare(`DELETE FROM source_state WHERE source_id = ?`).run(sourceId);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  clearAll() {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM file_cursors; DELETE FROM synced_requests; DELETE FROM source_state;");
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }
}

module.exports = {
  StateStore,
};
