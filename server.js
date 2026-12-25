const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Address, beginCell } = require('@ton/core');

const app = express();
app.use(express.json());
app.use(express.static(__dirname));

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const OWNER_WALLET = config.ownerWallet.trim();
const JETTON_MASTER = config.frsJettonMaster.trim();
const ADMIN_KEY = process.env.ADMIN_KEY || 'frs777';
const TONCENTER_KEY = process.env.TONCENTER_API_KEY || '';

const orders = new Map();
const usedTx = new Set();

const GECKO_BASE = 'https://geckoterminal.com';
  try {
    const res = await fetch(`https://geckoterminal.com{JETTON_MASTER}`);
    const data = await res.json();
    const price = Number(data?.data?.attributes?.price_usd);
    if (price > 0) {
      return Math.min(config.rateUsdLimits.max, Math.max(config.rateUsdLimits.min, price));
    }
  } catch (_) {}
  return config.rateUsdLimits.min;
}

async function getUserJettonWallet(userAddress) {
  const headers = TONCENTER_KEY ? { 'X-API-Key': TONCENTER_KEY } : {};
  const url = `https://toncenter.com{encodeURIComponent(userAddress)}&jetton_address=${encodeURIComponent(JETTON_MASTER)}`;
  const res = await fetch(url, { headers });
  const data = await res.json();
  const wallet = data?.jetton_wallets?.[0]?.address;
  if (!wallet) throw new Error('На вашем кошельке не найден счёт токена FRS.');
  return Address.parse(wallet).toString({ bounceable: true });
const TON_WALLETS_BASE = 'https://toncenter.com';

app.get('/api/plans', async (req, res) => {
  const rate = await getFrsPriceUsd();
  const plans = config.plans.map(p => ({
    id: p.id.trim(),
    title: p.name.trim(),
    priceUsd: p.usd,
    priceFrs: Math.ceil(p.usd / rate)
  }));
  res.json({ plans });
});

app.post('/api/admin', (req, res) => {
  if (req.body?.key && req.body.key === ADMIN_KEY) {
    return res.json({ ok: true });
  }
  res.status(401).json({ error: 'Неверный ключ автора.' });
});

app.post('/api/order', async (req, res) => {
  try {
    const { wallet, planId } = req.body || {};
    const plan = config.plans.find(p => p.id.trim() === String(planId).trim());
    if (!wallet || !plan) return res.status(400).json({ error: 'Неверные данные заказа.' });

    const rate = await getFrsPriceUsd();
    const priceFrs = Math.ceil(plan.usd / rate);
    const amountNano = BigInt(priceFrs) * 1000000000n;

    const userJettonWallet = await getUserJettonWallet(wallet);
    const orderId = crypto.randomBytes(8).toString('hex');
    const secret = crypto.randomBytes(16).toString('hex');

    const forwardPayload = beginCell().storeUint(0, 32).storeStringTail(`viralai:${orderId}`).endCell();
    const payload = beginCell()
      .storeUint(0x0f8a7ea5, 32)
      .storeUint(0, 64)
      .storeCoins(amountNano)
      .storeAddress(Address.parse(OWNER_WALLET))
      .storeAddress(Address.parse(wallet))
      .storeBit(0)
      .storeCoins(1n)
      .storeBit(1)
      .storeRef(forwardPayload)
      .endCell()
      .toBoc()
      .toString('base64');

    const transaction = {
      validUntil: Math.floor(Date.now() / 1000) + 600,
      messages: [
        {
          address: userJettonWallet,
          amount: '50000000',
          payload
        }
      ]
    };

    orders.set(orderId, {
      orderId,
      secret,
      wallet: Address.parse(wallet).toRawString(),
      amountNano,
      paid: false,
      expiresAt: 0
    });

    res.json({ orderId, secret, price: priceFrs, transaction });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Ошибка создания заказа.' });
  }
});

app.get('/api/order/:orderId', async (req, res) => {
  const order = orders.get(req.params.orderId);
  const auth = req.headers.authorization || '';
  if (!order || auth !== `Bearer ${order.secret}`) {
    return res.status(404).json({ error: 'Заказ не найден.' });
  }
  if (order.paid) {
    return res.json({ paid: true, active: true, expiresAt: order.expiresAt });
  }

  try {
    const headers = TONCENTER_KEY ? { 'X-API-Key': TONCENTER_KEY } : {};
    const url = `https://toncenter.com/api/v3/jetton/transfers?owner_address=${encodeURIComponent(OWNER_WALLET)}&jetton_address=${encodeURIComponent(JETTON_MASTER)}&limit=30&sort=desc`;
    const r = await fetch(url, { headers });
    const data = await r.json();

    for (const t of (data.jetton_transfers || [])) {
      if (usedTx.has(t.transaction_hash)) continue;
      const fromRaw = t.source ? Address.parse(t.source).toRawString() : '';
      if (fromRaw === order.wallet && BigInt(t.amount || 0) >= order.amountNano) {
        usedTx.add(t.transaction_hash);
        order.paid = true;
        order.expiresAt = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
        return res.json({ paid: true, active: true, expiresAt: order.expiresAt });
      }
    }
  } catch (_) {}

  res.json({ paid: false, active: false, expiresAt: 0 });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`ViralAI server running on port ${PORT}`));
