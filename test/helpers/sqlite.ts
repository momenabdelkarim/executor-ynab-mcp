/**
 * An in-memory stand-in for Executor's app SQLite (`ctx.sql`), on node:sqlite. It enforces the
 * same rules the host does: synchronous transactions only (a Promise result is refused), no
 * nesting, at most 100 bound values per statement, and read-only access for queries.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Sql, SqlCursor, SqlReader, SqlRow, SqlTransaction, SqlValue } from "apps";

const MIGRATIONS = join(import.meta.dirname, "..", "..", "migrations");

function isRead(query: string): boolean {
  return /^\s*(SELECT|WITH)\b/i.test(query) && !/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(query);
}

function cursor<Row extends SqlRow>(rows: Row[], written: number): SqlCursor<Row> {
  return {
    columnNames: rows[0] ? Object.keys(rows[0]) : [],
    rowsRead: rows.length,
    rowsWritten: written,
    toArray: () => [...rows],
    one: () => {
      if (rows.length !== 1) throw new Error(`Expected exactly one row, got ${rows.length}.`);
      return rows[0] as Row;
    },
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  };
}

export class TestSql implements Sql {
  readonly db: DatabaseSync;
  private inTransaction = false;
  /** Every statement run, for assertions. */
  readonly statements: string[] = [];

  constructor() {
    this.db = new DatabaseSync(":memory:");
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) this.db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }

  exec<Row extends SqlRow = SqlRow>(query: string, ...bindings: SqlValue[]): SqlCursor<Row> {
    if (bindings.length > 100) throw new Error("SQLITE_LIMIT_VARIABLE_NUMBER: at most 100 bound values per statement.");
    if (/\b_executor_/i.test(query)) throw new Error("Tables starting with _executor_ are reserved.");
    this.statements.push(query);
    const statement = this.db.prepare(query);
    const values = bindings as Array<string | number | null>;
    if (isRead(query) || /\bRETURNING\b/i.test(query)) {
      return cursor(statement.all(...values) as Row[], 0);
    }
    const result = statement.run(...values);
    return cursor<Row>([], Number(result.changes));
  }

  transaction<T>(work: (tx: SqlTransaction) => T): T {
    if (this.inTransaction) throw new Error("Transactions cannot nest.");
    this.inTransaction = true;
    this.db.exec("BEGIN");
    try {
      const result = work(this);
      if (result && typeof (result as { then?: unknown }).then === "function") {
        throw new Error("A transaction callback returned a Promise; awaiting inside a transaction is refused.");
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  /** What a query handler gets: reads only; every statement rolls back. */
  reader(): SqlReader {
    return {
      exec: <Row extends SqlRow = SqlRow>(query: string, ...bindings: SqlValue[]): SqlCursor<Row> => {
        if (!isRead(query)) throw new Error("Read-only SQL: queries cannot change rows.");
        this.db.exec("BEGIN");
        try {
          return this.exec<Row>(query, ...bindings);
        } finally {
          this.db.exec("ROLLBACK");
        }
      },
    };
  }

  count(table: string, where = "1=1", ...bindings: SqlValue[]): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...(bindings as Array<string | number | null>)) as { n: number }).n);
  }
}
