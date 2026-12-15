/**
 * contract.js — startup self-check for the DSH Remote API contract dsh-m-link
 * depends on (<internal-doc> §1).
 *
 * The plugin's whole usefulness hinges on four undocumented-but-stable
 * behaviours: an authenticated loopback URL carrying the host process token is
 * available, GET /connect consumes that token with interactions=answer, answers
 * a 3xx redirect, sets an API cookie and points at the mux. If any of those
 * drift after a DSH upgrade the plugin must say so loudly instead of failing
 * per-request.
 *
 * Getting the token URL is dual-version: DSH 0.3.0+ publishes it through the
 * `webserver/entry-url` event, while 0.2.2 exposed
 * `ctx.connection.authenticatedUrl()`. Callers pass one callback (usually
 * `resolveAuthenticatedUrl` from lib/auth-url.js) that covers both paths; this
 * module only probes /connect. Error text names both resolver paths and never
 * contains the process token.
 */

import { redactSecret } from './auth-url.js';

const PROBE_TIMEOUT_MS = 5000;
const AUTH_PATHS = 'webserver/entry-url (DSH 0.3.0+) and legacy connection.authenticatedUrl() (DSH 0.2.2)';
const NO_RESOLVED_URL_ERROR = 'cannot resolve an authenticated host URL: both ' + AUTH_PATHS + ' failed to produce a usable token URL';

/**
 * Run one contract probe.
 * @param {{authenticatedUrl: (baseUrl: string) => string, loopbackOrigin: string, log?: (message: string) => void}} input
 */
export async function probeConnectContract({ authenticatedUrl, loopbackOrigin, log = () => {} }) {
  const startedAt = Date.now();
  const finish = (result) => ({ startedAt, durationMs: Date.now() - startedAt, checkedAt: new Date().toISOString(), ...result });
  let token;
  try {
    if (typeof authenticatedUrl !== 'function') return finish({ ok: false, error: 'authenticated URL resolver is unavailable: both ' + AUTH_PATHS + ' are unavailable' });
    let rawProcessUrl;
    try {
      rawProcessUrl = authenticatedUrl(loopbackOrigin);
    } catch {
      return finish({ ok: false, error: NO_RESOLVED_URL_ERROR });
    }
    let processUrl;
    try {
      processUrl = new URL(rawProcessUrl);
    } catch {
      return finish({ ok: false, error: 'authenticated URL resolver returned an invalid URL: both ' + AUTH_PATHS + ' failed to produce a usable token URL' });
    }
    const tokens = processUrl.searchParams.getAll('token');
    if (tokens.length !== 1 || tokens[0].length === 0) {
      return finish({ ok: false, error: 'authenticated URL resolver returned no single non-empty process token (resolver paths: ' + AUTH_PATHS + ')' });
    }
    token = tokens[0];
    const connectUrl = new URL('/connect', loopbackOrigin);
    connectUrl.searchParams.set('token', token);
    connectUrl.searchParams.set('interactions', 'answer');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    let response;
    try {
      response = await fetch(connectUrl, { method: 'GET', redirect: 'manual', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (response.status < 300 || response.status >= 400) {
      return finish({ ok: false, error: '/connect returned HTTP ' + String(response.status) + ' instead of a 3xx redirect; the DSH Remote contract changed' });
    }
    const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie') ?? undefined;
    if (typeof setCookie !== 'string' || setCookie.length === 0) {
      return finish({ ok: false, error: '/connect returned no Set-Cookie; the DSH Remote contract changed' });
    }
    const location = response.headers.get('location');
    if (typeof location !== 'string' || location.length === 0) {
      return finish({ ok: false, error: '/connect returned no Location; the DSH Remote contract changed' });
    }
    const muxPath = new URL(location, loopbackOrigin).pathname;
    if (muxPath !== '/api/remote.mux') {
      return finish({ ok: false, error: 'mux target moved to ' + muxPath + ' (expected /api/remote.mux)' });
    }
    const cookieName = setCookie.split('=', 1)[0];
    log('/connect contract probe OK (cookie ' + cookieName.slice(0, 12) + '…, mux ' + muxPath + ')');
    return finish({ ok: true, status: response.status, muxPath, cookieNamePreview: cookieName.slice(0, 16) });
  } catch (error) {
    return finish({ ok: false, error: redactSecret(String(error?.message ?? error), token) });
  }
}

/**
 * Probe with bounded retries: the official web server may still be listening
 * when the plugin starts, and a single early 502 should not mark the instance
 * incompatible forever.
 */
export async function probeWithRetries({ authenticatedUrl, loopbackOrigin, log, attempts = 10, delayMs = 1500 }) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    last = await probeConnectContract({ authenticatedUrl, loopbackOrigin, log });
    if (last.ok) return last;
    log('/connect contract probe failed (attempt ' + String(attempt) + '/' + String(attempts) + '): ' + String(last.error));
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return last;
}
