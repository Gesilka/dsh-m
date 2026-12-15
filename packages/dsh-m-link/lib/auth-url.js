/**
 * auth-url.js — dual-version host process-token URL resolution.
 *
 * DSH 0.3.0 removed `ctx.connection.authenticatedUrl(baseUrl)` and moved token
 * link publication to the `webserver/entry-url` event contributed by
 * `@deepseek-ai/dsh-host-authentication-token`:
 *
 *   const entries = [];
 *   ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entries);
 *
 * The event is synchronous and listeners append `{ label, url, open }` entries.
 * The official 0.3.0 client picks the entry whose origin and pathname match
 * `baseUrl` and whose URL carries exactly one non-empty `token` query parameter.
 *
 * DSH 0.2.2 has no such event listener; it only exposes the legacy
 * `ctx.connection.authenticatedUrl(baseUrl)` method. This module tries the new
 * event first and falls back to the legacy method, so one plugin build works on
 * both host generations. The resolved URL/token is returned only to the
 * caller: failures never include the candidate URL, token, or raw listener
 * error text.
 */

export const ENTRY_URL_EVENT = 'webserver/entry-url';

const RESOLUTION_ERROR =
  'dsh-m-link: cannot resolve an authenticated host URL: the webserver/entry-url event (DSH 0.3.0+) produced no matching token entry and the legacy connection.authenticatedUrl() (DSH 0.2.2) is unavailable or failed';

/** Parse a string URL without exposing the input in the failure path. */
function parseUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/**
 * Strictly validate a candidate authenticated URL: parseable, exactly one
 * `token` query parameter, and that token non-empty. Returns the parsed URL.
 * @param {unknown} value
 * @returns {URL | undefined}
 */
function validTokenUrl(value) {
  const url = parseUrl(value);
  if (url === undefined) return undefined;
  const tokens = url.searchParams.getAll('token');
  if (tokens.length !== 1) return undefined;
  if (typeof tokens[0] !== 'string' || tokens[0].length === 0) return undefined;
  return url;
}

/**
 * New-host path: ask `webserver/entry-url` listeners for entries and pick the
 * first valid candidate with the same origin and pathname as `baseUrl`.
 * Any missing/throw/non-array/failure falls through; this never throws.
 * @param {object} ctx
 * @param {string} baseUrl
 * @returns {string | undefined}
 */
function fromEntryUrlEvent(ctx, baseUrl) {
  if (ctx === null || typeof ctx !== 'object') return undefined;
  if (typeof ctx.emit !== 'function') return undefined;
  const root = parseUrl(baseUrl);
  if (root === undefined) return undefined;
  let entries;
  try {
    entries = [];
    ctx.emit(ctx.webServer, ENTRY_URL_EVENT, baseUrl, entries);
  } catch {
    return undefined;
  }
  if (!Array.isArray(entries)) return undefined;
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue;
    const candidate = entry.url;
    const url = validTokenUrl(candidate);
    if (url === undefined) continue;
    if (url.origin !== root.origin || url.pathname !== root.pathname) continue;
    return candidate;
  }
  return undefined;
}

/**
 * Legacy-host path: `ctx.connection.authenticatedUrl(baseUrl)`. Any missing,
 * throw, or invalid result falls through; this never throws.
 * @param {object} ctx
 * @param {string} baseUrl
 * @returns {string | undefined}
 */
function fromLegacyConnection(ctx, baseUrl) {
  if (ctx === null || typeof ctx !== 'object') return undefined;
  let connection;
  try {
    connection = ctx.connection;
  } catch {
    return undefined;
  }
  if (connection === null || typeof connection !== 'object') return undefined;
  if (typeof connection.authenticatedUrl !== 'function') return undefined;
  try {
    const candidate = connection.authenticatedUrl(baseUrl);
    if (validTokenUrl(candidate) === undefined) return undefined;
    return candidate;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the authenticated host URL for `baseUrl` on both host generations.
 * Prefers the 0.3.0+ `webserver/entry-url` event; falls back to the 0.2.2
 * `connection.authenticatedUrl()` method. Throws a clear error naming both
 * paths when neither yields a URL with a valid non-empty token.
 *
 * @param {object} ctx
 * @param {string} baseUrl
 * @returns {string}
 */
export function resolveAuthenticatedUrl(ctx, baseUrl) {
  const fromEvent = fromEntryUrlEvent(ctx, baseUrl);
  if (fromEvent !== undefined) return fromEvent;
  const fromLegacy = fromLegacyConnection(ctx, baseUrl);
  if (fromLegacy !== undefined) return fromLegacy;
  throw new Error(RESOLUTION_ERROR);
}

/**
 * True when the context exposes at least one source the resolver can use:
 * the legacy `connection.authenticatedUrl()` method, or the new context
 * `emit` + `webServer` pair. The new path can only be confirmed by actually
 * emitting (a handler may still be absent on an old host), so callers use this
 * for liveness/readiness gating and let the contract probe detect a host that
 * exposes neither failure mode cleanly. Never throws.
 *
 * @param {object} ctx
 * @returns {boolean}
 */
export function hasAuthenticatedUrlSource(ctx) {
  if (ctx === null || typeof ctx !== 'object') return false;
  try {
    const connection = ctx.connection;
    if (connection !== null && typeof connection === 'object' && typeof connection.authenticatedUrl === 'function') return true;
  } catch {
    /* inactive context */
  }
  try {
    if (typeof ctx.emit === 'function' && ctx.webServer !== undefined) return true;
  } catch {
    /* inactive context */
  }
  return false;
}

/**
 * Replace every occurrence of a secret in a text value. Used to keep a resolved
 * process token out of logs, errors, health and audit even if an underlying
 * error message echoes a tokenized URL.
 * @param {unknown} text
 * @param {string | undefined} secret
 * @returns {string}
 */
export function redactSecret(text, secret) {
  let value = String(text);
  if (typeof secret !== 'string' || secret.length === 0) return value;
  const variants = new Set([secret, encodeURIComponent(secret)]);
  for (const variant of variants) {
    if (variant.length > 0) value = value.split(variant).join('[redacted]');
  }
  return value;
}
