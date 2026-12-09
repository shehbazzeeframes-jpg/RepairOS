import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { findRepoRoot, isDevNodeEnv, requireNodeEnv } from '@repairos/email';
import { DEFAULT_MAX_UPLOAD_BYTES } from './image';
import { LocalDiskStorageProvider } from './local';
import type { StorageProvider } from './provider';
import { r2Endpoint, S3StorageProvider, type S3StorageOptions } from './s3';

export interface S3Config {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string | null;
  region: string;
  forcePathStyle: boolean;
}

export interface LocalStorageConfig {
  rootDir: string;
  signingSecret: string;
  /** True when no STORAGE_SIGNING_SECRET was set and a per-process random one is used (URLs die on restart). */
  ephemeralSecret: boolean;
  publicBaseUrl: string;
}

export interface StorageConfig {
  provider: 's3' | 'local';
  maxUploadBytes: number;
  s3: S3Config | null;
  local: LocalStorageConfig | null;
}

/** Path of the API route that will serve local-disk signed URLs (the API wires it in Sprint 3). */
export const LOCAL_STORAGE_ROUTE = '/api/storage/local';

const v = (env: NodeJS.ProcessEnv, key: string): string | null => env[key]?.trim() || null;

/**
 * Reads the storage env (see .env.example, "File storage").
 * - development/test: STORAGE_PROVIDER defaults to `local` (files in `<repo>/.storage/`, gitignored).
 * - any other NODE_ENV: STORAGE_PROVIDER must be `s3` with bucket and keys (the process refuses to start
 *   otherwise); local disk is refused because it is neither durable nor shared between instances.
 */
export function loadStorageConfig(env: NodeJS.ProcessEnv = process.env): StorageConfig {
  const nodeEnv = requireNodeEnv(env);
  const dev = isDevNodeEnv(nodeEnv);
  const raw = v(env, 'STORAGE_PROVIDER')?.toLowerCase() ?? (dev ? 'local' : null);
  if (raw === null) throw new Error('Missing required environment variable STORAGE_PROVIDER (s3; see .env.example)');
  if (raw !== 's3' && raw !== 'local') throw new Error(`STORAGE_PROVIDER must be s3 or local (got "${raw}")`);
  if (raw === 'local' && !dev) throw new Error(`STORAGE_PROVIDER=local is only allowed in development/test (NODE_ENV=${nodeEnv})`);

  const maxRaw = v(env, 'STORAGE_MAX_UPLOAD_BYTES');
  const maxUploadBytes = maxRaw === null ? DEFAULT_MAX_UPLOAD_BYTES : Number(maxRaw);
  if (!Number.isInteger(maxUploadBytes) || maxUploadBytes < 1024) throw new Error('STORAGE_MAX_UPLOAD_BYTES must be an integer ≥ 1024');

  if (raw === 's3') {
    const missing = ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'].filter((k) => !v(env, k));
    const endpoint = v(env, 'S3_ENDPOINT') ?? (v(env, 'R2_ACCOUNT_ID') ? r2Endpoint(v(env, 'R2_ACCOUNT_ID') as string) : null);
    if (missing.length) throw new Error(`Missing required environment variable ${missing.join(', ')}: STORAGE_PROVIDER=s3 (see .env.example)`);
    return {
      provider: 's3',
      maxUploadBytes,
      local: null,
      s3: {
        bucket: v(env, 'S3_BUCKET') as string,
        accessKeyId: v(env, 'S3_ACCESS_KEY_ID') as string,
        secretAccessKey: v(env, 'S3_SECRET_ACCESS_KEY') as string,
        endpoint,
        region: v(env, 'S3_REGION') ?? 'auto',
        forcePathStyle: v(env, 'S3_FORCE_PATH_STYLE') === 'true',
      },
    };
  }

  const secret = v(env, 'STORAGE_SIGNING_SECRET');
  if (secret !== null && secret.length < 32) throw new Error('STORAGE_SIGNING_SECRET must be at least 32 characters (openssl rand -base64 32)');
  const apiUrl = (v(env, 'API_URL') ?? 'http://localhost:4000').replace(/\/$/, '');
  return {
    provider: 'local',
    maxUploadBytes,
    s3: null,
    local: {
      rootDir: v(env, 'STORAGE_LOCAL_DIR') ?? join(findRepoRoot(), '.storage'),
      signingSecret: secret ?? randomBytes(32).toString('base64'),
      ephemeralSecret: secret === null,
      publicBaseUrl: v(env, 'STORAGE_PUBLIC_BASE_URL') ?? `${apiUrl}${LOCAL_STORAGE_ROUTE}`,
    },
  };
}

export function createStorageProvider(config: StorageConfig, deps: Pick<S3StorageOptions, 'requestHandler'> = {}): StorageProvider {
  if (config.provider === 's3' && config.s3) {
    const s = config.s3;
    return new S3StorageProvider({
      bucket: s.bucket,
      accessKeyId: s.accessKeyId,
      secretAccessKey: s.secretAccessKey,
      endpoint: s.endpoint ?? undefined,
      region: s.region,
      forcePathStyle: s.forcePathStyle,
      requestHandler: deps.requestHandler,
    });
  }
  const l = config.local as LocalStorageConfig;
  return new LocalDiskStorageProvider({ rootDir: l.rootDir, signingSecret: l.signingSecret, publicBaseUrl: l.publicBaseUrl });
}
