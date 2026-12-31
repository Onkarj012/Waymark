// A lightweight D1Database stand-in backed by Node's built-in `node:sqlite`,
// used so tests exercise real SQL (including the actual migration file)
// without needing workerd/miniflare. Implements only the subset of the D1
// API our store/ratelimit modules call (see src/types.ts's D1Like).

import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { D1Like, D1PreparedLike, D1ResultLike } from "../src/types";

// Imported via createRequire (rather than a static `import ... from
// "node:sqlite"`) so Vite/esbuild's dependency scanner doesn't try to
// resolve/bundle this Node built-in — it's looked up at runtime by Node
// itself, same as it would be in a plain Node script.
type DatabaseSyncCtor = new (path: string) => {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  };
};
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: DatabaseSyncCtor };
type DatabaseSync = InstanceType<DatabaseSyncCtor>;

/** D1 has returned BLOB columns as plain byte arrays; mimic that so code
 * handling real D1 rows is exercised, not node:sqlite's Uint8Array. */
function blobsAsArrays(row: unknown): unknown {
  if (!row || typeof row !== "object") return row;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    out[key] = value instanceof Uint8Array ? Array.from(value) : value;
  }
  return out;
}

class FakeD1Statement implements D1PreparedLike {
  constructor(
    private db: DatabaseSync,
    private sql: string,
    private args: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedLike {
    // D1 binds ArrayBuffer as BLOB; node:sqlite needs a typed array.
    return new FakeD1Statement(this.db, this.sql, values.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v)));
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...(this.args as never[]));
    return (blobsAsArrays(row) as T | undefined) ?? null;
  }

  async run<T = unknown>(): Promise<D1ResultLike<T>> {
    return this.runSync<T>();
  }

  runSync<T = unknown>(): D1ResultLike<T> {
    const stmt = this.db.prepare(this.sql);
    if (/\bRETURNING\b/.test(this.sql)) {
      const results = stmt.all(...(this.args as never[])) as T[];
      return { success: true, results, meta: { changes: results.length } };
    }
    const info = stmt.run(...(this.args as never[]));
    return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }

  async all<T = unknown>(): Promise<D1ResultLike<T>> {
    const stmt = this.db.prepare(this.sql);
    const rows = stmt.all(...(this.args as never[]));
    return { success: true, results: rows as T[], meta: {} };
  }
}

export class FakeD1 implements D1Like {
  constructor(private db: DatabaseSync) {}

  prepare(query: string): D1PreparedLike {
    return new FakeD1Statement(this.db, query);
  }

  /** Runs without yielding, inside one transaction, as D1 does. */
  async batch<T = unknown>(statements: D1PreparedLike[]): Promise<D1ResultLike<T>[]> {
    this.db.exec("BEGIN");
    try {
      const out = statements.map((statement) => (statement as FakeD1Statement).runSync<T>());
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Applies the real migration files whose names pass the filter, in order. */
  migrate(include: (name: string) => boolean = () => true): void {
    const migrations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
    for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql") && include(name)).sort()) {
      this.db.exec(readFileSync(path.join(migrations, file), "utf8"));
    }
  }
}

/** Creates an in-memory D1-like database with the chosen migrations applied. */
export function createFakeD1(include?: (name: string) => boolean): FakeD1 {
  const db = new FakeD1(new DatabaseSync(":memory:"));
  db.migrate(include);
  return db;
}
