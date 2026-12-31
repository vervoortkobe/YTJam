// YTJam frontend server: serves the static web app and proxies /api/* to the Go backend.
import { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import path from 'node:path';

const FRONTEND_DIR = path.resolve(import.meta.dir, '..');
const INDEX_FILE = path.join(FRONTEND_DIR, 'static', 'index.html');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

function stripTrailingSlashes(value: string | undefined): string {
  return (value || '').trim().replace(/\/+$/, '');
}

/** Port of a loopback URL, or null when the URL points at a public host. */
function loopbackUrlPort(raw: string): number | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return null;
    if (url.port) return Number(url.port);
    return url.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}

// Public URLs from the environment: used for the browser config, invite links and CORS.
const PUBLIC_FRONTEND_URL = stripTrailingSlashes(process.env.FRONTEND_URL);
const PUBLIC_API_URL = stripTrailingSlashes(process.env.API_URL);

const FRONTEND_URL_PORT = loopbackUrlPort(PUBLIC_FRONTEND_URL);
const PORT = Number(process.env.PORT || FRONTEND_URL_PORT || 4400);
if (process.env.PORT && FRONTEND_URL_PORT && Number(process.env.PORT) !== FRONTEND_URL_PORT) {
  console.warn(
    `ytjam frontend: PORT=${process.env.PORT} differs from FRONTEND_URL port ${FRONTEND_URL_PORT}; ` +
      'run `bun run up` (scripts/compose.mjs) so Docker publishes the URL port.',
  );
}

// Proxy target: API_URL, with loopback swapped for the compose service name in Docker.
const API_URL = PUBLIC_API_URL || 'http://localhost:4401';
const BACKEND_HOST = (process.env.BACKEND_HOST || '').trim();
function resolveApiTarget(raw: string): string {
  try {
    const url = new URL(raw);
    if (BACKEND_HOST && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
      url.hostname = BACKEND_HOST;
    }
    return url.toString().replace(/\/+$/, '');
  } catch {
    return raw;
  }
}
const API_TARGET = resolveApiTarget(API_URL);

const app = new Hono();

// ---- Runtime config for the browser (public URLs, always driven by env) ----
app.get('/config.js', (c) => {
  const config = {
    apiUrl: PUBLIC_API_URL,
    frontendUrl: PUBLIC_FRONTEND_URL,
  };
  return c.body(`window.__YTJAM_CONFIG__ = ${JSON.stringify(config)};\n`, 200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Cache-Control': 'no-store',
  });
});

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
  const target = `${API_TARGET}${url.pathname}${url.search}`;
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

console.log(
  `ytjam frontend listening on http://localhost:${PORT} (proxy → ${API_TARGET}, ` +
    `public api=${PUBLIC_API_URL || 'same-origin'}, frontend=${PUBLIC_FRONTEND_URL || 'request origin'})`,
);

export default {
  port: PORT,
  hostname: '0.0.0.0',
  // Audio streams can stay open for a while; don't cut idle connections short.
  idleTimeout: 120,
  fetch: app.fetch,
};
