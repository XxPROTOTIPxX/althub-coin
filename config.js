// Конфигурация сервера AltHub API.
// Порт и секрет читаются из переменных окружения (важно для PaaS-хостинга:
// Bot-Hosting / Railway / Render передают PORT автоматически).

const fs = require('fs');
const path = require('path');

// Секретный ключ. На хостинге задайте переменную окружения ALTHUB_SECRET.
// Если её нет — генерируем случайный при каждом старте (данные останутся,
// но токены пользователей будут невалидны после рестарта, поэтому на
// постоянном хостинге ALTHUB_SECRET надо задать один раз).
function resolveSecret() {
  if (process.env.ALTHUB_SECRET) return process.env.ALTHUB_SECRET;
  // пытаемся прочитать из локального файла (для локальной разработки)
  try {
    const f = path.join(__dirname, '.secret');
    if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  } catch (e) { /* ignore */ }
  return 'gen_' + require('crypto').randomBytes(24).toString('hex');
}

module.exports = {
  // Хост/порт. Порт берём из env (Bot-Hosting/Railway/Render дают переменную PORT).
  host: process.env.HOST || '0.0.0.0',
  port: Number(process.env.PORT) || 8080,

  // Секретный ключ для токенов и API-ключей.
  secret: resolveSecret(),

  // Хранение данных (персистентный том / локальный файл в контейнере).
  // На Bot-Hosting привязывайте постоянный том к папке ./data,
  // иначе БД переживёт только перезапуск внутри контейнера.
  dbFile: process.env.DB_FILE || './data/db.json',

  // Лимиты анти-фрода (на одно действие с одного аккаунта)
  antiFraud: {
    maxTapsPerDay: 200000,     // максимум тапов в сутки
    maxOperationsPerMinute: 60,// максимум операций (покупка/транзакция) в минуту
    minBalanceTopup: 1,        // мин. начисление
    maxBalanceTopup: 1000000   // макс. начисление за одну операцию
  },

  // Донатные пакеты (виртуальные, как в игре)
  packs: [
    { id: 'p1', coins: 5000,   usd: 1,  gold: 1 },
    { id: 'p2', coins: 12000,  usd: 3,  gold: 3 },
    { id: 'p3', coins: 30000,  usd: 7,  gold: 8 },
    { id: 'p4', coins: 80000,  usd: 15, gold: 20 },
    { id: 'p5', coins: 200000, usd: 30, gold: 40 },
    { id: 'p6', coins: 600000, usd: 75, gold: 100 }
  ]
};