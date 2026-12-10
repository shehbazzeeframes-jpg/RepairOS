// A tiny stand-in for the API, reached only by the web SERVER (API_URL in the e2e build). Browser calls are still
// mocked with page.route; this answers the public page's server-side load so tests can check what the web server
// sends (H1 client IP + secret) and how it renders server-side (no-JS form, <html lang>, CSP).
//
//   PUT  /__ssr/<token>  body { status, body }   → scripted answer for GET /api/public/s/<token>
//   GET  /__ssr/<token>                          → { requests: [{ url, headers }] } seen for that token
//   anything else                                → 502 (the page then loads in the browser, as before)
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? process.env.SSR_API_PORT ?? 3101);
const scripts = new Map();
const seen = new Map();

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const control = /^\/__ssr\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
  if (url.pathname === '/__health') return send(res, 200, { ok: true });
  if (control && req.method === 'PUT') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      scripts.set(control[1], JSON.parse(raw));
      seen.set(control[1], []);
      send(res, 200, { ok: true });
    });
    return;
  }
  if (control) return send(res, 200, { requests: seen.get(control[1]) ?? [] });
  const page = /^\/api\/public\/s\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
  if (page && req.method === 'GET' && scripts.has(page[1])) {
    seen.get(page[1]).push({ url: req.url, headers: req.headers });
    const s = scripts.get(page[1]);
    return send(res, s.status, s.body);
  }
  return send(res, 502, { code: 'NO_API', message: 'Not mocked on the server side' });
}).listen(port, '127.0.0.1');
