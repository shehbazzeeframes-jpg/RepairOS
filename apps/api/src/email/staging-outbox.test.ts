import type { RecordedEmail } from '@repairos/email';
import { describe, expect, it } from 'vitest';
import type { AuthContext } from '../auth/auth-context';
import type { AppConfig } from '../config';
import { DevOutboxController, isStagingOutboxEnabled } from './dev-outbox.controller';
import { canReadRecordedEmail, STAGING_OUTBOX_KEY } from './staging-outbox.store';

const item = (over: Partial<RecordedEmail>): RecordedEmail => ({
  id: 'staging_1',
  to: 'new.hire@demo.test',
  subject: 'Invite',
  text: 'link',
  html: '<a>link</a>',
  createdAt: '2026-12-18T00:00:00.000Z',
  shopId: 'shop_a',
  ...over,
});

const auth = (email: string): AuthContext => ({ user: { id: 'u1', name: 'U', email }, sessionId: 's', activeShop: null, accessRemovedShopId: null });

function controller(items: RecordedEmail[], memberships: { shopId: string; role: string; status: string }[], config: Partial<AppConfig> = {}) {
  const cfg = { staging: true, devOutbox: false, nodeEnv: 'production', email: { provider: 'disabled' }, ...config } as AppConfig;
  const redis = {
    redis: {
      lrange: async (key: string) => (key === STAGING_OUTBOX_KEY ? items.map((i) => JSON.stringify(i)) : []),
    },
  };
  const prisma = { membershipsOf: async () => memberships };
  return new DevOutboxController(cfg, redis as never, prisma as never);
}

describe('staging outbox (EMAIL_PROVIDER=disabled with REPAIROS_ENV=staging)', () => {
  it('is on only for staging with the disabled provider', () => {
    expect(isStagingOutboxEnabled({ staging: true, email: { provider: 'disabled' } as AppConfig['email'] })).toBe(true);
    expect(isStagingOutboxEnabled({ staging: false, email: { provider: 'disabled' } as AppConfig['email'] })).toBe(false);
    expect(isStagingOutboxEnabled({ staging: true, email: { provider: 'resend' } as AppConfig['email'] })).toBe(false);
  });

  it('shows an email to its addressee or to an owner/manager of its shop, nobody else', () => {
    const viewer = (email: string, managedShopIds: string[] = []) => ({ email, managedShopIds });
    expect(canReadRecordedEmail(item({}), viewer('New.Hire@demo.test'))).toBe(true);
    expect(canReadRecordedEmail(item({}), viewer('owner@demo.test', ['shop_a']))).toBe(true);
    expect(canReadRecordedEmail(item({}), viewer('owner@demo.test', ['shop_b']))).toBe(false);
    // Password reset (no shop): only the addressee.
    expect(canReadRecordedEmail(item({ shopId: null }), viewer('owner@demo.test', ['shop_a']))).toBe(false);
  });

  it('requires sign-in and filters by membership (active owners/managers only)', async () => {
    const items = [item({ id: 'a' }), item({ id: 'b', shopId: 'shop_b' }), item({ id: 'c', to: 'tech@demo.test', shopId: null })];
    const c = controller(items, [
      { shopId: 'shop_a', role: 'MANAGER', status: 'ACTIVE' },
      { shopId: 'shop_b', role: 'OWNER', status: 'DEACTIVATED' },
    ]);
    await expect(c.list(null)).rejects.toMatchObject({ response: { statusCode: 401 } });
    const { items: mine } = await c.list(auth('manager@demo.test'));
    expect(mine.map((i) => i.id)).toEqual(['a']);
    expect(mine[0]).toMatchObject({ channel: 'email' });
    expect(mine[0]).not.toHaveProperty('shopId');
    await expect(c.get('b', auth('manager@demo.test'))).rejects.toMatchObject({ response: { statusCode: 404 } });
    expect((await c.get('c', auth('tech@demo.test'))).id).toBe('c');

    const tech = controller(items, [{ shopId: 'shop_a', role: 'TECHNICIAN', status: 'ACTIVE' }]);
    expect((await tech.list(auth('tech@demo.test'))).items.map((i) => i.id)).toEqual(['c']);
  });

  it('is a 404 in a real production deployment (not staging)', async () => {
    const c = controller([item({})], [], { staging: false, email: { provider: 'resend' } as AppConfig['email'] });
    await expect(c.list(auth('new.hire@demo.test'))).rejects.toMatchObject({ response: { statusCode: 404 } });
  });
});
