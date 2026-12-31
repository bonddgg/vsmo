// Shared VSM API client: bounded concurrency, short-lived response cache,
// in-flight request deduplication, and gentle handling of HTTP 429.
// Mirrors the KKPhim/phimapi-client.js pattern, pointed at vsmov.com.
const axios = require("axios");

const DEFAULT_API_BASE = "https://vsmov.com/api";
const API_BASE = process.env.API_BASE_URL || DEFAULT_API_BASE;
const API_HOST = new URL(API_BASE).hostname;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || 4;
const MAX_CACHE_ENTRIES = Number(process.env.MAX_CACHE_ENTRIES) || 500;
const SEARCH_CACHE_TTL_MS = Number(process.env.SEARCH_CACHE_TTL_MS) || 2 * 60 * 1000;
const LIST_CACHE_TTL_MS = Number(process.env.LIST_CACHE_TTL_MS) || 3 * 60 * 1000;
const GENRE_CACHE_TTL_MS = Number(process.env.GENRE_CACHE_TTL_MS) || 10 * 60 * 1000;
const DETAIL_CACHE_TTL_MS = Number(process.env.DETAIL_CACHE_TTL_MS) || 5 * 60 * 1000;
const cache = new Map();
const pending = new Map();
let active = 0;
let blockedUntil = 0;
const waitQueue = [];

function isVsm(url) {
  try {
    const host = new URL(url, API_BASE).hostname;
    return host === API_HOST || host.endsWith("." + API_HOST);
  } catch (_) {
    return false;
  }
}

function stableParams(params) {
  if (!params || typeof params !== "object") return "";
  return Object.keys(params).sort().flatMap(key => {
    const value = params[key];
    if (value === undefined || value === null) return [];
    return (Array.isArray(value) ? value : [value])
      .map(item => encodeURIComponent(key) + "=" + encodeURIComponent(String(item)));
  }).join("&");
}

function cacheTtl(url) {
  const path = new URL(url, API_BASE).pathname;
  if (path.includes("/tim-kiem")) return SEARCH_CACHE_TTL_MS;
  if (path.startsWith("/api/danh-sach/")) return LIST_CACHE_TTL_MS;
  if (path.startsWith("/api/the-loai")) return GENRE_CACHE_TTL_MS; // genre list rarely changes
  if (path.startsWith("/api/phim/")) return DETAIL_CACHE_TTL_MS;
  return 0; // images (and anything else) pass through uncached by cacheTtl's caller
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquire() {
  if (active < MAX_CONCURRENT) {
    active++;
    return;
  }
  await new Promise(resolve => waitQueue.push(resolve));
}

function release() {
  const next = waitQueue.shift();
  if (next) next();
  else active = Math.max(0, active - 1);
}

async function withLimit(task) {
  await acquire();
  try {
    return await task();
  } finally {
    release();
  }
}

function retryDelay(error, attempt) {
  const header = error.response?.headers?.["retry-after"];
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.min(5000, Math.max(500, seconds * 1000));
    const dateDelay = Date.parse(header) - Date.now();
    if (Number.isFinite(dateDelay) && dateDelay > 0) return Math.min(5000, dateDelay);
  }
  return Math.min(4000, 700 * (2 ** attempt));
}

async function fetchWithRetry(url, config) {
  return withLimit(async () => {
    for (let attempt = 0; ; attempt++) {
      const cooldown = blockedUntil - Date.now();
      if (cooldown > 0) await sleep(cooldown);
      try {
        return await axios.get(url, config);
      } catch (error) {
        if (error.response?.status !== 429 || attempt >= 2) throw error;
        const delay = retryDelay(error, attempt);
        blockedUntil = Math.max(blockedUntil, Date.now() + delay);
        console.warn(`VSM API rate limited (429); retry ${attempt + 1}/2 after ${delay}ms`);
      }
    }
  });
}

async function get(url, config = {}) {
  if (!isVsm(url)) return axios.get(url, config);
  const { noCache, ...requestConfig } = config;
  if (noCache) return fetchWithRetry(url, requestConfig);

  const ttl = cacheTtl(url);
  const key = String(url) + "?" + stableParams(config.params);
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.response;
  }
  if (cached) cache.delete(key);
  if (pending.has(key)) return pending.get(key);

  const request = fetchWithRetry(url, requestConfig)
    .then(response => {
      if (ttl > 0 && response?.status >= 200 && response.status < 300) {
        cache.set(key, { response, expiresAt: Date.now() + ttl });
        while (cache.size > MAX_CACHE_ENTRIES) {
          cache.delete(cache.keys().next().value);
        }
      }
      return response;
    })
    .finally(() => pending.delete(key));

  pending.set(key, request);
  return request;
}

module.exports = { get };