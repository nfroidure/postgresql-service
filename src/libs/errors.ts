import { YError } from 'yerror';
import { type SQLValue } from './types.js';
import { DatabaseError } from 'pg';

export type PGQueryDebugValues = [
  query: string,
  values: SQLValue[],
  (
    | (Pick<
        DatabaseError,
        | 'code'
        | 'name'
        | 'severity'
        | 'detail'
        | 'schema'
        | 'table'
        | 'column'
        | 'dataType'
        | 'constraint'
        | 'file'
        | 'line'
        | 'routine'
      > & {
        index: number;
      })
    | undefined
  ),
];
export type PGQueriesDebugValues = [
  query: string[],
  values: SQLValue[][],
  PGQueryDebugValues[2],
];

export interface PGServiceYErrorRegistry {
  E_PG_QUERY: PGQueryDebugValues;
  E_PG_QUERIES: PGQueriesDebugValues;
  E_PG_TRANSACTION: PGQueriesDebugValues;
  E_BAD_PG_ENV: [pgURLName: string];
}

/* Architecture Note #1.1: Errors casting

This service also convert `pg` errors into `yerror` ones which taste
 better imo.
*/
export function castPGQueryError(
  err: unknown,
  query: string,
  args: unknown[],
  index: number,
) {
  if (!(err instanceof DatabaseError)) {
    return YError.wrap(err);
  }

  return YError.wrap(err, 'E_PG_QUERY', [
    query,
    args,
    {
      index,
      code: err.code || undefined,
      name: err.name || undefined,
      severity: err.severity || undefined,
      detail: err.detail || undefined,
      schema: err.schema || undefined,
      table: err.table || undefined,
      column: err.column || undefined,
      dataType: err.dataType || undefined,
      constraint: err.constraint || undefined,
      file: err.file || undefined,
      line: err.line || undefined,
      routine: err.routine || undefined,
    },
  ]);
}
