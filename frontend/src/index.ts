// YTJam frontend server: serves the static web app and proxies /api/* to the Go backend.
import { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import path from 'node:path';

const FRONTEND_DIR = path.resolve(import.meta.dir, '..');
const INDEX_FILE = path.join(FRONTEND_DIR, 'static', 'index.html');
const PORT = Number(process.env.PORT || 4400);
const API_URL = (process.env.API_URL || 'http://localhost:4401').replace(/\/+$/, '');

const app = new Hono();

// ---- API proxy (JSON + audio streaming, including Range / HEAD) ----
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

app.all('/api/*', async (c) => {
  const url = new URL(c.req.url);
  const target = `${API_URL}${url.pathname}${url.search}`;
  const method = c.req.method.toUpperCase();

  const headers = new Headers(c.req.raw.headers);
  headers.delete('host');
  headers.delete('connection');
  // Let fetch negotiate (and transparently decode) compression so lengths stay valid.
  headers.delete('accept-encoding');

  const init: RequestInit = { method, headers, redirect: 'manual' };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = await c.req.arrayBuffer();
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, init);
  } catch {
    return c.json({ error: 'The YTJam backend is not reachable' }, 502);
  }

  const outHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (HOP_BY_HOP.has(k) || k === 'content-encoding') return;
    outHeaders.append(key, value);
  });

  const nullBody = method === 'HEAD' || upstream.status === 204 || upstream.status === 304;
  return new Response(nullBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: outHeaders,
  });
});

// ---- Static assets ----
app.get(
  '/static/*',
  serveStatic({
    root: FRONTEND_DIR,
    onFound: (_p, c) => {
      c.header('Cache-Control', 'no-cache');
    },
  }),
);

// ---- App shell (home + jam rooms are rendered client-side) ----
async function serveIndex() {
  const html = await Bun.file(INDEX_FILE).text();
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
    },
  });
}

app.get('/', () => serveIndex());
app.get('/jam/:code', () => serveIndex());
app.get('/favicon.ico', (c) => c.body(null, 204));

app.notFound((c) => {
  const pathname = new URL(c.req.url).pathname;
  if (pathname.startsWith('/api/')) {
    return c.json({ error: 'Not found' }, 404);
  }
  if (pathname.startsWith('/static/')) {
    return c.text('Not found', 404);
  }
  // Any other page path: let the client-side router show its own not-found view.
  return serveIndex();
});

app.onError((err, c) => {
  console.error('frontend error:', err);
  if (new URL(c.req.url).pathname.startsWith('/api/')) {
    return c.json({ error: 'The YTJam frontend hit an unexpected error' }, 500);
  }
  return c.text('Something went wrong', 500);
});

console.log(`ytjam frontend listening on http://localhost:${PORT} (api → ${API_URL})`);

export default {
  port: PORT,
  hostname: '0.0.0.0',
  // Audio streams can stay open for a while; don't cut idle connections short.
  idleTimeout: 120,
  fetch: app.fetch,
};
