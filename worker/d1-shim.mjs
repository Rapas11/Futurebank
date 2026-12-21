// Local D1-compatible shim backed by Node's built-in node:sqlite.
// Only used by the test harness; production runs on Cloudflare D1.

import { DatabaseSync } from "node:sqlite";

function normParam(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return value;
}

export class D1DatabaseShim {
  constructor(path = ":memory:") {
    this.raw = new DatabaseSync(path);
    this.raw.exec("PRAGMA foreign_keys = ON");
    this.raw.exec("PRAGMA busy_timeout = 5000");
  }

  prepare(sql) {
    return new D1StatementShim(this, sql, []);
  }

  async exec(sql) {
    this.raw.exec(sql);
    return { count: 1, duration: 0 };
  }

  async batch(statements) {
    const list = Array.from(statements || []);
    const results = [];
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of list) {
        if (!(statement instanceof D1StatementShim)) {
          throw new Error("batch expects prepared statements");
        }
        results.push(statement._execute());
      }
      this.raw.exec("COMMIT");
    } catch (err) {
      try {
        this.raw.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors; surface the original failure.
      }
      throw err;
    }
    return results;
  }

  close() {
    this.raw.close();
  }
}

class D1StatementShim {
  constructor(db, sql, params) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new D1StatementShim(this.db, this.sql, params);
  }

  _run() {
    const stmt = this.db.raw.prepare(this.sql);
    const params = this.params.map(normParam);
    let columns = [];
    try {
      columns = stmt.columns();
    } catch {
      columns = [];
    }
    if (columns && columns.length > 0) {
      const rows = stmt.all(...params);
      return {
        success: true,
        results: rows,
        meta: {
          duration: 0,
          changes: 0,
          last_row_id: 0,
          rows_read: rows.length,
          rows_written: 0,
        },
      };
    }
    const info = stmt.run(...params);
    return {
      success: true,
      results: [],
      meta: {
        duration: 0,
        changes: Number(info.changes || 0),
        last_row_id: Number(info.lastInsertRowid || 0),
        rows_read: 0,
        rows_written: Number(info.changes || 0),
      },
    };
  }

  _execute() {
    return this._run();
  }

  async first(columnName) {
    const result = this._run();
    if (!result.results.length) return null;
    const row = result.results[0];
    if (columnName !== undefined && columnName !== null) return row[columnName];
    return row;
  }

  async all() {
    return this._run();
  }

  async run() {
    return this._run();
  }

  async raw(options = {}) {
    const result = this._run();
    const rows = result.results;
    if (!rows.length) return [];
    const names = Object.keys(rows[0]);
    const values = rows.map((row) => names.map((name) => row[name]));
    if (options.columnNames) return [names, ...values];
    return values;
  }
}
