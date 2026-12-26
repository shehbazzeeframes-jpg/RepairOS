#!/usr/bin/env node
/**
 * Samples a load-test API's CPU for N seconds through the Node inspector and prints self time grouped by package
 * (node_modules/<pkg>), the API bundle, Node internals and GC, plus the top functions. Needs the APIs started with
 * LT_API_NODE_OPTIONS=--inspect=0.0.0.0:9229. Run inside the compose network (loadtest/cpu-profile.sh).
 *   node cpu-profile.mjs lt-api1 30
 */
import { lookup } from 'node:dns/promises';

const [host = 'lt-api1', secs = '30'] = process.argv.slice(2);
if (!/^lt-[a-z0-9-]+$/.test(host)) throw new Error(`refusing non-load-test host ${host}`);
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
  const d = JSON.parse(m.data);
  if (pending.has(d.id)) {
    pending.get(d.id)(d);
    pending.delete(d.id);
  }
};
const send = (method, params = {}) =>
  new Promise((ok) => {
    const n = ++id;
    pending.set(n, ok);
    ws.send(JSON.stringify({ id: n, method, params }));
  });

await send('Profiler.enable');
await send('Profiler.setSamplingInterval', { interval: 1000 });
await send('Profiler.start');
await new Promise((r) => setTimeout(r, Number(secs) * 1000));
const { result } = await send('Profiler.stop');
ws.close();

const p = result.profile;
const dt = (p.endTime - p.startTime) / 1000; // ms
const self = new Map();
const counts = new Map();
for (const s of p.samples) counts.set(s, (counts.get(s) ?? 0) + 1);
const total = p.samples.length;
const groupOf = (cf) => {
  const u = cf.url || '';
  if (!u)
    return cf.functionName === '(idle)'
      ? '(idle)'
      : cf.functionName.startsWith('(')
        ? cf.functionName
        : '(native/node)';
  const m = u.match(/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/);
  if (m) return m[1];
  if (u.includes('apps/api/dist')) return 'apps/api bundle (incl. bundled @repairos/*)';
  if (u.startsWith('node:')) return 'node internals';
  return u.slice(-60);
};
const groups = new Map();
const fns = new Map();
for (const n of p.nodes) {
  const c = counts.get(n.id) ?? 0;
  if (!c) continue;
  const g = groupOf(n.callFrame);
  groups.set(g, (groups.get(g) ?? 0) + c);
  const f = `${n.callFrame.functionName || '(anonymous)'} ${groupOf(n.callFrame)}`;
  fns.set(f, (fns.get(f) ?? 0) + c);
}
const pct = (c) => ((100 * c) / total).toFixed(1).padStart(5);
console.log(
  `${host}: ${total} samples over ${(dt / 1000).toFixed(1)} s (main thread only; the Prisma engine's own threads are not sampled)`,
);
for (const [g, c] of [...groups].sort((a, b) => b[1] - a[1]).slice(0, 15))
  console.log(`  ${pct(c)} %  ${g}`);
console.log('top functions (self):');
for (const [f, c] of [...fns].sort((a, b) => b[1] - a[1]).slice(0, 20))
  console.log(`  ${pct(c)} %  ${f}`);
