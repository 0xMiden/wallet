import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

function loadMigrationSql(): string {
  const candidates = [
    ...(typeof __dirname !== 'undefined' ? [join(__dirname, '..', 'migrations', '0001_init.sql')] : []),
    resolve(process.cwd(), 'migrations', '0001_init.sql'),
    resolve(process.cwd(), 'services', 'alerts-push', 'migrations', '0001_init.sql')
  ];
  const found = candidates.find(candidate => existsSync(candidate));
  if (!found) {
    throw new Error(`Unable to locate 0001_init.sql in: ${candidates.join(', ')}`);
  }
  const directory = dirname(found);
  return readdirSync(directory)
    .filter(file => file.endsWith('.sql'))
    .sort()
    .map(file => readFileSync(join(directory, file), 'utf8'))
    .join('\n');
}

const MIGRATION_SQL = loadMigrationSql();

class SqlitePreparedStatement implements D1PreparedStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly bindings: unknown[] = []
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqlitePreparedStatement(this.db, this.sql, values);
  }

  private execAll(): Record<string, unknown>[] {
    const stmt = this.db.prepare(this.sql);
    const args = this.bindings as SQLInputValue[];
    return stmt.all(...args) as Record<string, unknown>[];
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const rows = this.execAll();
    const row = rows[0];
    if (!row) return null;
    if (colName !== undefined) return (row[colName] ?? null) as T | null;
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const results = this.execAll() as T[];
    return {
      results,
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: results.length,
        rows_written: 0,
        last_row_id: 0,
        changed_db: false,
        changes: 0
      }
    } as D1Result<T>;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.sql);
    const args = this.bindings as SQLInputValue[];
    const results = /\bRETURNING\b/i.test(this.sql) ? stmt.all(...args) : undefined;
    const info = results
      ? this.db.prepare('SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid').get()
      : stmt.run(...args);
    return {
      results: (results ?? []) as T[],
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: results?.length ?? 0,
        rows_written: Number(info?.changes ?? 0),
        last_row_id: Number(info?.lastInsertRowid ?? 0),
        changed_db: Number(info?.changes ?? 0) > 0,
        changes: Number(info?.changes ?? 0)
      }
    } as D1Result<T>;
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const rows = this.execAll();
    const values = rows.map(row => Object.values(row)) as T[];
    if (options?.columnNames) {
      const cols = rows[0] ? Object.keys(rows[0]) : [];
      return [cols, ...values];
    }
    return values;
  }
}

export class SqliteD1Database implements D1Database {
  readonly db: DatabaseSync;

  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(MIGRATION_SQL);
  }

  prepare(query: string): D1PreparedStatement {
    return new SqlitePreparedStatement(this.db, query);
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const results: D1Result<T>[] = [];
    this.db.exec('BEGIN');
    try {
      for (const stmt of statements) {
        results.push(await stmt.run<T>());
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return results;
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.db.exec(query);
    return { count: 0, duration: 0 };
  }

  withSession(): D1DatabaseSession {
    throw new Error('D1DatabaseSession not implemented in test harness');
  }

  close(): void {
    this.db.close();
  }
}
