// AltHub Coin — публичный API сервер (самодостаточная версия).
// Node.js БЕЗ внешних зависимостей — только встроенные http, crypto, fs.
// Всё в одном файле: конфиг + JSON-база + роуты + сервер.
//
// Запуск:  node server.js
// Переменные окружения:
//   PORT           — порт (хостинг задаёт автоматически)
//   ALTHUB_SECRET  — постоянный секрет для токенов (задайте один раз!)
//   DB_FILE        — путь к файлу БД (по умолчанию ./data/db.json)

'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ===================== КОНФИГ =====================
function resolveSecret() {
  if (process.env.ALTHUB_SECRET) return process.env.ALTHUB_SECRET;
  try {
    const f = path.join(__dirname, '.secret');
    if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  } catch (e) {}
  return 'gen_' + crypto.randomBytes(24).toString('hex');
}
const CFG = {
  host: process.env.HOST || '0.0.0.0',
  port: Number(process.env.SERVER_PORT) || Number(process.env.PORT) || 8080,
  secret: resolveSecret(),
  dbFile: process.env.DB_FILE || './data/db.json',
  antiFraud: {
    maxTapsPerDay: 200000,
    maxOperationsPerMinute: 60,
    minBalanceTopup: 1,
    maxBalanceTopup: 1000000
  },
  packs: [
    { id: 'p1', coins: 5000,   usd: 1,  gold: 1 },
    { id: 'p2', coins: 12000,  usd: 3,  gold: 3 },
    { id: 'p3', coins: 30000,  usd: 7,  gold: 8 },
    { id: 'p4', coins: 80000,  usd: 15, gold: 20 },
    { id: 'p5', coins: 200000, usd: 30, gold: 40 },
    { id: 'p6', coins: 600000, usd: 75, gold: 100 }
  ]
};
const SECRET = CFG.secret;

// ===================== JSON-БАЗА =====================
class JsonDB {
  constructor(file) {
    this.file = path.resolve(file);
    this.data = this._empty();
    this._load();
  }
  _empty() {
    return { users: {}, apiKeys: [], transactions: {}, counters: {} };
  }
  _load() {
    try {
      if (fs.existsSync(this.file)) {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        this.data = Object.assign(this._empty(), parsed);
      }
    } catch (e) {
      this.data = this._empty();
    }
  }
  save() {
    const dir = path.dirname(this.file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }
  getUser(id) { return this.data.users[id] || null; }
  getUserByLogin(login) {
    const l = String(login).toLowerCase();
    for (const id in this.data.users) {
      if (this.data.users[id].login.toLowerCase() === l) return this.data.users[id];
    }
    return null;
  }
  createUser(u) { this.data.users[u.id] = u; this.save(); return u; }
  updateUser(id, patch) {
    const u = this.getUser(id);
    if (!u) return null;
    Object.assign(u, patch);
    this.save();
    return u;
  }
  addTransaction(userId, tx) {
    if (!this.data.transactions[userId]) this.data.transactions[userId] = [];
    this.data.transactions[userId].unshift(tx);
    if (this.data.transactions[userId].length > 500) this.data.transactions[userId].length = 500;
  }
  getTransactions(userId, limit) {
    return (this.data.transactions[userId] || []).slice(0, limit);
  }
  getApiKey(key) { return this.data.apiKeys.find(k => k.key === key) || null; }
  addApiKey(k) { this.data.apiKeys.push(k); this.save(); }
  deleteApiKey(key) {
    this.data.apiKeys = this.data.apiKeys.filter(k => k.key !== key);
    this.save();
  }
  bump(userId, bucket, key, by) {
    if (!this.data.counters[userId]) this.data.counters[userId] = {};
    if (!this.data.counters[userId][bucket]) this.data.counters[userId][bucket] = {};
    const c = this.data.counters[userId][bucket];
    c[key] = (c[key] || 0) + (by || 1);
    return c[key];
  }
  getCounter(userId, bucket, key) {
    const c = this.data.counters[userId] && this.data.counters[userId][bucket];
    return c ? (c[key] || 0) : 0;
  }
}
const db = new JsonDB(CFG.dbFile);
let nextUserId = 0;
for (const id in db.data.users) {
  const n = parseInt(String(id).replace('u', ''), 10);
  if (!isNaN(n) && n > nextUserId) nextUserId = n;
}

// ===================== ВСПОМОГАТЕЛЬНЫЕ =====================
function randomId(prefix) { return prefix + '_' + crypto.randomBytes(6).toString('hex'); }
function hmacSign(str) { return crypto.createHmac('sha256', SECRET).update(str).digest('hex'); }
function makeApiKey() { return 'ahk_' + crypto.randomBytes(16).toString('hex'); }
function todayKey() { return new Date().toISOString().slice(0, 10); }
function minuteKey() { return Math.floor(Date.now() / 60000); }
function nowISO() { return new Date().toISOString(); }

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}
function parseBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { resolve({}); }
    });
  });
}

// Глобальный rate-limit на IP
const ipCounters = {};
setInterval(() => { for (const k in ipCounters) delete ipCounters[k]; }, 60000);
function ipAllowed(ip) {
  ipCounters[ip] = (ipCounters[ip] || 0) + 1;
  return ipCounters[ip] <= 300;
}

// Анти-фрод перед операцией with балансом
function antiFraudCheck(user, now) {
  now = now || Date.now();
  if (db.getCounter(user.id, 'taps', todayKey()) > CFG.antiFraud.maxTapsPerDay) {
    return { ok: false, msg: 'Лимит тапов за сутки исчерпан' };
  }
  if (db.bump(user.id, 'ops', String(minuteKey())) > CFG.antiFraud.maxOperationsPerMinute) {
    return { ok: false, msg: 'Слишком много операций в минуту' };
  }
  return { ok: true };
}

function publicUser(u) {
  return {
    id: u.id,
    login: u.login,
    nick: u.nick,
    coins: u.coins,
    gold: u.gold,
    energy: u.energy,
    maxEnergy: u.maxEnergy,
    level: u.level,
    vip: u.vip,
    inventory: u.inventory || [],
    state: u.state || {},
    createdAt: u.createdAt
  };
}

function cors(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

// ===================== РОУТЫ =====================
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathName = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;
  const authHeader = req.headers['authorization'] || '';
  const ip = req.socket.remoteAddress || '';

  if (!ipAllowed(ip)) return send(res, 429, { error: 'Слишком много запросов' });
  cors(res, req.headers.origin || '*');
  if (method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  // Здоровье
  if (method === 'GET' && pathName === '/') {
    return send(res, 200, { ok: true, service: 'althub-api', version: '1.0.0' });
  }

  // АККАУНТЫ
  if (method === 'POST' && pathName === '/auth/register') {
    const body = await parseBody(req);
    const login = String(body.login || '').trim();
    if (!login || login.length < 3) return send(res, 400, { error: 'login обязателен (минимум 3 символа)' });
    if (db.getUserByLogin(login)) return send(res, 409, { error: 'Логин занят' });
    const id = 'u' + (++nextUserId);
    const user = {
      id, login,
      nick: String(body.nick || login),
      coins: body.startCoins || 0,
      gold: 0,
      energy: 1000,
      maxEnergy: 1000,
      level: 1,
      vip: true,
      inventory: [],
      state: body.state || {},
      createdAt: nowISO()
    };
    db.createUser(user);
    const token = hmacSign(user.id + SECRET);
    db.addTransaction(user.id, { id: randomId('tx'), type: 'create', amount: user.coins, desc: 'Создание аккаунта', ts: nowISO() });
    return send(res, 201, { ok: true, user: publicUser(user), token });
  }

  if (method === 'POST' && pathName === '/auth/login') {
    const body = await parseBody(req);
    const login = String(body.login || '').trim();
    const user = db.getUserByLogin(login);
    if (!user) return send(res, 404, { error: 'Пользователь не найден' });
    const token = hmacSign(user.id + SECRET);
    return send(res, 200, { ok: true, user: publicUser(user), token });
  }

  const userMatch = pathName.match(/^\/user\/([^/]+)$/);
  if (method === 'GET' && userMatch) {
    const u = db.getUser(userMatch[1]);
    if (!u) return send(res, 404, { error: 'Не найден' });
    return send(res, 200, { ok: true, user: publicUser(u) });
  }

  function userByToken() {
    const t = authHeader.replace('Bearer ', '');
    if (!t) return null;
    for (const id in db.data.users) {
      if (hmacSign(id + SECRET) === t) return db.getUser(id);
    }
    return null;
  }

  if (method === 'GET' && pathName === '/me') {
    const u = userByToken();
    if (!u) return send(res, 401, { error: 'Не авторизован' });
    return send(res, 200, { ok: true, user: publicUser(u) });
  }

  // СОСТОЯНИЕ ИГРЫ
  if (method === 'GET' && pathName === '/me/state') {
    const u = userByToken();
    if (!u) return send(res, 401, { error: 'Не авторизован' });
    return send(res, 200, { ok: true, state: u.state || {} });
  }
  if (method === 'POST' && pathName === '/me/state') {
    const u = userByToken();
    if (!u) return send(res, 401, { error: 'Не авторизован' });
    const body = await parseBody(req);
    if (body && typeof body.state === 'object' && body.state !== null) {
      u.state = body.state;
      db.save();
      return send(res, 200, { ok: true, saved: true });
    }
    return send(res, 400, { error: 'Ожидается объект state' });
  }

  // ОПЕРАЦИИ
  if (method === 'POST' && pathName === '/me/tap') {
    const u = userByToken();
    if (!u) return send(res, 401, { error: 'Не авторизован' });
    const f = antiFraudCheck(u);
    if (!f.ok) return send(res, 429, { error: f.msg });
    if (u.energy <= 0) return send(res, 400, { error: 'Нет энергии' });
    const body = await parseBody(req);
    const amount = Number(body.amount) || 1;
    if (amount > 1) return send(res, 400, { error: 'amount за тап не должен превышать 1' });
    u.energy -= 1;
    u.coins += amount;
    db.bump(u.id, 'taps', todayKey());
    db.addTransaction(u.id, { id: randomId('tx'), type: 'tap', amount, desc: 'Тап', ts: nowISO() });
    db.save();
    return send(res, 200, { ok: true, balance: u.coins, energy: u.energy });
  }

  if (method === 'POST' && pathName === '/me/credit') {
    const u = userByToken();
    if (!u) return send(res, 401, { error: 'Не авторизован' });
    const f = antiFraudCheck(u);
    if (!f.ok) return send(res, 429, { error: f.msg });
    const body = await parseBody(req);
    const amount = Math.floor(Number(body.amount) || 0);
    if (amount <= 0 || amount > CFG.antiFraud.maxBalanceTopup) return send(res, 400, { error: 'Некорректная сумма' });
    u.coins += amount;
    u.gold += Number(body.gold) || 0;
    db.addTransaction(u.id, { id: randomId('tx'), type: 'credit', amount, desc: body.desc || 'Начисление', ts: nowISO() });
    db.save();
    return send(res, 200, { ok: true, coins: u.coins, gold: u.gold });
  }

  if (method === 'POST' && pathName === '/me/debit') {
    const u = userByToken();
    if (!u) return send(res, 401, { error: 'Не авторизован' });
    const f = antiFraudCheck(u);
    if (!f.ok) return send(res, 429, { error: f.msg });
    const body = await parseBody(req);
    const amount = Math.floor(Number(body.amount) || 0);
    if (amount <= 0) return send(res, 400, { error: 'Некорректная сумма' });
    if (u.coins < amount) return send(res, 400, { error: 'Недостаточно монет' });
    u.coins -= amount;
    db.addTransaction(u.id, { id: randomId('tx'), type: 'debit', amount: -amount, desc: body.desc || 'Списание', ts: nowISO() });
    db.save();
    return send(res, 200, { ok: true, coins: u.coins });
  }

  if (method === 'GET' && pathName === '/me/history') {
    const u = userByToken();
    if (!u) return send(res, 401, { error: 'Не авторизован' });
    const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 500);
    return send(res, 200, { ok: true, history: db.getTransactions(u.id, limit) });
  }

  // МАГАЗИН
  if (method === 'GET' && pathName === '/shop/packs') {
    return send(res, 200, { ok: true, packs: CFG.packs });
  }
  if (method === 'POST' && pathName === '/shop/buy') {
    const u = userByToken();
    if (!u) return send(res, 401, { error: 'Не авторизован' });
    const f = antiFraudCheck(u);
    if (!f.ok) return send(res, 429, { error: f.msg });
    const body = await parseBody(req);
    const pack = CFG.packs.find(p => p.id === body.packId);
    if (!pack) return send(res, 404, { error: 'Пакет не найден' });
    u.coins += pack.coins;
    u.gold += pack.gold;
    db.addTransaction(u.id, { id: randomId('tx'), type: 'buy', amount: pack.coins, desc: 'Пакет ' + pack.id + ' (' + pack.usd + '$)', ts: nowISO() });
    db.save();
    return send(res, 200, { ok: true, coins: u.coins, gold: u.gold, pack });
  }

  // API-КЛЮЧИ
  const serviceKey = url.searchParams.get('key');
  if (serviceKey === hmacSign('admin' + SECRET)) {
    if (method === 'POST' && pathName === '/keys') {
      const body = await parseBody(req);
      const k = {
        key: makeApiKey(),
        owner: String(body.owner || 'owner'),
        name: String(body.name || 'default'),
        scopes: Array.isArray(body.scopes) ? body.scopes : ['read', 'credit'],
        createdAt: nowISO()
      };
      db.addApiKey(k);
      return send(res, 201, { ok: true, apiKey: k.key, name: k.name });
    }
    if (method === 'GET' && pathName === '/keys') {
      return send(res, 200, { ok: true, keys: db.data.apiKeys.map(k => ({ key: k.key, owner: k.owner, name: k.name })) });
    }
  }

  if (method === 'POST' && pathName === '/api/credit') {
    const key = authHeader.replace('Bearer ', '');
    const apiKey = db.getApiKey(key);
    if (!apiKey) return send(res, 401, { error: 'Неверный API-ключ' });
    const body = await parseBody(req);
    const user = db.getUserByLogin(String(body.login || ''));
    if (!user) return send(res, 404, { error: 'Пользователь не найден' });
    const amount = Math.floor(Number(body.amount) || 0);
    if (amount <= 0 || amount > CFG.antiFraud.maxBalanceTopup) return send(res, 400, { error: 'Некорректная сумма' });
    user.coins += amount;
    user.gold += Number(body.gold) || 0;
    db.addTransaction(user.id, { id: randomId('tx'), type: 'credit', amount, desc: '[API:' + apiKey.name + '] ' + (body.desc || ''), ts: nowISO() });
    db.save();
    return send(res, 200, { ok: true, user: publicUser(user) });
  }

  if (method === 'GET' && pathName === '/stats') {
    let totalCoins = 0;
    for (const id in db.data.users) totalCoins += db.data.users[id].coins;
    return send(res, 200, { ok: true, totalAccounts: Object.keys(db.data.users).length, totalCoins });
  }

  return send(res, 404, { error: 'Не найдено: ' + method + ' ' + pathName });
}

// ===================== СЕРВЕР =====================
const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    send(res, 500, { error: 'Внутренняя ошибка', detail: e.message });
  });
});

server.listen(CFG.port, CFG.host, () => {
  console.log('AltHub API запущен: http://' + CFG.host + ':' + CFG.port);
  console.log('Admin service key (сгенерируйте): ' + hmacSign('admin' + SECRET));
});