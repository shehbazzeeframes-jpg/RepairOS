#!/usr/bin/env node
/**
 * Reads PrismaService's PERF-01 counters (roundTrips, transactions, standaloneOps, statementCount) from running
 * load-test API processes through the Node inspector, without any API code or endpoint for it.
 *
 * Needs the APIs started with LT_API_NODE_OPTIONS=--inspect=0.0.0.0:9229 (docker-compose.yml). The inspector port is
 * only reachable inside the compose network, so run this from a container on it:
 *   loadtest/counters.sh            # prints one JSON line per API: {"host":"lt-api1","roundTrips":…,…}
 * Local Docker only: refuses any host that is not a load-test service.
 */
import { lookup } from 'node:dns/promises';

const hosts = (process.argv[2] ?? 'lt-api1,lt-api2').split(',');
const FIELDS = ['roundTrips', 'transactions', 'standaloneOps', 'statementCount'];

async function cdp(host) {
  if (!/^lt-[a-z0-9-]+$/.test(host)) throw new Error(`refusing non-load-test host ${host}`);
  // The inspector only answers Host headers that are an IP or localhost (DNS-rebinding guard).
  const { address } = await lookup(host, { family: 4 });
  const list = await (await fetch(`http://${address}:9229/json/list`)).json();
  const ws = new WebSocket(list[0].webSocketDebuggerUrl.replace(/\/\/[^/]+/, `//${address}:9229`));
  await new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = fail;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      const n = ++id;
      pending.set(n, (msg) =>
        msg.error ? fail(new Error(`${method}: ${msg.error.message}`)) : ok(msg.result),
      );
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  return { send, close: () => ws.close() };
}

async function read(host) {
  const { send, close } = await cdp(host);
  try {
    // The API is one bundle, so the class isn't require()-able: find it among all functions by name.
    const fnProto = await send('Runtime.evaluate', { expression: 'Function.prototype' });
    const fns = await send('Runtime.queryObjects', { prototypeObjectId: fnProto.result.objectId });
    const proto = await send('Runtime.callFunctionOn', {
      objectId: fns.objects.objectId,
      functionDeclaration:
        'function () { const c = this.find((f) => f.name === "PrismaService" && f.prototype); return c && c.prototype; }',
    });
    if (!proto.result.objectId) throw new Error('PrismaService class not found');
    const insts = await send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId });
    const out = await send('Runtime.callFunctionOn', {
      objectId: insts.objects.objectId,
      functionDeclaration: `function () { return JSON.stringify(this.map((s) => ({ ${FIELDS.map((f) => `${f}: s.${f}`).join(', ')} }))); }`,
      returnByValue: true,
    });
    const rows = JSON.parse(out.result.value);
    return { host, instances: rows.length, ...rows[0] };
  } finally {
    close();
  }
}

for (const h of hosts) {
  try {
    console.log(JSON.stringify({ at: new Date().toISOString(), ...(await read(h)) }));
  } catch (e) {
    console.log(JSON.stringify({ host: h, error: String(e.message ?? e) }));
  }
}
