#!/usr/bin/env node
/* connectors/tradovate/server.js — a local MCP server that lets StarNet agents use a Tradovate DEMO account.

   Run it on the same computer as StarNet:   node connectors/tradovate/server.js
   then add it in StarNet under ABILITIES › MCP CONNECTORS as an HTTP connector:
     URL   http://127.0.0.1:8790/mcp
     Token the connector token this server prints on start (kept in connectors/tradovate/.connector-token)

   Safety rails, all enforced HERE, whatever the agent asks for:
   - Demo environment only (tradovate.js has no live URL setting).
   - Every order is sent with isAutomated:true, as exchange rules require for orders placed by software.
   - Order size is capped (TRADOVATE_MAX_QTY, default 1 contract).
   - Optional symbol allowlist by contract root (TRADOVATE_ALLOWED_SYMBOLS=MES,MNQ).
   - Daily order cap (TRADOVATE_MAX_ORDERS_PER_DAY, default 20), counted from the audit log so a restart does not reset it.
   - Only Market, Limit, Stop and StopLimit orders.
   - Every order attempt, allowed or refused, is appended to connectors/tradovate/orders.jsonl.
   - Listens on 127.0.0.1 only, requires the bearer token, and refuses a foreign Host header (DNS rebinding).
   StarNet adds its own approval prompt before each connector call; choose "once", not "always", for order tools.

   Credentials come from environment variables or connectors/tradovate/.env (git-ignored). Never paste them into a chat. */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { makeTradovateClient, TradovateError, DEMO_BASE_URL } = require('./tradovate.js');

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'starnet-tradovate-demo', version: '0.1.0' };
const ORDER_TYPES = ['Market', 'Limit', 'Stop', 'StopLimit'];
const TIME_IN_FORCE = ['Day', 'GTC', 'IOC', 'FOK'];
const MAX_BODY = 1024 * 1024;

/* ---------- config ---------- */

function parseDotEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, eq).trim()] = v;
  }
  return out;
}

function loadConfig(env, dir) {
  let fileEnv = {};
  try { fileEnv = parseDotEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8')); } catch (e) { /* no .env: env vars only */ }
  const E = (k, d) => (env[k] != null && env[k] !== '') ? env[k] : (fileEnv[k] != null && fileEnv[k] !== '' ? fileEnv[k] : d);
  const posInt = (k, d) => { const n = Number(E(k, d)); return Number.isInteger(n) && n > 0 ? n : d; };
  const allowed = String(E('TRADOVATE_ALLOWED_SYMBOLS', '')).split(/[,;\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
  return {
    port: posInt('TRADOVATE_CONNECTOR_PORT', 8790),
    creds: {
      name: E('TRADOVATE_USERNAME', ''), password: E('TRADOVATE_PASSWORD', ''),
      cid: E('TRADOVATE_CID', ''), sec: E('TRADOVATE_SEC', ''),
      appId: E('TRADOVATE_APP_ID', 'StarNet'), appVersion: E('TRADOVATE_APP_VERSION', '1.0'),
      deviceId: E('TRADOVATE_DEVICE_ID', '')
    },
    maxQty: posInt('TRADOVATE_MAX_QTY', 1),
    maxOrdersPerDay: posInt('TRADOVATE_MAX_ORDERS_PER_DAY', 20),
    allowedRoots: allowed,
    connectorToken: E('TRADOVATE_CONNECTOR_TOKEN', ''),
    dir
  };
}

function ensureDeviceId(cfg) {
  if (cfg.creds.deviceId) return;
  const f = path.join(cfg.dir, '.device-id');
  try { cfg.creds.deviceId = fs.readFileSync(f, 'utf8').trim(); } catch (e) { /* first run */ }
  if (!cfg.creds.deviceId) { cfg.creds.deviceId = crypto.randomUUID(); fs.writeFileSync(f, cfg.creds.deviceId + '\n', { mode: 0o600 }); }
}

function ensureConnectorToken(cfg) {
  if (cfg.connectorToken) return cfg.connectorToken;
  const f = path.join(cfg.dir, '.connector-token');
  try { cfg.connectorToken = fs.readFileSync(f, 'utf8').trim(); } catch (e) { /* first run */ }
  if (!cfg.connectorToken) { cfg.connectorToken = crypto.randomBytes(24).toString('hex'); fs.writeFileSync(f, cfg.connectorToken + '\n', { mode: 0o600 }); }
  return cfg.connectorToken;
}

/* ---------- order guard + audit ---------- */

const MONTH_CODES = 'FGHJKMNQUVXZ';
function contractRoot(symbol) {
  const s = String(symbol || '').toUpperCase().trim();
  const m = s.match(/^([A-Z0-9]+?)([FGHJKMNQUVXZ])(\d{1,2})$/);
  return m && MONTH_CODES.includes(m[2]) ? m[1] : s;
}

function localDay(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function makeAudit(file, now) {
  function sentToday() {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return 0; }
    const today = localDay(now());
    let n = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); if (r.sent && localDay(Date.parse(r.at)) === today) n++; } catch (e) { /* skip a torn line */ }
    }
    return n;
  }
  function write(rec) {
    fs.appendFileSync(file, JSON.stringify(Object.assign({ at: new Date(now()).toISOString() }, rec)) + '\n');
  }
  return { sentToday, write };
}

function checkOrder(args, cfg, sentToday) {
  const problems = [];
  const action = args.action;
  if (action !== 'Buy' && action !== 'Sell') problems.push('action must be "Buy" or "Sell"');
  const symbol = String(args.symbol || '').toUpperCase().trim();
  if (!/^[A-Z0-9]{2,12}$/.test(symbol)) problems.push('symbol must be a contract name such as MESH7');
  const qty = args.orderQty;
  if (!Number.isInteger(qty) || qty < 1) problems.push('orderQty must be a whole number of contracts, 1 or more');
  else if (qty > cfg.maxQty) problems.push('orderQty ' + qty + ' is over the limit of ' + cfg.maxQty + ' contract(s) per order (TRADOVATE_MAX_QTY)');
  const type = args.orderType || 'Market';
  if (!ORDER_TYPES.includes(type)) problems.push('orderType must be one of ' + ORDER_TYPES.join(', '));
  const num = v => typeof v === 'number' && Number.isFinite(v) && v > 0;
  if ((type === 'Limit' || type === 'StopLimit') && !num(args.price)) problems.push(type + ' orders need a positive price');
  if ((type === 'Stop' || type === 'StopLimit') && !num(args.stopPrice)) problems.push(type + ' orders need a positive stopPrice');
  const tif = args.timeInForce || 'Day';
  if (!TIME_IN_FORCE.includes(tif)) problems.push('timeInForce must be one of ' + TIME_IN_FORCE.join(', '));
  if (!Number.isInteger(args.accountId) || args.accountId < 1) problems.push('accountId must be the numeric id from tradovate_accounts');
  if (cfg.allowedRoots.length && symbol && !cfg.allowedRoots.includes(contractRoot(symbol))) {
    problems.push(contractRoot(symbol) + ' is not on the allowed list (' + cfg.allowedRoots.join(', ') + ')');
  }
  if (sentToday >= cfg.maxOrdersPerDay) problems.push('the daily limit of ' + cfg.maxOrdersPerDay + ' orders is reached (TRADOVATE_MAX_ORDERS_PER_DAY)');
  const body = { accountId: args.accountId, action, symbol, orderQty: qty, orderType: type, timeInForce: tif, isAutomated: true };
  if (type === 'Limit' || type === 'StopLimit') body.price = args.price;
  // Tradovate's docs list `price` as required for Stop orders and `price` + `stopPrice` for StopLimit. The tool
  // keeps one meaning per field (price = limit, stopPrice = trigger), so a Stop's trigger is sent in both.
  if (type === 'Stop') { body.price = args.stopPrice; body.stopPrice = args.stopPrice; }
  if (type === 'StopLimit') body.stopPrice = args.stopPrice;
  return { problems, body };
}

/* ---------- tools ---------- */

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const TOOLS = [
  { name: 'tradovate_accounts', title: 'List demo accounts', annotations: READ,
    description: 'List the Tradovate DEMO accounts this connector can see, with their numeric ids.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'tradovate_balance', title: 'Account balance', annotations: READ,
    description: 'Cash balance snapshot (net liquidation, open and realized P&L, margin) for one DEMO account.',
    inputSchema: { type: 'object', properties: { accountId: { type: 'integer', minimum: 1 } }, required: ['accountId'], additionalProperties: false } },
  { name: 'tradovate_positions', title: 'Open positions', annotations: READ,
    description: 'Positions on the DEMO accounts, with the contract name for each. netPos > 0 is long, < 0 is short.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'tradovate_orders', title: 'Orders', annotations: READ,
    description: 'Orders on the DEMO accounts, newest first (working, filled, cancelled, rejected).',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } }, additionalProperties: false } },
  { name: 'tradovate_find_contract', title: 'Find a contract', annotations: READ,
    description: 'Look up a futures contract by exact name (for example MESH7 or NQM7), or list matches for a root such as MES.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 20 } }, required: ['name'], additionalProperties: false } },
  { name: 'tradovate_place_order', title: 'Place a DEMO order', annotations: WRITE,
    description: 'Place an order on a Tradovate DEMO (simulated money) account. Limits set by the owner apply: maximum contracts per order, optional allowed symbols, and a daily order cap. Market, Limit, Stop or StopLimit only.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['accountId', 'action', 'symbol', 'orderQty'],
      properties: {
        accountId: { type: 'integer', minimum: 1, description: 'numeric id from tradovate_accounts' },
        action: { type: 'string', enum: ['Buy', 'Sell'] },
        symbol: { type: 'string', description: 'contract name, for example MESH7' },
        orderQty: { type: 'integer', minimum: 1 },
        orderType: { type: 'string', enum: ORDER_TYPES, default: 'Market' },
        price: { type: 'number', description: 'limit price (Limit, StopLimit)' },
        stopPrice: { type: 'number', description: 'trigger price (Stop, StopLimit)' },
        timeInForce: { type: 'string', enum: TIME_IN_FORCE, default: 'Day' }
      } } },
  { name: 'tradovate_cancel_order', title: 'Cancel a DEMO order', annotations: WRITE,
    description: 'Cancel a working order on a Tradovate DEMO account.',
    inputSchema: { type: 'object', properties: { orderId: { type: 'integer', minimum: 1 } }, required: ['orderId'], additionalProperties: false } },
  { name: 'tradovate_flatten_position', title: 'Flatten a DEMO position', annotations: WRITE,
    description: 'Close (liquidate) the whole position in one contract on a Tradovate DEMO account, and cancel its working orders.',
    inputSchema: { type: 'object', properties: { accountId: { type: 'integer', minimum: 1 }, contractId: { type: 'integer', minimum: 1 } }, required: ['accountId', 'contractId'], additionalProperties: false } }
];

function makeToolRunner(cfg, client, audit) {
  const contractNames = new Map();
  async function nameOf(contractId) {
    if (contractNames.has(contractId)) return contractNames.get(contractId);
    let name = null;
    try { const c = await client.get('/contract/item', { id: String(contractId) }); name = c && c.name || null; } catch (e) { /* name is a convenience */ }
    contractNames.set(contractId, name);
    return name;
  }

  const handlers = {
    async tradovate_accounts() {
      const list = await client.get('/account/list') || [];
      return list.map(a => ({ id: a.id, name: a.name, active: a.active, accountType: a.accountType, archived: a.archived }));
    },
    async tradovate_balance(a) {
      const r = await client.post('/cashBalance/getcashbalancesnapshot', { accountId: a.accountId });
      if (r && r.errorText) throw new TradovateError(r.errorText);
      return r;
    },
    async tradovate_positions() {
      const list = await client.get('/position/list') || [];
      const out = [];
      for (const p of list) {
        out.push({ accountId: p.accountId, contractId: p.contractId, contract: await nameOf(p.contractId), netPos: p.netPos, netPrice: p.netPrice,
          bought: p.bought, sold: p.sold, tradeDate: p.tradeDate });
      }
      return out;
    },
    async tradovate_orders(a) {
      const list = (await client.get('/order/list') || []).slice().sort((x, y) => (y.id || 0) - (x.id || 0));
      return list.slice(0, (a && a.limit) || 50).map(o => ({ id: o.id, accountId: o.accountId, contractId: o.contractId, action: o.action,
        ordStatus: o.ordStatus, timestamp: o.timestamp, automated: o.automated }));
    },
    async tradovate_find_contract(a) {
      const name = String(a.name || '').toUpperCase().trim();
      if (!/^[A-Z0-9]{1,20}$/.test(name)) throw new TradovateError('name must be letters and digits only');
      if (/[FGHJKMNQUVXZ]\d{1,2}$/.test(name)) {
        try { const c = await client.get('/contract/find', { name }); if (c && c.id) return [{ id: c.id, name: c.name }]; } catch (e) { /* fall back to suggest */ }
      }
      const list = await client.get('/contract/suggest', { t: name, l: '10' }) || [];
      return list.map(c => ({ id: c.id, name: c.name }));
    },
    async tradovate_place_order(a) {
      const { problems, body } = checkOrder(a, cfg, audit.sentToday());
      if (problems.length) {
        audit.write({ tool: 'place_order', sent: false, refused: problems, request: body });
        throw new TradovateError('order refused by connector limits: ' + problems.join('; '));
      }
      let r;
      try { r = await client.post('/order/placeorder', body); }
      catch (e) { audit.write({ tool: 'place_order', sent: true, request: body, error: String(e.message) }); throw e; }
      audit.write({ tool: 'place_order', sent: true, request: body, result: r });
      if (!r || !r.orderId) throw new TradovateError('Tradovate rejected the order: ' + ((r && (r.failureText || r.failureReason)) || 'no order id returned'));
      return { orderId: r.orderId, environment: 'demo', sent: body };
    },
    async tradovate_cancel_order(a) {
      const r = await client.post('/order/cancelorder', { orderId: a.orderId, isAutomated: true });
      audit.write({ tool: 'cancel_order', sent: true, request: { orderId: a.orderId }, result: r });
      if (r && r.failureReason && r.failureReason !== 'Success') throw new TradovateError('cancel failed: ' + (r.failureText || r.failureReason));
      return { cancelled: a.orderId, commandId: r && r.commandId };
    },
    async tradovate_flatten_position(a) {
      const body = { accountId: a.accountId, contractId: a.contractId, admin: false, isAutomated: true };
      const r = await client.post('/order/liquidateposition', body);
      audit.write({ tool: 'flatten_position', sent: true, request: body, result: r });
      if (r && r.failureReason && r.failureReason !== 'Success' && !r.orderId) throw new TradovateError('flatten failed: ' + (r.failureText || r.failureReason));
      return { flattened: true, orderId: r && r.orderId };
    }
  };

  return async function run(name, args) {
    const h = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : null;
    if (!h) return { isError: true, content: [{ type: 'text', text: 'unknown tool ' + name }] };
    try {
      const out = await h(args || {});
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: String(e && e.message || e) }] };
    }
  };
}

/* ---------- MCP over HTTP ---------- */

function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function createServer(cfg, deps) {
  deps = deps || {};
  const now = deps.now || Date.now;
  const client = deps.client || makeTradovateClient({ creds: cfg.creds, baseUrl: deps.baseUrl, fetchImpl: deps.fetchImpl, now });
  const audit = makeAudit(deps.auditFile || path.join(cfg.dir, 'orders.jsonl'), now);
  const runTool = makeToolRunner(cfg, client, audit);
  const token = cfg.connectorToken;
  if (!token) throw new Error('createServer: a connector token is required');

  async function rpc(msg) {
    const id = msg && msg.id;
    const reply = result => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'invalid request');
    if (id === undefined || id === null) return null;   // notification: nothing to send back
    switch (msg.method) {
      case 'initialize':
        return reply({ protocolVersion: (msg.params && msg.params.protocolVersion) || PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO,
          instructions: 'Tradovate DEMO account tools. Orders use simulated money and are limited by the owner\'s caps.' });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': {
        const p = msg.params || {};
        return reply(await runTool(p.name, p.arguments));
      }
      default: return fail(-32601, 'method not found: ' + msg.method);
    }
  }

  const server = http.createServer((req, res) => {
    const send = (status, obj, extra) => {
      const body = obj === undefined ? '' : JSON.stringify(obj);
      res.writeHead(status, Object.assign({ 'Content-Type': 'application/json' }, extra || {}));
      res.end(body);
    };
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return send(403, { error: 'forbidden_host' });
    const url = (req.url || '').split('?')[0];
    if (url === '/health' && req.method === 'GET') return send(200, { ok: true, environment: 'demo', server: SERVER_INFO });
    if (url !== '/mcp') return send(404, { error: 'not_found' });
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7), token)) return send(401, { error: 'unauthorized' });
    if (req.method === 'DELETE') return send(204);
    if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' }, { Allow: 'POST' });
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { req.destroy(); } else chunks.push(c); });
    req.on('end', async () => {
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
      try {
        if (Array.isArray(msg)) {
          const out = (await Promise.all(msg.map(rpc))).filter(Boolean);
          return out.length ? send(200, out) : send(202);
        }
        const out = await rpc(msg);
        return out ? send(200, out) : send(202);
      } catch (e) {
        return send(500, { jsonrpc: '2.0', id: msg && msg.id, error: { code: -32603, message: 'internal error' } });
      }
    });
  });
  return server;
}

function main() {
  const cfg = loadConfig(process.env, __dirname);
  ensureDeviceId(cfg);
  const token = ensureConnectorToken(cfg);
  const missing = ['name', 'password', 'cid', 'sec'].filter(k => !cfg.creds[k]);
  const server = createServer(cfg);
  server.listen(cfg.port, '127.0.0.1', () => {
    console.log('Tradovate DEMO connector for StarNet');
    console.log('  Tradovate API : ' + DEMO_BASE_URL + ' (demo only)');
    console.log('  MCP URL       : http://127.0.0.1:' + cfg.port + '/mcp');
    console.log('  Token         : ' + token);
    console.log('  Limits        : max ' + cfg.maxQty + ' contract(s) per order, ' + cfg.maxOrdersPerDay + ' orders per day' +
      (cfg.allowedRoots.length ? ', symbols ' + cfg.allowedRoots.join(',') : ', any symbol'));
    if (missing.length) console.log('  WARNING: missing ' + missing.map(k => ({ name: 'TRADOVATE_USERNAME', password: 'TRADOVATE_PASSWORD', cid: 'TRADOVATE_CID', sec: 'TRADOVATE_SEC' })[k]).join(', ') + ' in connectors/tradovate/.env; tools will fail until they are set.');
  });
}

if (require.main === module) main();

module.exports = { createServer, loadConfig, checkOrder, contractRoot, parseDotEnv, TOOLS };
