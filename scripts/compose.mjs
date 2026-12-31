#!/usr/bin/env bun
// Runs `docker compose` with the published ports derived from API_URL / FRONTEND_URL.
//
// For loopback URLs the port in the URL is the one Docker publishes and the
// service listens on, so changing the URLs in .env swaps the whole stack:
//   bun scripts/compose.mjs up -d --build   (or: bun run up)
// Non-loopback (public domain) URLs keep the default host ports 4400 / 4401
// for your reverse proxy. An explicit YTJAM_API_PORT / YTJAM_FRONTEND_PORT
// environment variable overrides the derived port.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/** Minimal .env parser (only used for the two URL values; Compose reads .env itself). */
function parseEnvFile(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[m[1]] = value;
  }
  return out;
}

/** Port a loopback URL should be served on; public domains keep the default port. */
function portForUrl(raw, fallback) {
  if (!raw) return String(fallback);
  try {
    const url = new URL(raw);
    if (!LOOPBACK.has(url.hostname.toLowerCase())) return String(fallback);
    if (url.port) return url.port;
    return url.protocol === 'https:' ? '443' : '80';
  } catch {
    return String(fallback);
  }
}

const fileEnv = parseEnvFile(path.join(ROOT, '.env'));
const read = (key, fallback) => String(process.env[key] ?? fileEnv[key] ?? fallback).trim();

const env = { ...process.env };
const explicitApiPort = process.env.YTJAM_API_PORT ?? fileEnv.YTJAM_API_PORT;
const explicitFrontendPort = process.env.YTJAM_FRONTEND_PORT ?? fileEnv.YTJAM_FRONTEND_PORT;
env.YTJAM_API_PORT =
  explicitApiPort || portForUrl(read('API_URL', 'http://localhost:4401'), 4401);
env.YTJAM_FRONTEND_PORT =
  explicitFrontendPort || portForUrl(read('FRONTEND_URL', 'http://localhost:4400'), 4400);

const args = process.argv.slice(2);
const result = spawnSync('docker', ['compose', ...args], { cwd: ROOT, env, stdio: 'inherit' });
if (result.error) {
  console.error(`Could not run docker compose: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
