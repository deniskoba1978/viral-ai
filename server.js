// ViralAI Studio PRO — сервер оплаты услуг в FRS (Jetton, TON mainnet)
// Node.js 18+ | npm i express @ton/core @ton/crypto
// Переменные окружения: ADMIN_KEY (обязательно, от 16 символов), TONCENTER_API_KEY (желательно), PORT
'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Address, Cell, beginCell, toNano } = require('@ton/core');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const TONCENTER_KEY = process.env.TONCENTER_API_KEY || '';
const TONCENTER = 'https://toncenter.com/api/v3';
const GECKO = 'https://api.geckoterminal.com/api/v2';

const CONFIG_FILE = path.join(__dirname, 'config.json');
const ORDERS_FILE = path.join(__dirname, 'orders.json');
const INDEX_FILE = path.join(__dirname, 'index.html');

const ORDER_TTL = 15 * 60;                 // сек: срок на оплату
const INDEX_GRACE = 10 * 60;               // сек: запас на задержку индексации
const GAS_TON = toNano('0.06');            // TON на комиссии (излишек возвращается)
const FORWARD_TON = toNano('0.01');        // чтобы получатель получил уведомление
const OP_JETTON_TRANSFER = 0x0f8a7ea5;     // TEP-74

if (ADMIN_KEY.length < 16) {
  console.error('Задайте ADMIN_KEY длиной не меньше 16 символов');
  process.exit(1);
}

// ---------- Ошибки и файлы ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);                // атомарная замена
}

// ---------- Конфиг ----------
// rateUsdLimits: { "min": 0.0001, "max": 10 } — допустимая цена 1 FRS в USD
// plans: [{ "id": "pro", "title": "PRO", "priceUsd": 5 }]
function validateConfig(c) {
  Address.parse(c.ownerWallet);
  Address.parse(c.frsJettonMaster);
  const l = c.rateUsdLimits;
  if (!l || !(l.min > 0) || !(l.max >= l.min)) throw new Error('rateUsdLimits: нужно 0 < min <= max');
  if (!Array.isArray(c.plans) || !c.plans.length) throw new Error('plans: нужен непустой массив');
  const ids = new Set();
  for (const p of c.plans) {
    if (!p || typeof p.id !== 'string' || !p.id || ids.has(p.id)) throw new Error('plans: id пустой или повторяется');
    if (!Number.isFinite(p.priceUsd) || p.priceUsd <= 0) throw new Error(`plans.${p.id}: priceUsd должен быть > 0`);
    ids.add(p.id);
  }
  return c;
}

let config = validateConfig(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));

// ---------- Заказы ----------
// Ошибка чтения повреждённого файла намеренно останавливает запуск, чтобы не затереть оплаты
const orders = new Map(
  fs.existsSync(ORDERS_FILE)
    ? JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8')).map((o) => [o.orderId, o])
    : []
);
const saveOrders = () => writeJson(ORDERS_FILE, [...orders.values()]);
const now = () => Math.floor(Date.now() / 1000);

// ---------- Внешние API ----------
async function getJson(url, headers = {}) {
  let res;
  try {
    res = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new HttpError(502, 'Внешний API недоступен, повторите позже');
  }
  if (!res.ok) {
    console.error('API', res.status, url.split('?')[0]);
    throw new HttpError(502, res.status === 429 ? 'Превышен лимит API, повторите позже' : 'Ошибка внешнего API');
  }
  return res.json();
}

// Запросы к TonCenter идут по очереди: без ключа лимит 1 запрос/с
let queue = Promise.resolve();
function toncenter(endpoint, params) {
  const url = `${TONCENTER}${endpoint}?${new URLSearchParams(params)}`;
  const run = queue.then(() => getJson(url, TONCENTER_KEY ? { 'X-API-Key': TONCENTER_KEY } : {}));
  const pause = TONCENTER_KEY ? 120 : 1100;
  queue = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, pause)));
  return run;
}

let rateCache = null;
async function getRate() {
  if (!rateCache || Date.now() - rateCache.at > 60_000) {
    const master = Address.parse(config.frsJettonMaster).toString();
    const data = await getJson(`${GECKO}/networks/ton/tokens/${master}`);
    const a = data?.data?.attributes || {};
    const usd = Number(a.price_usd);
    const decimals = Number(a.decimals ?? NaN);
    if (!(usd > 0) || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
      throw new HttpError(503, 'Курс FRS сейчас недоступен');
    }
    rateCache = { at: Date.now(), usd, decimals };
  }
  // Курс вне коридора не подрезаем, а останавливаем продажи: защита от манипуляции пулом
  const { min, max } = config.rateUsdLimits;
  if (rateCache.usd < min || rateCache.usd > max) throw new HttpError(503, 'Курс FRS вне допустимых пределов');
  return rateCache;
}

async function getJettonWallet(owner) {
  const data = await toncenter('/jetton/wallets', {
    owner_address: owner.toRawString(),
    jetton_address: Address.parse(config.frsJettonMaster).toRawString(),
    limit: '1',
  });
  const w = data.jetton_wallets?.[0];
  if (!w) throw new HttpError(402, 'На этом кошельке нет FRS');
  return { address: Address.parse(w.address), balance: BigInt(w.balance) };
}

// USD -> минимальные единицы FRS, округление вверх
function toUnits(priceUsd, rateUsd, decimals) {
  const [int, frac = ''] = (priceUsd / rateUsd).toFixed(decimals).split('.');
  return BigInt(int + frac.padEnd(decimals, '0')) + 1n;
}

function buildPayload({ queryId, amount, destination, responseTo, comment }) {
  const forward = beginCell().storeUint(0, 32).storeStringTail(comment).endCell();
  return beginCell()
    .storeUint(OP_JETTON_TRANSFER, 32)
    .storeUint(queryId, 64)
    .storeCoins(amount)
    .storeAddress(destination)
    .storeAddress(responseTo)
    .storeBit(false)                 // custom_payload отсутствует
    .storeCoins(FORWARD_TON)
    .storeBit(true).storeRef(forward)
    .endCell()
    .toBoc()
    .toString('base64');
}

// ---------- Проверка оплаты ----------
const same = (a, b) => { try { return Address.parse(a).equals(Address.parse(b)); } catch { return false; } };

function commentOf(base64) {
  try {
    const s = Cell.fromBase64(base64).beginParse();
    return s.loadUint(32) === 0 ? s.loadStringTail() : null;
  } catch { return null; }
}

async function findPayment(order) {
  const used = new Set([...orders.values()].map((o) => o.txHash).filter(Boolean));
  for (let offset = 0; offset < 1000; offset += 100) {
    const data = await toncenter('/jetton/transfers', {
      owner_address: order.destination,
      jetton_master: order.jettonMaster,
      direction: 'in',
      start_utime: String(order.createdAt - 60),
      end_utime: String(order.expiresAt + 60),
      limit: '100',
      offset: String(offset),
      sort: 'desc',
    });
    const list = data.jetton_transfers || [];
    const hit = list.find((t) =>
      t.transaction_aborted === false &&
      String(t.query_id) === order.queryId &&
      commentOf(t.forward_payload) === order.orderId &&
      same(t.source, order.wallet) &&
      same(t.destination, order.destination) &&
      same(t.jetton_master, order.jettonMaster) &&
      BigInt(t.amount) >= BigInt(order.amount) &&
      !used.has(t.transaction_hash)
    );
    if (hit) return hit;
    if (list.length < 100) break;
  }
  return null;
}

const publicOrder = (o) => ({
  orderId: o.orderId, planId: o.planId, status: o.status, amount: o.amount,
  expiresAt: o.expiresAt, paidAt: o.paidAt, txHash: o.txHash,
});

// ---------- Сервер ----------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

// Простой лимит по IP (в памяти)
function limit(max, windowMs) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const n = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, n);
    if (n > max) return res.status(429).json({ error: 'Слишком много запросов' });
    next();
  };
}

// Отдаём только index.html: config.json и orders.json не должны быть доступны по HTTP
app.get(['/', '/index.html'], (req, res) => res.sendFile(INDEX_FILE));

app.get('/api/plans', route(async (req, res) => {
  let rate = null;
  try { rate = await getRate(); } catch (e) { if (!(e instanceof HttpError)) throw e; }
  res.json({
    rateUsd: rate?.usd ?? null,
    decimals: rate?.decimals ?? null,
    plans: config.plans.map((p) => ({
      ...p,
      amount: rate ? toUnits(p.priceUsd, rate.usd, rate.decimals).toString() : null,
    })),
  });
}));

app.post('/api/admin', limit(20, 60_000), route(async (req, res) => {
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
  if (!crypto.timingSafeEqual(hash(req.get('x-admin-key') || ''), hash(ADMIN_KEY))) {
    throw new HttpError(401, 'Неверный ключ');
  }
  const { action } = req.body || {};

  if (action === 'config') return res.json(config);
  if (action === 'orders') return res.json([...orders.values()].slice(-200).map(publicOrder));

  if (action === 'update') {
    // Кошелёк и токен через API не меняются намеренно: только правкой файла
    const { plans, rateUsdLimits } = req.body;
    let next;
    try {
      next = validateConfig({ ...config, ...(plans && { plans }), ...(rateUsdLimits && { rateUsdLimits }) });
    } catch (e) { throw new HttpError(400, e.message); }
    writeJson(CONFIG_FILE, next);
    config = next;
    return res.json(config);
  }

  if (action === 'grant') {
    // Бесплатный доступ (например, автору)
    const plan = config.plans.find((p) => p.id === req.body.planId);
    if (!plan) throw new HttpError(400, 'Неизвестный тариф');
    const order = {
      orderId: crypto.randomUUID(), planId: plan.id, status: 'paid', free: true,
      amount: '0', createdAt: now(), expiresAt: now(), paidAt: now(),
    };
    orders.set(order.orderId, order);
    saveOrders();
    return res.json(publicOrder(order));
  }

  throw new HttpError(400, 'action: config | orders | update | grant');
}));

app.post('/api/order', limit(10, 60_000), route(async (req, res) => {
  const { planId, wallet } = req.body || {};
  const plan = config.plans.find((p) => p.id === planId);
  if (!plan) throw new HttpError(400, 'Неизвестный тариф');
  let sender;
  try { sender = Address.parse(wallet); } catch { throw new HttpError(400, 'Неверный адрес кошелька'); }

  const owner = Address.parse(config.ownerWallet);
  const rate = await getRate();
  const amount = toUnits(plan.priceUsd, rate.usd, rate.decimals);
  const jw = await getJettonWallet(sender);
  if (jw.balance < amount) throw new HttpError(402, 'Недостаточно FRS');

  const orderId = crypto.randomUUID();
  const queryId = crypto.randomBytes(8).readBigUInt64BE() >> 1n;
  const createdAt = now();
  const order = {
    orderId, planId: plan.id, status: 'pending',
    wallet: sender.toRawString(),
    destination: owner.toRawString(),
    jettonMaster: Address.parse(config.frsJettonMaster).toRawString(),
    amount: amount.toString(), queryId: queryId.toString(),
    createdAt, expiresAt: createdAt + ORDER_TTL,
  };
  orders.set(orderId, order);
  saveOrders();

  res.status(201).json({
    ...publicOrder(order),
    // Готовый объект для tonConnectUI.sendTransaction()
    transaction: {
      validUntil: order.expiresAt - 60,
      network: '-239',
      from: order.wallet,
      messages: [{
        address: jw.address.toString({ bounceable: true }),
        amount: GAS_TON.toString(),
        payload: buildPayload({ queryId, amount, destination: owner, responseTo: sender, comment: orderId }),
      }],
    },
  });
}));

const checks = new Map();   // orderId -> { at, promise }: не чаще раза в 5 с
app.get('/api/order/:orderId', limit(60, 60_000), route(async (req, res) => {
  const order = orders.get(req.params.orderId);
  if (!order) throw new HttpError(404, 'Заказ не найден');

  if (order.status === 'pending') {
    let check = checks.get(order.orderId);
    if (!check || Date.now() - check.at > 5000) {
      check = {
        at: Date.now(),
        promise: findPayment(order).then((tx) => {
          if (tx && order.status === 'pending') {
            // Между поиском и записью нет await, один перевод не зачтётся дважды
            if ([...orders.values()].some((o) => o.txHash === tx.transaction_hash)) return;
            Object.assign(order, { status: 'paid', paidAt: tx.transaction_now, txHash: tx.transaction_hash });
            saveOrders();
          } else if (!tx && now() > order.expiresAt + INDEX_GRACE) {
            order.status = 'expired';
            saveOrders();
          }
        }),
      };
      checks.set(order.orderId, check);
      check.promise.catch(() => checks.delete(order.orderId));
    }
    await check.promise;
    if (order.status !== 'pending') checks.delete(order.orderId);
  }
  res.json(publicOrder(order));
}));

app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? 'Внутренняя ошибка' : err.message });
});

app.listen(PORT, () => console.log(`http://localhost:${PORT}`));
