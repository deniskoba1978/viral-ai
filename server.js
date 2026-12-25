const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Address } = require('@ton/core');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const ALLOWED_ORIGIN = (process.env.ALLOWED_ORIGIN || 'https://deniskoba1978.github.io').replace(/\/$/, '');
const FRS_DECIMALS = Number(process.env.FRS_DECIMALS || 9);

const configPath = path.join(__dirname, 'config.json');
let config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

const orders = new Map();
const usedTxHashes = new Set();

function sendJson(res, statusCode, data, origin) {
  const allowOrigin = origin && origin.startsWith(ALLOWED_ORIGIN) ? origin : ALLOWED_ORIGIN;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-admin-key'
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
      if (body.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function getFrsRateUsd() {
  try {
    const res = await fetch(`https://ston.fi{config.frsJettonMaster}`);
    if (!res.ok) throw new Error('STON.fi API error');
    const data = await res.json();
    const price = Number(data?.asset?.dex_usd_price || data?.asset?.third_party_usd_price || 0);
    return price;
  } catch (e) {
    return 0;
  }
}

async function getOwnerJettonWallet() {
  const res = await fetch(
    `https://tonapi.io{encodeURIComponent(config.ownerWallet)}/jettons/${encodeURIComponent(config.frsJettonMaster)}`
  );
  if (!res.ok) throw new Error('Failed to fetch owner jetton wallet');
  const data = await res.json();
  return data?.wallet_address?.address || '';
}

async function verifyFrsPayment(order) {
  const res = await fetch(
    `https://tonapi.io{encodeURIComponent(config.ownerWallet)}/events?limit=20`
  );
  if (!res.ok) return false;
  const data = await res.json();
  const events = data.events || [];

  const expectedRawAmount = BigInt(Math.round(order.frsAmount * Math.pow(10, FRS_DECIMALS)));
  const minAccepted = (expectedRawAmount * 98n) / 100n;
  const targetMaster = Address.parse(config.frsJettonMaster).toRawString();

  for (const ev of events) {
    if (ev.in_progress) continue;
    if (usedTxHashes.has(ev.event_id)) continue;
    if ((ev.timestamp * 1000) < (order.createdAt - 120000)) continue;

    for (const action of (ev.actions || [])) {
      if (action.type !== 'JettonTransfer' || action.status !== 'ok') continue;
      const jt = action.JettonTransfer;
      if (!jt || !jt.jetton) continue;

      const jettonAddr = Address.parse(jt.jetton.address).toRawString();
      if (jettonAddr !== targetMaster) continue;

      const recipientAddr = Address.parse(jt.recipient.address).toRawString();
      const ownerAddr = Address.parse(config.ownerWallet).toRawString();
      if (recipientAddr !== ownerAddr) continue;

      const comment = (jt.comment || '').trim();
      const amount = BigInt(jt.amount || '0');

      if (comment === order.memo && amount >= minAccepted) {
        usedTxHashes.add(ev.event_id);
        return true;
      }
    }
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  if (req.method === 'OPTIONS') {
    return sendJson(res, 200, { ok: true }, origin);
  }

  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, status: 'live' }, origin);
    }

    if (req.method === 'GET' && url.pathname === '/config') {
      const rateUsd = await getFrsRateUsd();
      const inLimits = rateUsd >= config.rateUsdLimits.min && rateUsd <= config.rateUsdLimits.max;
      return sendJson(res, 200, {
        ok: true,
        ownerWallet: config.ownerWallet,
        frsJettonMaster: config.frsJettonMaster,
        rateUsd,
        paymentEnabled: inLimits,
        plans: config.plans
      }, origin);
    }

    if (req.method === 'POST' && url.pathname === '/admin/login') {
      const body = await readBody(req);
      const key = body.key || req.headers['x-admin-key'] || '';
      if (!ADMIN_KEY || key !== ADMIN_KEY) {
        return sendJson(res, 401, { ok: false, error: 'Неверный ключ автора' }, origin);
      }
      return sendJson(res, 200, { ok: true, credits: 999999, isAdmin: true }, origin);
    }

    if (req.method === 'POST' && url.pathname === '/order/create') {
      const body = await readBody(req);
      const plan = config.plans.find(p => p.id === body.planId);
      if (!plan) {
        return sendJson(res, 400, { ok: false, error: 'Тариф не найден' }, origin);
      }

      const rateUsd = await getFrsRateUsd();
      if (rateUsd < config.rateUsdLimits.min || rateUsd > config.rateUsdLimits.max) {
        return sendJson(res, 400, {
          ok: false,
          error: `Оплата приостановлена: курс FRS ($${rateUsd.toFixed(6)}) вышел за пределы лимита`
        }, origin);
      }

      const ownerJettonWallet = await getOwnerJettonWallet();
      if (!ownerJettonWallet) {
        return sendJson(res, 500, { ok: false, error: 'Не найден FRS кошелёк получателя' }, origin);
      }

      const frsAmount = Math.ceil(plan.usd / rateUsd);
      const orderId = crypto.randomBytes(8).toString('hex');
      const memo = `viral_${orderId}`;

      const order = {
        id: orderId,
        planId: plan.id,
        credits: plan.credits,
        usd: plan.usd,
        frsAmount,
        memo,
        ownerWallet: config.ownerWallet,
        ownerJettonWallet,
        paid: false,
        createdAt: Date.now()
      };

      orders.set(orderId, order);
      return sendJson(res, 200, { ok: true, order }, origin);
    }

    if (req.method === 'POST' && url.pathname === '/order/check') {
      const body = await readBody(req);
      const order = orders.get(body.orderId);
      if (!order) {
        return sendJson(res, 404, { ok: false, error: 'Заказ не найден' }, origin);
      }

      if (!order.paid) {
        order.paid = await verifyFrsPayment(order);
      }

      return sendJson(res, 200, {
        ok: true,
        paid: order.paid,
        credits: order.paid ? order.credits : 0
      }, origin);
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' }, origin);
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message || 'Server error' }, origin);
  }
});

server.listen(PORT, () => {
  console.log(`ViralAI payment server running on port ${PORT}`);
});
