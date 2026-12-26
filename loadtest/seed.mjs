#!/usr/bin/env node
/**
 * Load-test seed (story §2.4): N shops created through the real API of the load-test stack (so every row is exactly
 * what the app itself writes), then bulk history for the "large" shops in SQL (the generate_series approach of
 * packages/db/scripts/seed-perf.ts, per shop). Writes loadtest/.data/fixtures.json for the k6 scripts.
 *
 *   node loadtest/seed.mjs --shops 100 [--large 10] [--tickets 20] [--large-customers 5000] [--large-tickets 10000]
 *
 * Refuses anything but a local/Docker target (LOADTEST_API host must be localhost/127.0.0.1/a compose service), and
 * a database URL that is not the load-test one. No dependencies: Node 22 fetch + the psql CLI.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const SHOPS = Number(arg('shops', '100'));
const LARGE = Number(arg('large', '10'));
const TICKETS = Number(arg('tickets', '20'));
const TOKENS_PER_SHOP = Number(arg('tokens', '20'));
const LARGE_CUSTOMERS = Number(arg('large-customers', '5000'));
const LARGE_TICKETS = Number(arg('large-tickets', '10000'));
const API = (process.env.LOADTEST_API ?? 'http://localhost:54080').replace(/\/$/, '');
const ORIGIN = process.env.LOADTEST_ORIGIN ?? 'https://lt-web:3000';
const DB = process.env.LOADTEST_DATABASE_URL ?? `postgresql://repairos:loadtest@localhost:55432/${process.env.LT_DB ?? 'repairos_loadtest'}`;
export const PASSWORD = 'Loadtest-Pass-123!';

const host = new URL(API).hostname;
if (!['localhost', '127.0.0.1', 'lt-lb', 'host.docker.internal'].includes(host) && process.env.LOADTEST_I_KNOW !== 'staging-smoke') {
  console.error(`[seed] refusing to seed ${API}: load tests run against the local Docker stack only (story G12).`);
  process.exit(2);
}
if (!/^\/repairos_(loadtest|s7lt)\w*$/.test(new URL(DB).pathname)) {
  console.error('[seed] refusing: LOADTEST_DATABASE_URL must point at a load-test database (repairos_loadtest*, repairos_s7lt*).');
  process.exit(2);
}

const COUNTRIES = (i) => (i % 10 < 6 ? 'US' : i % 10 < 9 ? 'GB' : 'PK');
const CURRENCY = { US: 'USD', GB: 'GBP', PK: 'PKR' };
const PHONE = {
  US: (n) => `+1212${400 + (n % 500)}${String(n % 10000).padStart(4, '0')}`,
  GB: (n) => `+447911${String(n % 1000000).padStart(6, '0')}`,
  PK: (n) => `+92300${String(1000000 + (n % 8999999)).padStart(7, '0')}`,
};

/** Minimal cookie-keeping client. */
function client() {
  const jar = new Map();
  let shopId = null;
  const call = async (method, path, body, extra = {}) => {
    const headers = { Origin: ORIGIN, Accept: 'application/json', ...extra };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (shopId) headers['X-Shop-Id'] = shopId;
    const res = await fetch(`${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(';');
      const eq = pair.indexOf('=');
      jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    if (res.status >= 400) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
    return json;
  };
  return {
    call,
    cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
    setShop: (id) => (shopId = id),
  };
}

function psql(sql) {
  return execFileSync('psql', [DB, '-v', 'ON_ERROR_STOP=1', '-qtA', '-c', sql], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

async function seedShop(i) {
  const country = COUNTRIES(i);
  const currency = CURRENCY[country];
  const email = `lt-owner-${i}@loadtest.test`;
  const c = client();
  const signUp = await c.call('POST', '/api/auth/sign-up/email', { name: `Load Owner ${i}`, email, password: PASSWORD });
  // SEC-06 (Sprint 7): sign-up never signs in (same answer for new and existing emails); sign in like the web app.
  await c.call('POST', '/api/auth/sign-in/email', { email, password: PASSWORD });
  const shop = await c.call('POST', '/api/shops', { name: `Load Shop ${i}`, country });
  c.setShop(shop.id);
  const statuses = (await c.call('GET', '/api/ticket-statuses')).items.map((s) => ({ id: s.id, name: s.name, category: s.category }));
  const price = (amountMinor) => ({ amountMinor: currency === 'PKR' ? amountMinor * 100 : amountMinor, currency });
  const part = await c.call('POST', '/api/products', { name: 'Screen (load test)', sku: `LT-SCR-${i}`, kind: 'PART', price: price(8000), cost: price(3000), openingStock: 99999 });
  const retail = await c.call('POST', '/api/products', { name: 'Case (load test)', sku: `LT-CASE-${i}`, kind: 'ACCESSORY', price: price(2000), cost: price(800), openingStock: 99999 });
  const registers = (await c.call('GET', '/api/registers')).items;
  const session = await c.call('POST', `/api/registers/${registers[0].id}/sessions`, { openingFloatMinor: 10000 }, { 'Idempotency-Key': randomUUID() });

  const n = i < LARGE ? TICKETS * 3 : TICKETS;
  const tickets = [];
  for (let k = 0; k < n; k++) {
    const t = await c.call('POST', '/api/tickets', {
      newCustomer: { firstName: 'Load', lastName: `Customer ${i}-${k}`, phones: [{ number: PHONE[country](i * 1000 + k) }] },
      newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13' },
      issues: [{ code: 'SCREEN_CRACKED' }],
    }, { 'Idempotency-Key': randomUUID() });
    tickets.push({ id: t.id, number: t.number, customerId: t.customer.id, deviceId: t.device.id });
  }
  const tokens = [];
  for (const t of tickets.slice(0, TOKENS_PER_SHOP)) {
    const link = await c.call('POST', `/api/tickets/${t.id}/public-link/copy`);
    tokens.push(new URL(link.url).pathname.split('/').pop());
  }
  return {
    index: i,
    country,
    currency,
    shopId: shop.id,
    userId: signUp.user.id,
    email,
    statuses,
    partId: part.id,
    retailId: retail.id,
    sessionId: session.id,
    tickets,
    tokens,
    large: i < LARGE,
  };
}

/** Bulk closed history for a large shop (seed-perf's generator, parameterised by shop). */
function bulkHistory(s) {
  const p = `lt${s.index}`;
  const custN = LARGE_CUSTOMERS;
  const ticketN = LARGE_TICKETS;
  const cc = s.country === 'US' ? '+1212' : s.country === 'GB' ? '+4477' : '+92300';
  psql(`
    INSERT INTO customers (id, "shopId", kind, "firstName", "lastName", "displayName", tags, "preferredChannel", "lastVisitAt", "createdAt", "updatedAt")
    SELECT '${p}_c_' || g, '${s.shopId}', 'PERSON',
           (ARRAY['James','Maria','Robert','Aisha','Kevin','Emily','Usman','Fatima','Wei','Priya'])[1 + (g * 7) % 10],
           (ARRAY['Smith','Garcia','Khan','Patel','Lee','Brown','Ahmed','Silva','Rossi','Kim'])[1 + (g * 13) % 10] || ' ' || (g % 97),
           (ARRAY['James','Maria','Robert','Aisha','Kevin','Emily','Usman','Fatima','Wei','Priya'])[1 + (g * 7) % 10] || ' ' ||
           (ARRAY['Smith','Garcia','Khan','Patel','Lee','Brown','Ahmed','Silva','Rossi','Kim'])[1 + (g * 13) % 10] || ' ' || (g % 97),
           '{}'::text[], 'SMS', now() - (g % 700) * interval '1 day', now() - (g % 900) * interval '1 day', now()
    FROM generate_series(1, ${custN}) g;
    INSERT INTO customer_phones (id, "shopId", "customerId", e164, digits, "isPrimary", "isWhatsapp", position, "updatedAt")
    SELECT '${p}_p_' || g, '${s.shopId}', '${p}_c_' || g,
           '${cc}' || lpad(((g * 7919) % 10000000)::text, 7, '0'), replace('${cc}', '+', '') || lpad(((g * 7919) % 10000000)::text, 7, '0'),
           true, true, 0, now()
    FROM generate_series(1, ${custN}) g;
    INSERT INTO devices (id, "shopId", "customerId", type, brand, model, imei, "lockType", "createdAt", "updatedAt")
    SELECT '${p}_d_' || g, '${s.shopId}', '${p}_c_' || (1 + (g - 1) % ${custN}), 'PHONE',
           (ARRAY['Apple','Samsung','Google'])[1 + g % 3], (ARRAY['iPhone 13','Galaxy S23','Pixel 8'])[1 + g % 3],
           '35' || lpad(((g::bigint * 982451653 + ${s.index}) % 10000000000000)::text, 13, '0'), 'NONE', now() - (g % 900) * interval '1 day', now()
    FROM generate_series(1, ${custN}) g;
    WITH st AS (SELECT max(id) FILTER (WHERE name = 'Collected') AS collected FROM ticket_statuses WHERE "shopId" = '${s.shopId}')
    INSERT INTO tickets (id, "shopId", number, "statusId", "statusCategory", priority, "customerId", "deviceId", "assigneeUserId",
                         currency, "estimateMinor", "dueAt", "closedAt", "createdAt", "updatedAt")
    SELECT '${p}_t_' || g, '${s.shopId}', 100000 + g, st.collected, 'CLOSED', 'NORMAL', '${p}_c_' || (1 + (g - 1) % ${custN}),
           '${p}_d_' || (1 + (g - 1) % ${custN}), '${s.userId}', '${s.currency}', 4900, now() - ((${ticketN} - g) * interval '50 minutes') + interval '2 days',
           now() - ((${ticketN} - g) * interval '50 minutes') + interval '3 days', now() - ((${ticketN} - g) * interval '50 minutes'), now()
    FROM generate_series(1, ${ticketN}) g, st;
    INSERT INTO ticket_issues (id, "shopId", "ticketId", code, label)
    SELECT '${p}_i_' || g, '${s.shopId}', '${p}_t_' || g, 'SCREEN_CRACKED', 'Screen cracked' FROM generate_series(1, ${ticketN}) g;
    UPDATE shop_ticket_settings SET "nextNumber" = GREATEST("nextNumber", ${100001 + ticketN}) WHERE "shopId" = '${s.shopId}';
  `);
}

async function inBatches(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

const t0 = Date.now();
// Start from an empty load-test database every time (guarded above: repairos_loadtest only), keeping migrations.
psql(`DO $$ DECLARE t text; BEGIN
  SELECT string_agg(format('%I', tablename), ', ') INTO t FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations';
  IF t IS NOT NULL THEN EXECUTE 'TRUNCATE ' || t || ' RESTART IDENTITY CASCADE'; END IF;
END $$;`);
console.log(`[seed] ${SHOPS} shops (${LARGE} large) via ${API}`);
const shops = await inBatches([...Array(SHOPS).keys()], 10, async (i) => {
  const s = await seedShop(i);
  if ((i + 1) % 10 === 0) console.log(`[seed] ${i + 1}/${SHOPS} shops`);
  return s;
});
for (const s of shops.filter((x) => x.large)) {
  const t = Date.now();
  bulkHistory(s);
  console.log(`[seed] bulk history for shop ${s.index}: ${LARGE_CUSTOMERS} customers, ${LARGE_TICKETS} closed tickets (${((Date.now() - t) / 1000).toFixed(1)} s)`);
}
psql('VACUUM ANALYZE customers, customer_phones, devices, tickets, ticket_issues');
mkdirSync(join(HERE, '.data'), { recursive: true });
writeFileSync(join(HERE, '.data', 'fixtures.json'), JSON.stringify({ createdAt: new Date().toISOString(), password: PASSWORD, origin: ORIGIN, shops }, null, 1));
console.log(`[seed] done in ${((Date.now() - t0) / 1000).toFixed(0)} s → loadtest/.data/fixtures.json (${shops.reduce((a, s) => a + s.tokens.length, 0)} status tokens)`);
