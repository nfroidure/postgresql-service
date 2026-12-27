import {
  provider,
  location,
  type ProviderInitializer,
  type Dependencies,
  type Service,
  type ProviderProperties,
} from 'knifecycle/util.js';
import { pickYErrorWithCode, YError } from 'yerror';
import pgConnectionString from 'pg-connection-string';
import pg, { type QueryResultRow } from 'pg';
import { type PoolConfig, type QueryResult, type DatabaseError } from 'pg';
import { noop } from 'common-services/libs/utils.js';
import { type LogService } from 'common-services/services/log.js';
import { type PGServiceYErrorRegistry } from '../libs/errors.js';
import { type PGQuery } from '../libs/types.js';
import { castPGQueryError } from '../libs/errors.js';

// Required to work as a MJS module. Will be turnable
// into real imports when those module will support MJS
const { Pool, types } = pg;
const { parse: parseConnectionURL } = pgConnectionString;

/* Architecture Note #1.2: Timezones

Ensure not messing with time zones with practical defaults.
See https://github.com/vitaly-t/pg-promise/issues/389

// TODO: Ensure arrays are well parsed too with `postgres-array` for
// 1115 - timestamp without time zone[]
// 1182 - date[]
*/

types.setTypeParser(1114, (str) =>
  str === null ? null : new Date(str.replace(' ', 'T') + 'Z'),
);
types.setTypeParser(1082, (str) =>
  str === null ? null : new Date(str + 'T00:00:00Z'),
);

export const DEFAULT_PG_URL_ENV_NAME = 'PG_URL';

type PG_CONFIG = PoolConfig;

export interface PGServiceConfig<
  T extends string = typeof DEFAULT_PG_URL_ENV_NAME,
> {
  PG_URL_ENV_NAME?: T;
  PG: PG_CONFIG;
}

export type PGEnvVars<T extends string = typeof DEFAULT_PG_URL_ENV_NAME> =
  Partial<Record<T, string>>;

export type PGServiceDependencies<
  T extends string = typeof DEFAULT_PG_URL_ENV_NAME,
> = PGServiceConfig<T> & {
  ENV?: PGEnvVars<T>;
  log?: LogService;
};

declare module 'yerror' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface YErrorRegistry extends PGServiceYErrorRegistry {}
}

export interface PGService {
  query: <T extends QueryResultRow>(query: PGQuery) => Promise<QueryResult<T>>;
  queries: <T extends readonly QueryResultRow[]>(queries: {
    [K in keyof T]: PGQuery;
  }) => Promise<{ [K in keyof T]: QueryResult<T[K]> }>;
  transaction: <T extends readonly QueryResultRow[]>(queries: {
    [K in keyof T]: PGQuery;
  }) => Promise<{ [K in keyof T]: QueryResult<T[K]> }>;
}

export interface PGProvider {
  service: PGService;
  errorPromise: Promise<void>;
  dispose: () => Promise<void>;
}

/* Architecture Note #1: PostgreSQL service

This service is a simple wrapper around the `pg` node module
 that adds native support for transsactions and a few tweaks
 for a better plug and play experience.

Its goal is to expose only a subset of its capabilities to
 reduce the API surface to 3 use cases:
- run a single query
- run several queries in parallel
- run several queries into a single transaction

And that's it ;). The purpose is to know SQL, not an ORM, and
 have an easily mockable API surface.

PG module API Doc: https://node-postgres.com/features/pooling
*/

export default location(
  provider(
    initPGService as unknown as ProviderInitializer<Dependencies, Service>,
    'pg',
    ['?PG_URL_ENV_NAME', '?ENV', 'PG', '?log'],
  ),
  import.meta.url,
) as unknown as ProviderProperties & typeof initPGService;

/**
 * Instantiate the pg service
 * @name initPGService
 * @function
 * @param  {Object}   services
 * The services to inject
 * @param  {Function} [services.log]
 * A logging function
 * @param  {Object}   [services.PG_URL_ENV_NAME]
 * The environment variable name in which to pick-up the
 *  PG url
 * @param  {Object}   [services.ENV]
 * An environment object
 * @param  {Object}   services.PG
 * A `pg` compatible configuration object
 * @return {Promise<Object>}
 * A promise of the pg service
 * @example
 * import initPGService from 'postgresql-service';
 *
 * const { service: pg, dispose } = await initPGService({
 *   log: console.log.bind(console),
 *   ENV: process.env, // Proxy the PG_URL env var
 * });
 *
 * const result = pg.query('SELECT 1');
 *
 * await dispose();
 */
async function initPGService<
  T extends string = typeof DEFAULT_PG_URL_ENV_NAME,
>({
  PG_URL_ENV_NAME,
  ENV,
  PG,
  log = noop,
}: PGServiceDependencies<T>): Promise<PGProvider> {
  const pgURLName = (PG_URL_ENV_NAME || DEFAULT_PG_URL_ENV_NAME) as T;
  const pgURL = ENV?.[pgURLName];

  if ('password' in PG) {
    log('warning', `⚠️ - Setting the password in the PG config is unsafe.`);
  }

  if (!('password' in PG) && !pgURL) {
    log('error', `❌ - No "${pgURLName}" env var set.`);
    throw new YError('E_BAD_PG_ENV', [pgURLName]);
  }

  const config = {
    ...PG,
    ...(pgURL ? parseConnectionURL(pgURL) : {}),
  };
  const pool = new Pool(config as PoolConfig);
  const pg = {
    query,
    queries,
    transaction,
  };
  const errorPromise = new Promise<void>((resolve, reject) => {
    pool.once('error', (err) => {
      const castedError = YError.wrap(err);
      log('error', 'Got a PG error:', castedError.stack as string);
      reject(castedError);
    });
  });
  log('warning', '🐘 - Initializing PG service...');

  return {
    service: pg,
    errorPromise,
    dispose: async () => {
      log('warning', '🐘 - Draining PG connections... 🐘');
      await pool.end();
      log('warning', '🐘 - PG connections drained ! 🐘');
    },
  };

  /**
   * Executes the given query
   * @return {String}   Query to execute
   * @return {Object}   Arguments hash for the query
   * @example
   * const { rows, fields } = await pg.query(
   *    'SELECT * FROM users WHERE user = $$userId',
   *    { userId: 1 }
   * );
   */
  async function query<T extends QueryResultRow>(
    query: PGQuery,
  ): Promise<QueryResult<T>> {
    return (await pg.queries<[T]>([query]))[0];
  }

  /**
   * Executes the given queries in parallel (using the connections pool)
   * @return {Array<String>}   Queries to execute
   * @return {Object}          Arguments hashes for the queries
   * @example
   * const [{ rows, fields }, { rows2, fields2 }] = await pg.queries([
   *    'SELECT * FROM users WHERE user = $$userId',
   *    'SELECT * FROM users WHERE user = $$userId',
   * ], { userId: 1 });
   */
  async function queries<T extends readonly QueryResultRow[]>(queries: {
    [K in keyof T]: PGQuery;
  }): Promise<{ [K in keyof T]: QueryResult<T[K]> }> {
    const client = await pool.connect();
    let results: QueryResult<T>[];

    try {
      results = await Promise.all(
        queries.map(async (query: PGQuery, index: number) => {
          try {
            return await client.query<T>(query);
          } catch (err) {
            throw castPGQueryError(
              err as DatabaseError,
              query.text,
              query.values,
              index,
            );
          }
        }),
      );
    } catch (err) {
      const queryError = pickYErrorWithCode(err as Error, 'E_PG_QUERY');
      const castedError = YError.cast(err as Error, 'E_PG_QUERIES', [
        queries.map((query: PGQuery) => query.text),
        queries.map((query: PGQuery) => query.values),
        queryError?.debug[2],
      ]);

      throw castedError;
    } finally {
      client.release();
    }
    return results as { [K in keyof T]: QueryResult<T[K]> };
  }

  /**
   * Executes the given queries in a single transaction
   * @return {Array<String>}   Queries to execute
   * @return {Object}          Arguments hashes for the queries
   * @example
   * const [, { rows, fields }] = await pg.transaction([
   *    'UPDATE users SET isActive = true WHERE user = $$userId',
   *    'SELECT * FROM users WHERE user = $$userId',
   * ], { userId: 1 });
   */
  async function transaction<T extends readonly QueryResultRow[]>(queries: {
    [K in keyof T]: PGQuery;
  }): Promise<{ [K in keyof T]: QueryResult<T[K]> }> {
    const client = await pool.connect();
    const results: QueryResult<T>[] = [];

    try {
      await client.query('BEGIN');
      try {
        for (let index = 0; index < queries.length; index++) {
          try {
            results[index] = await client.query<T>(queries[index]);
          } catch (err) {
            throw castPGQueryError(
              err as DatabaseError,
              queries[index].text,
              queries[index].values,
              index,
            );
          }
        }
      } catch (err) {
        const queryError = pickYErrorWithCode(err as Error, 'E_PG_QUERY');
        const castedError = YError.cast(err as Error, 'E_PG_TRANSACTION', [
          queries.map((query: PGQuery) => query.text),
          queries.map((query: PGQuery) => query.values),
          queryError?.debug[2],
        ]);

        await client.query('ROLLBACK');
        throw castedError;
      }
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    return results as { [K in keyof T]: QueryResult<T[K]> };
  }
}
