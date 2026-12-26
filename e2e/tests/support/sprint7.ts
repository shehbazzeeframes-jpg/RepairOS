import type { Page, Route } from '@playwright/test';
import { apiError, ME_NO_SHOP, mockApi, type MockApiState } from './mock-api';

/** Sprint 7 public-side mocks: sign-up config, pilot codes, early access, onboarding defaults, support. */
export const VALID_CODE = 'ABCD-1234';

export interface SiteMockOptions {
  me?: Parameters<typeof mockApi>[1]['me'];
  sessionCookie?: boolean;
  mode?: 'code' | 'open';
  earlyAccess?: 'ok' | 'rate' | 'fail';
  codeCheck?: 'ok' | 'rate';
  signUp?: 'ok' | 'code_invalid';
  lockedCountry?: 'US' | 'GB' | 'PK';
  support?: 'ok' | 'rate' | 'fail';
  handlers?: Parameters<typeof mockApi>[1]['handlers'];
}

const json = (route: Route, status: number, body: unknown, headers: Record<string, string> = {}) =>
  route.fulfill({ status, json: body, headers });

export async function mockSite(page: Page, o: SiteMockOptions = {}): Promise<MockApiState> {
  const holder: { state: MockApiState | null } = { state: null };
  const state = await mockApi(page, {
    me: o.me ?? null,
    sessionCookie: o.sessionCookie ?? false,
    handlers: {
      'GET /api/public/signup-config': (r) =>
        json(r, 200, { mode: o.mode ?? 'code', earlyAccess: true }),
      'POST /api/pilot-codes/check': (r, req) => {
        if (o.codeCheck === 'rate')
          return json(r, 429, apiError(429, 'RATE_LIMITED', 'Too many tries'));
        const body = req.postDataJSON() as { code: string };
        return body.code === VALID_CODE
          ? json(r, 200, { market: 'GB', complimentaryDays: 60 })
          : json(r, 400, apiError(400, 'PILOT_CODE_INVALID', 'This code is not valid'));
      },
      // SEC-06: sign-up answers `{ user }` without signing in; the page then calls sign-in/email.
      'POST /api/auth/sign-up/email': (r) =>
        o.signUp === 'code_invalid'
          ? json(r, 400, { code: 'PILOT_CODE_INVALID', message: 'This code is not valid' })
          : json(r, 200, { user: { id: 'usr_1', email: 'alex@fixitphones.co.uk', name: 'Alex Morgan' } }),
      'POST /api/auth/sign-in/email': (r) => {
        // Signed in from now on, with no shop yet (onboarding is next).
        if (holder.state) holder.state.me = ME_NO_SHOP;
        return json(r, 200, { redirect: false, user: { id: 'usr_1', email: 'alex@fixitphones.co.uk', name: 'Alex Morgan' } });
      },
      'POST /api/early-access': (r) =>
        o.earlyAccess === 'rate'
          ? json(r, 429, apiError(429, 'RATE_LIMITED', 'Too many'), { 'Retry-After': '3600' })
          : o.earlyAccess === 'fail'
            ? json(r, 500, apiError(500, 'INTERNAL', 'Boom'))
            : r.fulfill({ status: 204 }),
      'GET /api/onboarding/defaults': (r) =>
        json(r, 200, o.lockedCountry ? { lockedCountry: o.lockedCountry } : {}),
      'POST /api/support/requests': (r) =>
        o.support === 'rate'
          ? json(r, 429, apiError(429, 'RATE_LIMITED', 'Too many'), { 'Retry-After': '600' })
          : o.support === 'fail'
            ? json(r, 500, apiError(500, 'INTERNAL', 'Boom'))
            : json(r, 201, { id: 'sup_1' }),
      ...o.handlers,
    },
  });
  holder.state = state;
  return state;
}

export { ME_NO_SHOP };
