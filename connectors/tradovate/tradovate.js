/* connectors/tradovate/tradovate.js — a small Tradovate REST client for the StarNet Tradovate connector.

   DEMO ONLY. The base URL is the Tradovate demo (simulated) environment and there is no setting that changes
   it: pointing this at a live account is a deliberate code change, not a config flip. Tests inject their own
   base URL to talk to a fake server.

   makeTradovateClient({ creds, baseUrl?, fetchImpl?, now? }) -> { get(path, query?), post(path, body) }
     creds = { name, password, appId, appVersion, deviceId, cid, sec }

   Auth: POST /auth/accesstokenrequest once, keep the token, and renew it with GET /auth/renewaccesstoken when it
   is within 15 minutes of its 80-minute expiry (Tradovate's guidance; renewing avoids burning the strict
   sign-in rate limit). Tradovate answers refusals with HTTP 200 + errorText, so every auth response is checked. */
'use strict';

const DEMO_BASE_URL = 'https://demo.tradovateapi.com/v1';
const RENEW_BEFORE_MS = 15 * 60 * 1000;

class TradovateError extends Error {}

function makeTradovateClient(opts) {
  opts = opts || {};
  const creds = opts.creds || {};
  const baseUrl = String(opts.baseUrl || DEMO_BASE_URL).replace(/\/+$/, '');
  const doFetch = opts.fetchImpl || fetch;
  const now = opts.now || Date.now;
  let token = null;
  let expiresAt = 0;
  let pending = null;   // one sign-in at a time; concurrent calls share it

  async function rawJson(method, path, body, bearer) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (bearer) headers.Authorization = 'Bearer ' + bearer;
    let res;
    try {
      res = await doFetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      throw new TradovateError('could not reach Tradovate (' + (e && e.message || e) + ')');
    }
    const text = await res.text();
    if (res.status === 401) { token = null; throw new TradovateError('Tradovate refused the request (401): the access token was rejected'); }
    if (res.status === 404) throw new TradovateError('Tradovate returned 404 for ' + path + ' (not found, or not owned by this user)');
    if (res.status < 200 || res.status >= 300) throw new TradovateError('Tradovate HTTP ' + res.status + ' for ' + path);
    if (!text.trim()) return null;
    try { return JSON.parse(text); } catch (e) { throw new TradovateError('Tradovate returned a non-JSON body for ' + path); }
  }

  function acceptToken(r, what) {
    if (!r || typeof r !== 'object') throw new TradovateError(what + ': empty response');
    if (r['p-ticket']) {
      throw new TradovateError(what + ': Tradovate is rate-limiting sign-ins; wait ' + (Number(r['p-time']) || 'a few') + ' seconds' +
        (r['p-captcha'] ? ' (captcha required: third-party sign-in is blocked for about an hour)' : ''));
    }
    if (r.errorText) throw new TradovateError(what + ': ' + String(r.errorText).slice(0, 300));
    if (!r.accessToken) throw new TradovateError(what + ': no access token in the response');
    token = r.accessToken;
    const exp = Date.parse(r.expirationTime);
    expiresAt = Number.isFinite(exp) ? exp : now() + 75 * 60 * 1000;
    return token;
  }

  async function signIn() {
    for (const k of ['name', 'password', 'cid', 'sec']) {
      if (!creds[k]) throw new TradovateError('missing Tradovate credential: ' + k + ' (see connectors/tradovate/README.md)');
    }
    const r = await rawJson('POST', '/auth/accesstokenrequest', {
      name: creds.name, password: creds.password,
      appId: creds.appId || 'StarNet', appVersion: creds.appVersion || '1.0',
      deviceId: creds.deviceId, cid: creds.cid, sec: creds.sec
    });
    return acceptToken(r, 'Tradovate sign-in failed');
  }

  async function ensureToken() {
    const left = expiresAt - now();
    if (token && left > RENEW_BEFORE_MS) return token;
    if (pending) return pending;
    pending = (async () => {
      try {
        if (token && left > 0) {
          try { return acceptToken(await rawJson('GET', '/auth/renewaccesstoken', undefined, token), 'Tradovate token renewal failed'); }
          catch (e) { token = null; }   // fall through to a fresh sign-in
        }
        return await signIn();
      } finally { pending = null; }
    })();
    return pending;
  }

  async function get(path, query) {
    const qs = query ? '?' + new URLSearchParams(query).toString() : '';
    return rawJson('GET', path + qs, undefined, await ensureToken());
  }
  async function post(path, body) {
    return rawJson('POST', path, body || {}, await ensureToken());
  }

  return { get, post, get baseUrl() { return baseUrl; } };
}

module.exports = { makeTradovateClient, TradovateError, DEMO_BASE_URL };
