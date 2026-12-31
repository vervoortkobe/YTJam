// Shared helpers: escaping, formatting, API calls, toasts, navigation.

import { icon } from "./icons.js";

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Format seconds as m:ss (or h:mm:ss for long mixes). */
export function fmtTime(totalSeconds) {
  let s = Number(totalSeconds);
  if (!Number.isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0)
    return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

export function fmtMs(ms) {
  return fmtTime((Number(ms) || 0) / 1000);
}

/** True when the device asks for reduced motion. */
export function prefersReducedMotion() {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** Runtime config injected by the frontend server from FRONTEND_URL / API_URL. */
function runtimeConfig() {
  if (typeof window === "undefined") return {};
  return window.__YTJAM_CONFIG__ || {};
}

function trimBase(value) {
  return String(value || "")
    .trim()
    .replace(/\/+$/, "");
}

/** Public backend base URL; empty means "same origin" (use the frontend /api proxy). */
export function apiBase() {
  return trimBase(runtimeConfig().apiUrl);
}

/** Absolute URL for an API path, e.g. apiUrl('/jams') → http://localhost:4401/api/jams. */
export function apiUrl(path) {
  return `${apiBase()}/api${path}`;
}

/** Public frontend base URL; empty means "current origin". */
export function frontendBase() {
  return trimBase(runtimeConfig().frontendUrl);
}

/** Tiny JSON API client. Throws Error(message) with the backend's error text. */
export async function api(path, { method = "GET", body, signal } = {}) {
  const init = { method, headers: { Accept: "application/json" }, signal };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(apiUrl(path), init);
  } catch (err) {
    if (err && err.name === "AbortError") throw err;
    const e = new Error("Network error - check your connection and try again");
    e.network = true;
    throw e;
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const e = new Error(
      (data && (data.error || data.message)) ||
        `Request failed (HTTP ${res.status})`,
    );
    e.status = res.status;
    throw e;
  }
  return data;
}

export function storageGet(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : raw;
  } catch {
    return fallback;
  }
}

export function storageSet(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* private mode / storage full - ignore */
  }
}

/** SPA navigation (keeps audio and polling alive when switching views). */
export function navigate(path) {
  if (path === location.pathname + location.search) return;
  history.pushState({}, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

let toastSeq = 0;
export function toast(message, type = "info", { timeout = 3800 } = {}) {
  const host = document.getElementById("toasts");
  if (!host) return;
  const text = String(message ?? "").trim();
  if (!text) return;
  // Collapse identical back-to-back toasts.
  const existing = Array.from(host.children).find(
    (el) => el.dataset.msg === text && !el.classList.contains("is-leaving"),
  );
  if (existing) {
    clearTimeout(Number(existing.dataset.timer));
    const timer = setTimeout(() => dismissToast(existing), timeout);
    existing.dataset.timer = String(timer);
    return;
  }
  const el = document.createElement("div");
  el.className = `toast toast-${type}`;
  el.dataset.msg = text;
  el.dataset.id = String(++toastSeq);
  const ic =
    type === "success"
      ? "checkCircle"
      : type === "error"
        ? "alert"
        : "headphones";
  el.innerHTML = `${icon(ic)}<span>${esc(text)}</span>`;
  host.appendChild(el);
  while (host.children.length > 4) host.firstElementChild.remove();
  const timer = setTimeout(() => dismissToast(el), timeout);
  el.dataset.timer = String(timer);
}

function dismissToast(el) {
  if (!el || el.classList.contains("is-leaving")) return;
  el.classList.add("is-leaving");
  setTimeout(() => el.remove(), 240);
}

/** Turn "/jam/abc123" or "ABC123" into "abc123"; returns "" if not usable. */
export function parseJamCode(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  let candidate = raw;
  const urlMatch = raw.match(/\/jam\/([a-zA-Z0-9]+)/);
  if (urlMatch) candidate = urlMatch[1];
  else {
    candidate = raw.replace(/^.*\/jam\//, "").split(/[?#/]/)[0];
  }
  candidate = candidate.toLowerCase().replace(/[^a-z0-9]/g, "");
  return candidate;
}
