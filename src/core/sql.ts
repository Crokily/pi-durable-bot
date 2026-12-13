/** Async SQLite access. pi-durable's NodeSqliteDatabase has this shape, so the gateway, the bot and pi-durable share one connection. */
export interface Sql extends SqlExecutor {
  transaction<T>(callback: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

export interface SqlExecutor {
  exec(sql: string): Promise<void>;
  run(sql: string, ...params: SqlValue[]): Promise<void>;
  get<T extends object>(sql: string, ...params: SqlValue[]): Promise<T | undefined>;
  all<T extends object>(sql: string, ...params: SqlValue[]): Promise<T[]>;
}

export type SqlValue = null | number | bigint | string | Uint8Array;

/**
 * Add the columns a table from an earlier version does not have yet. In a transaction: it holds the write lock from the
 * check on, so two processes that open the same file do not both add a column.
 */
export function addMissingColumns(sql: Sql, columns: readonly (readonly [table: string, column: string, type: string])[]): Promise<void> {
  return sql.transaction(async (tx) => {
    for (const [table, column, type] of columns) {
      const names = new Set((await tx.all<{ name: string }>(`PRAGMA table_info(${table})`)).map((each) => each.name));
      if (!names.has(column)) await tx.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  });
}
