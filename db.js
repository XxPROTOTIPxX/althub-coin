// Простая JSON-база данных без внешних зависимостей.
// Хранит всё в одном файле (config.dbFile) на диске.

const fs = require('fs');
const path = require('path');

class JsonDB {
  constructor(file) {
    this.file = path.resolve(file);
    this.data = this._empty();
    this._load();
  }

  _empty() {
    return {
      users: {},          // id -> user
      apiKeys: [],        // [{ key, owner, name, scopes, createdAt }]
      transactions: {},   // userId -> [tx]
      counters: {}        // userId -> { taps:{date:count}, ops:{minute:count} }
    };
  }

  _load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8');
        const parsed = JSON.parse(raw);
        this.data = Object.assign(this._empty(), parsed);
      }
    } catch (e) {
      // при повреждении стартуем с пустой БД
      this.data = this._empty();
    }
  }

  save() {
    const dir = path.dirname(this.file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }

  // --- пользователи ---
  getUser(id) { return this.data.users[id] || null; }
  getUserByLogin(login) {
    const l = String(login).toLowerCase();
    for (const id in this.data.users) {
      if (this.data.users[id].login.toLowerCase() === l) return this.data.users[id];
    }
    return null;
  }
  createUser(u) {
    this.data.users[u.id] = u;
    this.save();
    return u;
  }
  updateUser(id, patch) {
    const u = this.getUser(id);
    if (!u) return null;
    Object.assign(u, patch);
    this.save();
    return u;
  }

  // --- транзакции ---
  addTransaction(userId, tx) {
    if (!this.data.transactions[userId]) this.data.transactions[userId] = [];
    this.data.transactions[userId].unshift(tx);
    if (this.data.transactions[userId].length > 500) this.data.transactions[userId].length = 500;
  }
  getTransactions(userId, limit = 50) {
    const list = this.data.transactions[userId] || [];
    return list.slice(0, limit);
  }

  // --- API-ключи ---
  getApiKey(key) {
    return this.data.apiKeys.find(k => k.key === key) || null;
  }
  addApiKey(k) {
    this.data.apiKeys.push(k);
    this.save();
  }
  deleteApiKey(key) {
    this.data.apiKeys = this.data.apiKeys.filter(k => k.key !== key);
    this.save();
  }

  // --- счётчики анти-фрода ---
  bump(userId, bucket, key, by = 1) {
    if (!this.data.counters[userId]) this.data.counters[userId] = {};
    if (!this.data.counters[userId][bucket]) this.data.counters[userId][bucket] = {};
    const c = this.data.counters[userId][bucket];
    c[key] = (c[key] || 0) + by;
    return c[key];
  }
  getCounter(userId, bucket, key) {
    const c = this.data.counters[userId] && this.data.counters[userId][bucket];
    return c ? (c[key] || 0) : 0;
  }
}

module.exports = JsonDB;