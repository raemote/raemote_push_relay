import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

interface StatementResult {
  success: true;
  meta: { changes: number };
  results: unknown[];
}

function normalize(value: unknown): unknown {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value === undefined) return null;
  return value;
}

class Statement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    readonly params: unknown[] = [],
  ) {}

  bind(...params: unknown[]): Statement {
    return new Statement(this.db, this.sql, params.map(normalize));
  }

  async first<T = unknown>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params) as T | undefined;
    return row ?? null;
  }

  async all<T = unknown>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...this.params) as T[] };
  }

  async run(): Promise<StatementResult> {
    return this.execute();
  }

  execute(): StatementResult {
    const result = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: { changes: Number(result.changes) },
      results: [],
    };
  }
}

/** A small in-memory D1 replacement backed by Node's SQLite engine. */
export class TestD1 {
  private readonly db = new DatabaseSync(":memory:");

  constructor() {
    for (const name of [
      "0001_initial.sql",
      "0002_usage_retention_index.sql",
      "0003_rename_plan_premium_to_pro.sql",
    ]) {
      this.db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
    }
  }

  prepare(sql: string): Statement {
    return new Statement(this.db, sql);
  }

  async batch(statements: Statement[]): Promise<StatementResult[]> {
    return statements.map((statement) => statement.execute());
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }
}
