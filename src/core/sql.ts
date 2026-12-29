export interface Sql extends SqlExecutor {
  transaction<T>(callback: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

export interface SqlExecutor {
  exec(sql: string): Promise<void>;
  run(sql: string, ...params: SqlValue[]): Promise<void>;
  get<T extends object>(sql: string, ...params: SqlValue[]): Promise<T | undefined>;
  all<T extends object>(sql: string, ...params: SqlValue[]): Promise<T[]>;
}

// https://www.sqlite.org/rescode.html
export const SQLITE = { BUSY: 5, IOERR: 10, FULL: 13 } as const;

export function sqliteErrorIn(error: unknown, codes: readonly number[]): Error | undefined {
  if (error instanceof AggregateError) return error.errors.map((each) => sqliteErrorIn(each, codes)).find((each) => each !== undefined);
  return error instanceof Error && "errcode" in error && codes.includes(Number(error.errcode) & 0xff) ? error : undefined;
}

export type SqlValue = null | number | bigint | string | Uint8Array;

export function addMissingColumns(sql: Sql, columns: readonly (readonly [table: string, column: string, type: string])[]): Promise<void> {
  return sql.transaction(async (tx) => {
    for (const [table, column, type] of columns) {
      const names = new Set((await tx.all<{ name: string }>(`PRAGMA table_info(${table})`)).map((each) => each.name));
      if (!names.has(column)) await tx.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  });
}
