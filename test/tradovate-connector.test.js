/* test/tradovate-connector.test.js — the Tradovate DEMO connector (connectors/tradovate) against a fake Tradovate
   REST server: MCP handshake and auth, read tools, the order guard (size cap, symbol allowlist, daily cap, price
   rules, isAutomated always true), audit log, and token sign-in / renewal. No network beyond 127.0.0.1. */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ok, eq, report } = require('./_assert.js');
const { createServer, checkOrder, contractRoot, parseDotEnv, loadConfig } = require('../connectors/tradovate/server.js');
const { makeTradovateClient, DEMO_BASE_URL } = require('../connectors/tradovate/tradovate.js');

function listen(server) { return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))); }

function makeFakeTradovate() {
  const calls = [];
  const state = { signIns: 0, renewals: 0, tokenN: 0, expiresInMs: 80 * 60 * 1000, signInError: null };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : undefined;
      const [p, qs] = req.url.split('?');
      calls.push({ method: req.method, path: p, query: qs || '', body, auth: req.headers.authorization || '' });
      const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      const tok = () => { state.tokenN++; return { accessToken: 'tok' + state.tokenN, expirationTime: new Date(Date.now() + state.expiresInMs).toISOString() }; };
      if (p === '/v1/auth/accesstokenrequest') { state.signIns++; return json(state.signInError ? { errorText: state.signInError } : tok()); }
      if (!/^Bearer tok\d+$/.test(req.headers.authorization || '')) { res.writeHead(401); return res.end('no'); }
      if (p === '/v1/auth/renewaccesstoken') { state.renewals++; return json(tok()); }
      if (p === '/v1/account/list') return json([{ id: 11, name: 'DEMO123', active: true, accountType: 'Customer', archived: false }]);
      if (p === '/v1/position/list') return json([{ accountId: 11, contractId: 501, netPos: 1, netPrice: 6000.25, bought: 1, sold: 0 }]);
      if (p === '/v1/contract/item') return json({ id: 501, name: 'MESH7' });
      if (p === '/v1/contract/find') return json({ id: 501, name: 'MESH7', contractMaturityId: 1 });
      if (p === '/v1/contract/suggest') return json([{ id: 501, name: 'MESH7' }, { id: 502, name: 'MESM7' }]);
      if (p === '/v1/order/list') return json([{ id: 1, ordStatus: 'Filled' }, { id: 3, ordStatus: 'Working' }, { id: 2, ordStatus: 'Canceled' }]);
      if (p === '/v1/cashBalance/getcashbalancesnapshot') return json({ netLiq: 50000, openPnL: 12.5 });
      if (p === '/v1/order/placeorder') return json({ orderId: 9000 + calls.length });
      if (p === '/v1/order/cancelorder') return json({ commandId: 77 });
      if (p === '/v1/order/liquidateposition') return json({ orderId: 4242 });
      res.writeHead(404); res.end();
    });
  });
  return { server, calls, state };
}

(async () => {
  /* pure helpers */
  eq(contractRoot('MESH7'), 'MES', 'contract root strips month+year');
  eq(contractRoot('nqz26'), 'NQ', 'contract root is case-insensitive, 2-digit year');
  eq(contractRoot('MES'), 'MES', 'a bare root stays itself');
  eq(parseDotEnv('# c\nA=1\nB="two words"\n bad\nC=\'x=y\''), { A: '1', B: 'two words', C: 'x=y' }, 'dotenv parsing');
  eq(DEMO_BASE_URL, 'https://demo.tradovateapi.com/v1', 'client defaults to the DEMO environment');
  eq(makeTradovateClient({ creds: {} }).baseUrl, DEMO_BASE_URL, 'a client built without a baseUrl talks to demo');

  const cfg0 = { maxQty: 2, maxOrdersPerDay: 5, allowedRoots: ['MES'] };
  const good = checkOrder({ accountId: 11, action: 'Buy', symbol: 'mesh7', orderQty: 1 }, cfg0, 0);
  eq(good.problems, [], 'a small market order passes');
  eq(good.body, { accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 1, orderType: 'Market', timeInForce: 'Day', isAutomated: true }, 'market body is normalized, isAutomated true');
  ok(checkOrder({ accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 3 }, cfg0, 0).problems.some(p => /over the limit/.test(p)), 'qty cap');
  ok(checkOrder({ accountId: 11, action: 'Buy', symbol: 'ESH7', orderQty: 1 }, cfg0, 0).problems.some(p => /allowed list/.test(p)), 'symbol allowlist');
  ok(checkOrder({ accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 1 }, cfg0, 5).problems.some(p => /daily limit/.test(p)), 'daily cap');
  ok(checkOrder({ accountId: 11, action: 'Hold', symbol: 'MESH7', orderQty: 1 }, cfg0, 0).problems.length === 1, 'bad action');
  ok(checkOrder({ accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 1, orderType: 'TrailingStop' }, cfg0, 0).problems.length === 1, 'unsupported order type');
  ok(checkOrder({ accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 1, orderType: 'Limit' }, cfg0, 0).problems.some(p => /price/.test(p)), 'limit needs price');
  ok(checkOrder({ accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 1, orderType: 'StopLimit', price: 5 }, cfg0, 0).problems.some(p => /stopPrice/.test(p)), 'stop-limit needs stopPrice');
  const stop = checkOrder({ accountId: 11, action: 'Sell', symbol: 'MESH7', orderQty: 1, orderType: 'Stop', stopPrice: 5990 }, cfg0, 0);
  eq([stop.problems, stop.body.price, stop.body.stopPrice], [[], 5990, 5990], 'stop trigger is sent as price and stopPrice');
  ok(checkOrder({ action: 'Buy', symbol: 'MESH7', orderQty: 1 }, cfg0, 0).problems.some(p => /accountId/.test(p)), 'accountId required');
  ok(checkOrder({ accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 1.5 }, cfg0, 0).problems.some(p => /whole number/.test(p)), 'fractional qty refused');

  /* config: env wins over .env, defaults apply */
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradovate-conn-'));
  fs.writeFileSync(path.join(dir, '.env'), 'TRADOVATE_USERNAME=fileuser\nTRADOVATE_MAX_QTY=3\nTRADOVATE_ALLOWED_SYMBOLS=mes, mnq\n');
  const lc = loadConfig({ TRADOVATE_USERNAME: 'envuser' }, dir);
  eq([lc.creds.name, lc.maxQty, lc.maxOrdersPerDay, lc.allowedRoots, lc.port], ['envuser', 3, 20, ['MES', 'MNQ'], 8790], 'config precedence and defaults');

  /* end to end over HTTP */
  const fake = makeFakeTradovate();
  const fakePort = await listen(fake.server);
  const auditFile = path.join(dir, 'orders.jsonl');
  const cfg = { creds: { name: 'u', password: 'p', cid: 'c', sec: 's', deviceId: 'd' }, maxQty: 1, maxOrdersPerDay: 2, allowedRoots: ['MES', 'MNQ'],
    connectorToken: 'secret-token-123', dir };
  const mcp = createServer(cfg, { baseUrl: 'http://127.0.0.1:' + fakePort + '/v1', auditFile });
  const port = await listen(mcp);
  let nextId = 1;
  async function post(msg, opts) {
    opts = opts || {};
    const headers = { 'Content-Type': 'application/json' };
    if (opts.token !== null) headers.Authorization = 'Bearer ' + (opts.token || 'secret-token-123');
    const res = await fetch('http://127.0.0.1:' + port + '/mcp', { method: 'POST', headers, body: JSON.stringify(msg) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const call = async (name, args) => {
    const r = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args || {} } });
    const res = r.body.result;
    return { isError: !!res.isError, text: res.content[0].text, json: (() => { try { return JSON.parse(res.content[0].text); } catch (e) { return null; } })() };
  };

  eq((await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { token: null })).status, 401, 'no token -> 401');
  eq((await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { token: 'wrong' })).status, 401, 'wrong token -> 401');
  const hostStatus = await new Promise((resolve, reject) => {   // fetch() will not send a custom Host header; http.request will
    const rq = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST',
      headers: { Host: 'evil.example', Authorization: 'Bearer secret-token-123', 'Content-Type': 'application/json' } }, rs => { rs.resume(); resolve(rs.statusCode); });
    rq.on('error', reject); rq.end('{}');
  });
  eq(hostStatus, 403, 'foreign Host header -> 403');
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  eq([init.status, init.body.result.protocolVersion, !!init.body.result.capabilities.tools], [200, '2025-06-18', true], 'initialize');
  eq((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202, 'notification -> 202');
  const tools = (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).body.result.tools;
  eq(tools.map(t => t.name).sort(), ['tradovate_accounts', 'tradovate_balance', 'tradovate_cancel_order', 'tradovate_find_contract', 'tradovate_flatten_position', 'tradovate_orders', 'tradovate_place_order', 'tradovate_positions'], 'tool list');
  ok(tools.filter(t => /place|cancel|flatten/.test(t.name)).every(t => t.annotations.readOnlyHint === false), 'order tools are not marked read-only');
  eq((await post({ jsonrpc: '2.0', id: 3, method: 'nope' })).body.error.code, -32601, 'unknown method');

  const accts = await call('tradovate_accounts');
  eq([accts.isError, accts.json[0].id, accts.json[0].name], [false, 11, 'DEMO123'], 'accounts');
  eq(fake.state.signIns, 1, 'signed in once');
  const signInCall = fake.calls.find(c => c.path === '/v1/auth/accesstokenrequest');
  eq([signInCall.body.name, signInCall.body.cid, signInCall.body.deviceId, signInCall.body.appId], ['u', 'c', 'd', 'StarNet'], 'sign-in body');
  const pos = await call('tradovate_positions');
  eq([pos.json[0].contract, pos.json[0].netPos], ['MESH7', 1], 'positions carry contract names');
  eq((await call('tradovate_orders', { limit: 2 })).json.map(o => o.id), [3, 2], 'orders newest first, limited');
  eq((await call('tradovate_balance', { accountId: 11 })).json.netLiq, 50000, 'balance');
  eq((await call('tradovate_find_contract', { name: 'MESH7' })).json, [{ id: 501, name: 'MESH7' }], 'find exact contract');
  eq((await call('tradovate_find_contract', { name: 'MES' })).json.length, 2, 'suggest by root');
  eq(fake.state.signIns, 1, 'token reused across calls');

  const before = fake.calls.length;
  const big = await call('tradovate_place_order', { accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 5 });
  ok(big.isError && /over the limit/.test(big.text), 'oversized order refused');
  const es = await call('tradovate_place_order', { accountId: 11, action: 'Buy', symbol: 'ESH7', orderQty: 1 });
  ok(es.isError && /allowed list/.test(es.text), 'symbol off the list refused');
  eq(fake.calls.length, before, 'refused orders never reach Tradovate');

  const placed = await call('tradovate_place_order', { accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 1, orderType: 'Limit', price: 6000.5 });
  ok(!placed.isError && placed.json.orderId > 9000 && placed.json.environment === 'demo', 'order placed');
  const sent = fake.calls.filter(c => c.path === '/v1/order/placeorder').pop().body;
  eq(sent, { accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 1, orderType: 'Limit', timeInForce: 'Day', isAutomated: true, price: 6000.5 }, 'placeorder body');
  ok(!(await call('tradovate_place_order', { accountId: 11, action: 'Sell', symbol: 'MNQH7', orderQty: 1 })).isError, 'second order placed');
  const third = await call('tradovate_place_order', { accountId: 11, action: 'Sell', symbol: 'MESH7', orderQty: 1 });
  ok(third.isError && /daily limit/.test(third.text), 'daily cap stops the third order');

  const auditLines = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  eq([auditLines.length, auditLines.filter(l => l.sent).length], [5, 2], 'every attempt audited, 2 sent');

  /* daily cap survives a restart: a fresh server over the same audit file still refuses */
  const mcp2 = createServer(cfg, { baseUrl: 'http://127.0.0.1:' + fakePort + '/v1', auditFile });
  const port2 = await listen(mcp2);
  const r2 = await fetch('http://127.0.0.1:' + port2 + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-token-123' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tradovate_place_order', arguments: { accountId: 11, action: 'Buy', symbol: 'MESH7', orderQty: 1 } } }) });
  ok(/daily limit/.test((await r2.json()).result.content[0].text), 'daily cap counted from the audit log after restart');
  mcp2.close();

  const cancel = await call('tradovate_cancel_order', { orderId: 9001 });
  eq([cancel.isError, fake.calls.filter(c => c.path === '/v1/order/cancelorder').pop().body], [false, { orderId: 9001, isAutomated: true }], 'cancel');
  const flat = await call('tradovate_flatten_position', { accountId: 11, contractId: 501 });
  eq([flat.isError, fake.calls.filter(c => c.path === '/v1/order/liquidateposition').pop().body], [false, { accountId: 11, contractId: 501, admin: false, isAutomated: true }], 'flatten');
  mcp.close();

  /* token renewal: a token near expiry is renewed, not re-requested */
  fake.state.expiresInMs = 10 * 60 * 1000;   // inside the 15-minute renewal window
  const c2 = makeTradovateClient({ creds: cfg.creds, baseUrl: 'http://127.0.0.1:' + fakePort + '/v1' });
  const s0 = fake.state.signIns, r0 = fake.state.renewals;
  await c2.get('/account/list');
  await c2.get('/account/list');
  eq([fake.state.signIns - s0, fake.state.renewals - r0], [1, 1], 'second call renews the near-expiry token');

  /* sign-in refusal surfaces Tradovate's errorText */
  fake.state.signInError = 'Incorrect username or password';
  const c3 = makeTradovateClient({ creds: cfg.creds, baseUrl: 'http://127.0.0.1:' + fakePort + '/v1' });
  let msg = '';
  try { await c3.get('/account/list'); } catch (e) { msg = e.message; }
  ok(/Incorrect username or password/.test(msg), 'sign-in errorText surfaced');
  let missing = '';
  try { await makeTradovateClient({ creds: { name: 'u' }, baseUrl: 'http://127.0.0.1:1/v1' }).get('/x'); } catch (e) { missing = e.message; }
  ok(/missing Tradovate credential: password/.test(missing), 'missing credential named before any request');

  fake.server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  report('tradovate-connector');
})().catch(e => { console.log('FAIL: threw ' + (e && e.stack || e)); process.exit(1); });
