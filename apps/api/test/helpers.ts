import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@repairos/db';
import request from 'supertest';
import { createApp, type CreateAppOptions } from '../src/app.factory';
import { type AppConfig, loadConfig } from '../src/config';

export const APP_URL = 'http://localhost:3000';

/** One outbox directory per test file (tests send email synchronously into it). */
export const TEST_OUTBOX_DIR = mkdtempSync(join(tmpdir(), 'repairos-outbox-'));

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const appDbUrl = process.env.APP_DATABASE_URL_TEST;
  if (!appDbUrl) throw new Error('APP_DATABASE_URL_TEST must be set');
  return {
    ...loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      APP_URL,
      APP_DATABASE_URL: appDbUrl,
      LOG_LEVEL: 'silent',
      AUTH_RATE_LIMIT_MAX: '1000',
      INVITE_PREVIEW_RATE_LIMIT: '1000',
      RESEND_API_KEY: '',
      EMAIL_OUTBOX_DIR: TEST_OUTBOX_DIR,
      EMAIL_DELIVERY: 'sync',
      DEV_OUTBOX: '1',
      MESSAGING_SMS_PROVIDER: 'outbox',
      MESSAGING_WHATSAPP_PROVIDER: 'outbox',
      MESSAGING_OUTBOX_DIR: TEST_OUTBOX_DIR,
      MESSAGE_DISPATCH: 'sync',
      RATE_LIMIT_PREFIX: `rl-test-${randomUUID()}`,
      PUBLIC_WEBHOOK_BASE_URL: 'https://api.repairos.test',
      RESEND_WEBHOOK_SECRET: `whsec_${Buffer.from('repairos-test-resend-webhook-secret').toString('base64')}`,
    }),
    ...overrides,
  };
}

export async function createTestApp(overrides: Partial<AppConfig> = {}, options: CreateAppOptions = {}): Promise<NestExpressApplication> {
  return createApp(testConfig(overrides), options);
}

export type Agent = ReturnType<typeof request.agent>;

/** A cookie-keeping client that sends the web app's Origin (as the same-origin proxy does). */
export function agentFor(app: NestExpressApplication): Agent {
  return request.agent(app.getHttpServer()).set('Origin', APP_URL);
}

export function uniqueEmail(prefix = 'user'): string {
  return `${prefix}-${randomUUID().slice(0, 8)}@test.repairos.dev`;
}

export const TEST_PASSWORD = 'Password123!';

let verifyDb: PrismaClient | null = null;
/** Owner connection used only to mark test users' emails verified (AS4). */
function adminForVerify(): PrismaClient {
  if (!verifyDb) {
    const url = process.env.DATABASE_URL_TEST;
    if (!url) throw new Error('DATABASE_URL_TEST must be set');
    verifyDb = new PrismaClient({ datasourceUrl: url });
  }
  return verifyDb;
}

/**
 * Signs up and signs in (sign-up no longer signs in: SEC-06). The email is marked verified unless
 * `{ verified: false }` (AS4: Subscribe and Invite need it).
 */
export async function signUp(agent: Agent, name = 'Test User', email = uniqueEmail(), opts: { verified?: boolean; pilotCode?: string } = {}) {
  const res = await agent
    .post('/api/auth/sign-up/email')
    .send({ name, email, password: TEST_PASSWORD, ...(opts.pilotCode ? { pilotCode: opts.pilotCode } : {}) });
  if (res.status !== 200) throw new Error(`sign-up failed: ${res.status} ${JSON.stringify(res.body)}`);
  const userId = (res.body as { user: { id: string } }).user.id;
  if (opts.verified !== false) await adminForVerify().user.update({ where: { id: userId }, data: { emailVerified: true } });
  const signIn = await agent.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD });
  if (signIn.status !== 200) throw new Error(`sign-in after sign-up failed: ${signIn.status} ${JSON.stringify(signIn.body)}`);
  return { email, userId };
}
