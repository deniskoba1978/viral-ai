'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Address, beginCell, toNano } = require('@ton/core');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const PORT = Number(process.env.PORT) || 8080;
const TONCENTER = process.env.TONCENTER_URL || 'https://toncenter.com/api/v3';
const STONFI = process.env.STONFI_URL || 'https://api.ston.fi';
const API_KEY = process.env.TONCENTER_API_KEY || '';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '';

const owner = Address.parse(config.ownerWallet);
const master = Address.parse(config.jettonMaster);
const isFixed = p => /^\d+(\.\d+)?$/.test(String(p.priceFrs)) && Number(p.priceFrs) > 0;
const plans = config.plans.filter(p => isFixed(p) || Number(p.priceUsd) > 0);
let decimals = null;

// No database: each order is a signed token kept by the buyer, and the blockchain is the record of payment.
// This lets the server run on free hosting that erases files on restart.
if (ADMIN_KEY.length < 16) { console.error('Задайте переменную ADMIN_KEY длиной от 16 символов.'); process.exit(1); }
const signature = data => crypto.createHmac('sha256', ADMIN_KEY).update('order:' + data).digest('base64url');
function sign(order) {
  const data = Buffer.from(JSON.stringify(order)).toString('base64url');
  return data + '.' + signature(data);
}
function unsign(token) {
  const [data, mac] = String(token).split('.');
  const good = Buffer.from(signature(data || ''));
  const given = Buffer.from(mac || '');
  if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) return null;
  return JSON.parse(Buffer.from(data, 'base64url').toString());
}
const TRIAL_DAYS = Number(config.trialDays) || 30;
// The trial is a signed token kept in the browser, like the orders: no database needed.
const trialState = start => ({ expiresAt: start + TRIAL_DAYS * 86400, active: start + TRIAL_DAYS * 86400 > Date.now() / 1000 });
const paid = new Map(); // order id -> payment time, only to spare toncenter requests

// toncenter allows about 1 request per second without a key, so requests are queued.
let queue = Promise.resolve();
function chain(endpoint, params) {
  const url = `${TONCENTER}/${endpoint}?${new URLSearchParams(params)}`;
  const run = queue.then(async () => {
    const res = await fetch(url, { headers: API_KEY ? { 'X-API-Key': API_KEY } : {}, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`toncenter ${res.status}`);
    return res.json();
  });
  queue = run.catch(() => {}).then(() => new Promise(r => setTimeout(r, API_KEY ? 120 : 1100)));
  return run;
}

async function getDecimals() {
  if (decimals !== null) return decimals;
  let value = process.env.FRS_DECIMALS;
  if (value === undefined) {
    const data = await chain('jetton/masters', { address: master.toString(), limit: 1 });
    value = data.jetton_masters?.[0]?.jetton_content?.decimals;
  }
  if (!/^\d{1,2}$/.test(String(value))) throw new Error('Не удалось узнать decimals токена FRS. Задайте переменную FRS_DECIMALS.');
  decimals = Number(value);
  return decimals;
}

function toUnits(amount, d) {
  const [whole, frac = ''] = String(amount).split('.');
  if (frac.length > d) throw new Error('В цене больше знаков после точки, чем у токена.');
  return BigInt(whole + frac.padEnd(d, '0'));
}

// FRS price in USD from STON.fi, cached for one minute.
let rate = { value: 0, at: 0 };
async function getRate() {
  if (Date.now() - rate.at < 60000) return rate.value;
  const res = await fetch(`${STONFI}/v1/assets/${master.toString()}`, { signal: AbortSignal.timeout(10000) });
  const value = res.ok ? Number((await res.json()).asset?.dex_price_usd) : NaN;
  const { min, max } = config.rateUsdLimits || {};
  // A thin pool can be pushed up or down, so an unusual rate pauses payments.
  if (!(value > 0) || !Number.isFinite(value) || (min && value < min) || (max && value > max)) {
    console.warn('Курс FRS недоступен или вне границ:', res.status, value);
    throw Object.assign(new Error('Курс FRS сейчас недоступен. Попробуйте позже.'), { status: 503 });
  }
  rate = { value, at: Date.now() };
  return value;
}

// A fixed priceFrs wins; otherwise the USD price is converted and rounded up.
async function priceInFrs(plan, d) {
  if (isFixed(plan)) return String(plan.priceFrs);
  const digits = Math.min(2, d), step = 10 ** digits;
  return (Math.ceil(Number(plan.priceUsd) / await getRate() * step) / step).toFixed(digits);
}

const same = (value, address) => { try { return Address.parse(value).equals(address); } catch { return false; } };

async function createOrder(wallet, planId) {
  const plan = plans.find(p => p.id === planId);
  if (!plan) throw Object.assign(new Error('Тариф не найден.'), { status: 400 });
  let buyer;
  try { buyer = Address.parse(wallet); } catch { throw Object.assign(new Error('Неверный адрес кошелька.'), { status: 400 }); }
  const d = await getDecimals();
  const price = await priceInFrs(plan, d);
  const units = toUnits(price, d);

  const data = await chain('jetton/wallets', { owner_address: buyer.toString(), jetton_address: master.toString(), limit: 1 });
  const jettonWallet = data.jetton_wallets?.[0];
  if (!jettonWallet || BigInt(jettonWallet.balance) < units) {
    throw Object.assign(new Error(`Недостаточно FRS: нужно ${price}. Купите FRS через STON.fi.`), { status: 402 });
  }

  const now = Math.floor(Date.now() / 1000);
  const id = crypto.randomBytes(12).toString('hex');
  const queryId = crypto.randomBytes(8).readBigUInt64BE() >> 1n;
  const secret = sign({ id, buyer: buyer.toRawString(), days: plan.days, units: units.toString(), queryId: queryId.toString(), createdAt: now });

  // TEP-74 jetton transfer with a text comment.
  const comment = beginCell().storeUint(0, 32).storeStringTail('ViralAI ' + id).endCell();
  const body = beginCell()
    .storeUint(0x0f8a7ea5, 32)
    .storeUint(queryId, 64)
    .storeCoins(units)
    .storeAddress(owner)
    .storeAddress(buyer)          // unused TON comes back to the buyer
    .storeBit(false)
    .storeCoins(1n)
    .storeBit(true).storeRef(comment)
    .endCell();

  return {
    orderId: id,
    secret,
    price,
    transaction: {
      validUntil: now + 600,
      network: '-239',
      messages: [{ address: Address.parse(jettonWallet.address).toString(), amount: toNano('0.05').toString(), payload: body.toBoc().toString('base64') }]
    }
  };
}

async function checkPayment(order) {
  if (paid.has(order.id)) return paid.get(order.id);
  const buyer = Address.parse(order.buyer);
  const data = await chain('jetton/transfers', {
    owner_address: buyer.toString(), direction: 'out', jetton_master: master.toString(),
    start_utime: order.createdAt - 60, limit: 100
  });
  const hit = (data.jetton_transfers || []).find(t =>
    t.transaction_aborted === false &&
    same(t.jetton_master, master) &&
    same(t.source, buyer) &&
    same(t.destination, owner) &&
    String(t.query_id) === order.queryId &&
    BigInt(t.amount) >= BigInt(order.units));
  if (!hit) return 0;
  // Reject a transfer that started but failed further along the chain.
  const actions = await chain('actions', { trace_id: hit.trace_id, limit: 50 });
  if ((actions.actions || []).some(a => a.type === 'jetton_transfer' && a.success === false)) return 0;
  // The term starts at the time recorded in the blockchain, so it survives restarts.
  paid.set(order.id, Number(hit.transaction_now));
  return paid.get(order.id);
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 4096) throw Object.assign(new Error('Слишком большой запрос.'), { status: 413 }); }
  try { return JSON.parse(raw || '{}') || {}; } catch { throw Object.assign(new Error('Неверный JSON.'), { status: 400 }); }
}

const hits = new Map();
setInterval(() => hits.clear(), 60000).unref();
function limit(req, kind, max) {
  // Behind Render's proxy the socket address is the same for everybody.
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  const key = kind + ip;
  hits.set(key, (hits.get(key) || 0) + 1);
  if (hits.get(key) > max) throw Object.assign(new Error('Слишком много запросов, подождите минуту.'), { status: 429 });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
  }
  if (req.method === 'GET' && url.pathname === '/legal.html') {
    const page = fs.readFileSync(path.join(__dirname, 'legal.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page);
  }
  if (req.method === 'POST' && url.pathname === '/api/trial') {
    limit(req, 'trial', 5);
    const { agree } = await readBody(req);
    if (agree !== true) return send(res, 400, { error: 'Нужно принять условия.' });
    const start = Math.floor(Date.now() / 1000);
    console.log('CONSENT trial', new Date().toISOString());
    return send(res, 200, { token: sign({ kind: 'trial', start }), ...trialState(start) });
  }
  if (req.method === 'GET' && url.pathname === '/api/trial') {
    limit(req, 'trialcheck', 60);
    const trial = unsign((req.headers.authorization || '').replace(/^Bearer /, ''));
    if (!trial || trial.kind !== 'trial') return send(res, 404, { error: 'Пробный период не найден.' });
    return send(res, 200, trialState(trial.start));
  }
  if (req.method === 'GET' && url.pathname === '/api/plans') {
    const list = [];
    for (const plan of plans) {
      const priceFrs = await getDecimals().then(d => priceInFrs(plan, d)).catch(() => null);
      list.push({ id: plan.id, title: plan.title, days: plan.days, priceUsd: isFixed(plan) ? null : plan.priceUsd, priceFrs });
    }
    return send(res, 200, { plans: list });
  }
  if (req.method === 'POST' && url.pathname === '/api/order') {
    limit(req, 'order', 10);
    // Crypto payments stay off unless config.json sets "frsPayments": true.
    if (config.frsPayments !== true) return send(res, 503, { error: 'Оплата пока не подключена.' });
    const { wallet, planId, agree, startNow } = await readBody(req);
    if (agree !== true || startNow !== true) return send(res, 400, { error: 'Отметьте оба согласия перед оплатой.' });
    console.log('CONSENT order', new Date().toISOString(), String(wallet).slice(0, 70));
    return send(res, 200, await createOrder(String(wallet || ''), String(planId || '')));
  }
  const match = url.pathname.match(/^\/api\/order\/([a-f0-9]{24})$/);
  if (req.method === 'GET' && match) {
    limit(req, 'check', 60);
    const order = unsign((req.headers.authorization || '').replace(/^Bearer /, ''));
    if (!order || order.id !== match[1]) return send(res, 404, { error: 'Заказ не найден.' });
    const paidAt = await checkPayment(order);
    const expiresAt = paidAt ? paidAt + order.days * 86400 : 0;
    return send(res, 200, { paid: Boolean(paidAt), paidAt, days: order.days, expiresAt, active: expiresAt > Date.now() / 1000 });
  }
  if (req.method === 'POST' && url.pathname === '/api/admin') {
    limit(req, 'admin', 5);
    const { key } = await readBody(req);
    const hash = v => crypto.createHash('sha256').update(String(v)).digest();
    if (!crypto.timingSafeEqual(hash(key), hash(ADMIN_KEY))) return send(res, 403, { error: 'Неверный ключ автора.' });
    return send(res, 200, { admin: true });
  }
  send(res, 404, { error: 'Не найдено.' });
}

http.createServer((req, res) => handle(req, res).catch(err => {
  if (!err.status) console.error(err);
  send(res, err.status || 502, { error: err.status ? err.message : 'Сервер не смог обратиться к блокчейну. Повторите позже.' });
})).listen(PORT, () => {
  console.log(`ViralAI Studio: http://localhost:${PORT}`);
  if (!plans.length) console.warn('ВНИМАНИЕ: в config.json не заданы цены (priceUsd или priceFrs). Оплата отключена.');
});
