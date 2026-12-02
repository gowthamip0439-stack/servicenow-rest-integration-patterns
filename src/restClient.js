'use strict';

/**
 * Resilient outbound REST client.
 *
 * Mirrors what a production ServiceNow outbound integration (RESTMessageV2 /
 * Integration Hub REST step) needs to handle: transient failures, throttling,
 * timeouts, idempotency, and logs that never contain secrets.
 */

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

class HttpError extends Error {
  constructor(status, body, url) {
    super(`HTTP ${status} from ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
    this.retryable = RETRYABLE_STATUS.has(status);
  }
}

const SECRET_HEADERS = /^(authorization|x-api-key|cookie|set-cookie)$/i;

function redactHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[k] = SECRET_HEADERS.test(k) ? '***' : v;
  return out;
}

/** Exponential backoff with full jitter, capped. `random` is injectable for tests. */
function backoffDelay(attempt, { baseMs = 200, maxMs = 5000, random = Math.random } = {}) {
  const exp = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.floor(random() * exp);
}

function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

class RestClient {
  /**
   * @param {object} opts
   * @param {string} opts.baseUrl
   * @param {() => string} [opts.getToken]   returns a bearer token (read from env / credential store, never hard-coded)
   * @param {number} [opts.maxRetries=3]
   * @param {number} [opts.timeoutMs=10000]
   * @param {object} [opts.logger=console]
   * @param {Function} [opts.sleep]          injectable for tests
   * @param {Function} [opts.fetchImpl]      injectable for tests
   */
  constructor(opts) {
    if (!opts || !opts.baseUrl) throw new Error('baseUrl is required');
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.getToken = opts.getToken || (() => null);
    this.maxRetries = opts.maxRetries ?? 3;
    this.timeoutMs = opts.timeoutMs ?? 10000;
    this.logger = opts.logger || console;
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.backoff = opts.backoff || {};
  }

  async request(method, path, { body, headers = {}, idempotencyKey } = {}) {
    const url = `${this.baseUrl}${path}`;
    const allHeaders = { Accept: 'application/json', ...headers };
    if (body !== undefined) allHeaders['Content-Type'] = 'application/json';
    const token = this.getToken();
    if (token) allHeaders.Authorization = `Bearer ${token}`;
    if (idempotencyKey) allHeaders['Idempotency-Key'] = idempotencyKey;

    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const started = Date.now();
      try {
        const res = await this.fetchImpl(url, {
          method,
          headers: allHeaders,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        const text = await res.text();
        const data = text ? safeJson(text) : null;
        this.logger.info?.(
          JSON.stringify({ event: 'http', method, url, status: res.status, attempt, ms: Date.now() - started, headers: redactHeaders(allHeaders) })
        );
        if (res.ok) return { status: res.status, data, headers: res.headers };

        const err = new HttpError(res.status, data, url);
        if (!err.retryable || attempt >= this.maxRetries) throw err;
        const wait = parseRetryAfter(res.headers.get('retry-after')) ?? backoffDelay(attempt, this.backoff);
        this.logger.warn?.(JSON.stringify({ event: 'retry', url, status: res.status, attempt, waitMs: wait }));
        await this.sleep(wait);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const isTimeout = err.name === 'AbortError';
        if (attempt >= this.maxRetries) {
          const e = new Error(`${isTimeout ? 'Timeout' : 'Network error'} calling ${url}: ${err.message}`);
          e.cause = err;
          throw e;
        }
        const wait = backoffDelay(attempt, this.backoff);
        this.logger.warn?.(JSON.stringify({ event: 'retry', url, error: isTimeout ? 'timeout' : err.message, attempt, waitMs: wait }));
        await this.sleep(wait);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  get(path, opts) {
    return this.request('GET', path, opts);
  }

  post(path, body, opts = {}) {
    return this.request('POST', path, { ...opts, body });
  }

  /** Follow cursor pagination: { items: [...], next_cursor: "..." | null } */
  async getAllPages(path, { pageSize = 100, maxPages = 1000 } = {}) {
    const items = [];
    let cursor = null;
    for (let page = 0; page < maxPages; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const q = `${sep}limit=${pageSize}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const { data } = await this.get(path + q);
      if (!data || !Array.isArray(data.items)) throw new Error(`Unexpected page shape from ${path}`);
      items.push(...data.items);
      cursor = data.next_cursor;
      if (!cursor) return items;
    }
    throw new Error(`Pagination exceeded maxPages=${maxPages} for ${path}`);
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

module.exports = { RestClient, HttpError, backoffDelay, parseRetryAfter, redactHeaders, RETRYABLE_STATUS };
