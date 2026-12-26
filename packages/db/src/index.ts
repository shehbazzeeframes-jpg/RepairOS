import { type Prisma, PrismaClient } from '@prisma/client';

export * from '@prisma/client';
export * from './erase';
export * from './maintenance';
export * from './field-crypto';
export * from './models';
export * from './scope-args';
export * from './retry';
export * from './search';
export * from './session-auth';
export * from './storage-cleanup';
export * from './support-emails';
export * from './early-access-emails';
export * from './import-sweep';
export * from './tenant';
export * from './tickets';

/**
 * Creates a Prisma client. Pass the app-role URL (APP_DATABASE_URL) in the API so RLS applies;
 * migrations and seed use DATABASE_URL (table owner).
 */
/** One executed statement (Prisma `query` event): the SQL text with `$n` placeholders (never the parameters). */
export interface QueryEventInfo {
  query: string;
  durationMs: number;
}

/**
 * `onQuery` (Sprint 6 P4.3/P4.6): called after every statement; the API uses it for the `ALERT slow-query` log and the
 * statement-count test helper.
 */
export function createPrismaClient(
  url?: string,
  options: { log?: ('query' | 'info' | 'warn' | 'error')[]; onQuery?: (e: QueryEventInfo) => void } = {},
): PrismaClient {
  const levels = options.log ?? ['warn', 'error'];
  if (!options.onQuery) return new PrismaClient({ datasourceUrl: url, log: levels });
  const log: Prisma.LogDefinition[] = [...levels.map((level) => ({ level, emit: 'stdout' as const })), { level: 'query', emit: 'event' }];
  const client = new PrismaClient({ datasourceUrl: url, log });
  const onQuery = options.onQuery;
  client.$on('query', (e: Prisma.QueryEvent) => onQuery({ query: e.query, durationMs: e.duration }));
  return client as unknown as PrismaClient;
}
export * from './database-url';
export * from './stock';
export * from './po-coverage';
export * from './inventory-jobs';
export * from './sales';
export * from './billing';
export * from './reports';
