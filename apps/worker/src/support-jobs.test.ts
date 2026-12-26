import { EARLY_ACCESS_EMAIL_MAX_ATTEMPTS, SUPPORT_EMAIL_MAX_ATTEMPTS, type SupportRequestStoredContext } from '@repairos/contracts';
import { describe, expect, it, vi } from 'vitest';
import { earlyAccessEmailRetryDeps, earlyAccessInboxMessage, supportEmailRetryDeps, supportInboxMessage } from './support-jobs';

const context: SupportRequestStoredContext = {
  shopId: 'shop_1',
  shopName: 'Fix-It',
  role: 'OWNER',
  market: 'US',
  billingState: 'TRIALING',
  path: '/tickets/abc',
  appVersion: 'web-1',
  apiVersion: 'abc123',
  browser: null,
  lastErrorRequestId: null,
};
const request = {
  id: 'sr_1',
  shopId: 'shop_1',
  userId: 'u_1',
  topic: 'BROKEN',
  message: 'The printer prints blank receipts.',
  context,
  createdAt: new Date('2026-12-20T10:00:00Z'),
  previousAttempts: 1,
  user: { name: 'Sam Owner', email: 'sam@example.com' },
};

describe('support-email retry (Sprint 7, CS1)', () => {
  it('builds the support-inbox email from the stored row: reply-to the requester, topic label, context rows, request id', () => {
    const m = supportInboxMessage('support@example.com', request);
    expect(m).toMatchObject({ to: 'support@example.com', replyTo: 'sam@example.com' });
    expect(m.subject).toMatch(/^\[Support\] Something's broken: The printer prints blank receipts\./);
    expect(m.text).toContain('Shop: Fix-It (shop_1)');
    expect(m.text).toContain('Role: Owner');
    expect(m.text).toContain('Request sr_1');
    expect(m.text).toContain('Browser: —');
  });

  it('a deleted account: no reply-to, a placeholder name', () => {
    const m = supportInboxMessage('support@example.com', { ...request, user: null });
    expect(m.replyTo).toBeUndefined();
    expect(m.text).toContain('A former user');
  });

  it('deps: the contracts bounds and a send through the provider (throws on failure so the attempt stays unsent)', async () => {
    const send = vi.fn().mockResolvedValueOnce({ id: 'm1' }).mockRejectedValueOnce(new Error('provider down'));
    const deps = supportEmailRetryDeps('support@example.com', { send }, { warn: vi.fn() });
    expect(deps).toMatchObject({ maxAttempts: SUPPORT_EMAIL_MAX_ATTEMPTS, minAgeMinutes: 15, maxAgeDays: 14 });
    await deps.send(request);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: 'support@example.com' }), { shopId: 'shop_1' });
    await expect(deps.send(request)).rejects.toThrow('provider down');
  });
});

describe('early-access email retry (Sprint 7 review)', () => {
  const ea = {
    id: 'ea_1',
    name: 'Erin',
    shopName: 'Erin Repairs',
    email: 'erin@example.com',
    country: 'PK',
    currentTool: null,
    staffCount: '2-5',
    createdAt: new Date('2026-12-20T10:00:00Z'),
    previousAttempts: 1,
  };

  it('builds the support-inbox email from the stored row (reply-to the requester)', () => {
    const m = earlyAccessInboxMessage('support@example.com', ea);
    expect(m).toMatchObject({ to: 'support@example.com', replyTo: 'erin@example.com' });
    expect(m.subject).toBe('[Early access] Erin Repairs (PK)');
    expect(m.text).toContain('Current tool: —');
  });

  it('deps: the contracts bounds and a send through the provider (throws on failure)', async () => {
    const send = vi.fn().mockResolvedValueOnce({ id: 'm1' }).mockRejectedValueOnce(new Error('provider down'));
    const deps = earlyAccessEmailRetryDeps('support@example.com', { send }, { warn: vi.fn() });
    expect(deps).toMatchObject({ maxAttempts: EARLY_ACCESS_EMAIL_MAX_ATTEMPTS, minAgeMinutes: 15, maxAgeDays: 14 });
    await deps.send(ea);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: 'support@example.com' }), { shopId: null });
    await expect(deps.send(ea)).rejects.toThrow('provider down');
  });
});
