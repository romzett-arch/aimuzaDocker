import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import express from 'express';

process.env.JWT_SECRET = 'admin-otp-tests-only-secret-longer-than-32-characters';
const internalSecret = 'admin-otp-tests-internal-secret-32-chars';
process.env.MAX_INTERNAL_SECRET = internalSecret;

const ADMIN = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const codeOf = (text) => /Код подтверждения AIMUZA: (\d{6})/.exec(text)[1];

// Бот-дублёр по адресу из MAX_BOT_ORIGIN: помнит доставки и отказывает, когда попросят.
const bot = { deliveries: [], status: 200 };
const botServer = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  bot.deliveries.push({ url: req.url, secret: req.headers['x-aimuza-max-secret'], body: JSON.parse(Buffer.concat(chunks)) });
  res.writeHead(bot.status, { 'Content-Type': 'application/json' }).end(bot.status === 200 ? '{"ok":true}' : '{"code":"MAX_REJECTED"}');
});
botServer.listen(0, '127.0.0.1');
await once(botServer, 'listening');
const botPort = botServer.address().port;
process.env.MAX_BOT_ORIGIN = `http://127.0.0.1:${botPort}`;

const { pool } = await import('../src/db.js');
const { issueAdminCode, OTP_RESEND_SECONDS } = await import('../src/services/admin-otp.js');
const { default: adminOtpRouter } = await import('../src/routes/admin-otp.js');

// Двойник базы: отвечает по тексту запроса и считает выпущенные коды.
function fakeDatabase({ link = { max_id: 77 }, recent = { total: 0, wait: null } } = {}) {
  return {
    queries: [],
    issued: 0,
    async query(sql, params = []) {
      this.queries.push({ sql, params });
      if (sql.includes('FROM max_chat_accounts')) return { rows: link ? [link] : [] };
      if (sql.includes('AS wait')) return { rows: [recent] };
      if (sql.includes('INSERT INTO admin_one_time_codes')) {
        this.issued += 1;
        return { rows: [{ id: `code-${this.issued}` }] };
      }
      return { rows: [] };
    },
  };
}
const insertOf = (db) => db.queries.find((query) => query.sql.includes('INSERT INTO admin_one_time_codes'));
const withdrawn = (db) => db.queries.filter((query) => query.sql.includes('WHERE id = $1')).map((query) => query.params);
const recorder = (sent) => async (maxId, text) => { sent.push({ maxId, text }); return null; };
const delivered = async () => null;

test('issues a six-digit code for a known action and keeps only its digest', async () => {
  const db = fakeDatabase();
  const sent = [];
  const [status, body] = await issueAdminCode(ADMIN, 'db-admin', '', { client: db, notify: recorder(sent) });
  assert.deepEqual([status, body], [200, { expiresIn: 300, resendAfter: OTP_RESEND_SECONDS }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].maxId, 77);
  assert.ok(sent[0].text.includes('Действие: вход в управление базой данных.'));
  assert.ok(sent[0].text.includes('никогда не спрашивают его в чате'));
  const [userId, purpose, subject, codeHash, ttl] = insertOf(db).params;
  const code = codeOf(sent[0].text);
  assert.deepEqual([userId, purpose, subject, ttl], [ADMIN, 'db-admin', '', 300000]);
  assert.equal(codeHash, sha256([ADMIN, 'db-admin', '', code].join(':')));
  assert.ok(!db.queries.some((query) => query.params.includes(code)), 'the code itself is never stored');
});

test('ties the code to the subject of the action', async () => {
  const db = fakeDatabase();
  const sent = [];
  await issueAdminCode(ADMIN, 'admin-impersonate', TARGET, { client: db, notify: recorder(sent) });
  assert.ok(sent[0].text.includes('Действие: вход от имени пользователя.'));
  const [, purpose, subject, codeHash] = insertOf(db).params;
  assert.deepEqual([purpose, subject], ['admin-impersonate', TARGET]);
  assert.equal(codeHash, sha256([ADMIN, 'admin-impersonate', TARGET, codeOf(sent[0].text)].join(':')));
  // Тот же код для другого предмета действия не сверится.
  assert.notEqual(codeHash, sha256([ADMIN, 'admin-impersonate', '', codeOf(sent[0].text)].join(':')));
});

test('refuses unknown actions and oversized subjects before touching the database', async () => {
  const db = fakeDatabase();
  const sent = [];
  const refused = [400, { code: 'BAD_INPUT' }];
  for (const purpose of ['login', 'DB-ADMIN', '__proto__', 'constructor', undefined, null]) {
    assert.deepEqual(await issueAdminCode(ADMIN, purpose, '', { client: db, notify: recorder(sent) }), refused);
  }
  for (const subject of ['x'.repeat(129), 5, null, {}]) {
    assert.deepEqual(await issueAdminCode(ADMIN, 'db-admin', subject, { client: db, notify: recorder(sent) }), refused);
  }
  assert.deepEqual(db.queries, []);
  assert.deepEqual(sent, []);
});

test('tells an administrator without a linked MAX instead of issuing a code', async () => {
  const db = fakeDatabase({ link: null });
  assert.deepEqual(await issueAdminCode(ADMIN, 'db-admin', '', { client: db, notify: delivered }), [409, { code: 'NO_MAX_LINK' }]);
  assert.equal(db.queries.length, 1);
  assert.equal(db.issued, 0);
});

test('spaces out repeated codes and caps them per administrator, action and subject', async () => {
  const waiting = fakeDatabase({ recent: { total: 0, wait: 12 } });
  assert.deepEqual(await issueAdminCode(ADMIN, 'db-admin', '', { client: waiting, notify: delivered }),
    [429, { code: 'OTP_RATE_LIMIT', retryAfterSeconds: 12 }]);
  const capped = fakeDatabase({ recent: { total: 5, wait: null } });
  assert.deepEqual(await issueAdminCode(ADMIN, 'admin-impersonate', TARGET, { client: capped, notify: delivered }),
    [429, { code: 'OTP_RATE_LIMIT', retryAfterSeconds: 900 }]);
  assert.deepEqual(capped.queries.find((query) => query.sql.includes('AS wait')).params, [ADMIN, 'admin-impersonate', 30_000, TARGET, 900_000]);
  assert.equal(capped.issued, 0);
});

test('a new code cancels the previous code of the same action', async () => {
  const db = fakeDatabase();
  await issueAdminCode(ADMIN, 'db-admin', '', { client: db, notify: delivered });
  assert.match(insertOf(db).sql, /WITH expired AS \(\s*UPDATE admin_one_time_codes SET expires_at = now\(\)\s*WHERE user_id = \$1 AND purpose = \$2 AND subject = \$3 AND consumed_at IS NULL AND expires_at > now\(\)/);
});

test('an undelivered code never becomes valid', async () => {
  const db = fakeDatabase();
  assert.deepEqual(await issueAdminCode(ADMIN, 'export-database', '', { client: db, notify: async () => 'MAX_DELIVERY_FAILED' }),
    [502, { code: 'MAX_DELIVERY_FAILED' }]);
  assert.deepEqual(await issueAdminCode(ADMIN, 'export-database', '', { client: db, notify: async () => 'MAX_BOT_UNAVAILABLE' }),
    [503, { code: 'MAX_BOT_UNAVAILABLE' }]);
  assert.deepEqual(withdrawn(db), [['code-1'], ['code-2']]);
});

// Маршрут — настоящий HTTP-запрос через роутер; проверку входа заменяет сессия.
const superAdmin = { id: ADMIN, role: 'authenticated', is_super_admin: true };
let session = superAdmin;
const app = express();
app.use(express.json());
app.use((req, _res, next) => { if (session) req.user = session; next(); });
app.use('/functions/v1', adminOtpRouter);
const api = app.listen(0, '127.0.0.1');
await once(api, 'listening');
after(() => new Promise((resolve) => botServer.close(() => api.close(resolve))));

const request = async (body) => {
  const response = await fetch(`http://127.0.0.1:${api.address().port}/functions/v1/admin-otp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return {
    status: response.status,
    headers: response.headers,
    body: response.headers.get('content-type')?.includes('json') ? await response.json() : await response.text(),
  };
};
const serve = (options) => {
  const db = fakeDatabase(options);
  pool.query = db.query.bind(db);
  return db;
};

test('only a super administrator can ask for a code, and the answer is kept out of caches', async () => {
  const db = serve();
  bot.deliveries.length = 0;
  const ok = await request({ purpose: 'db-admin', subject: '' });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual(ok.body, { expiresIn: 300, resendAfter: 30 });
  assert.equal(db.issued, 1);
  const [delivery] = bot.deliveries.splice(0);
  assert.equal(delivery.url, '/internal/admin/notify');
  assert.equal(delivery.secret, internalSecret);
  assert.equal(delivery.body.userId, 77);
  assert.match(delivery.body.text, /^Код подтверждения AIMUZA: \d{6}\nДействие: вход в управление базой данных\./);

  const outsiders = [{ id: ADMIN, role: 'authenticated', is_super_admin: false }, { id: 'service-role', role: 'service_role' }, null];
  for (const visitor of outsiders) {
    session = visitor;
    assert.equal((await request({ purpose: 'db-admin' })).status, visitor ? 403 : 401);
  }
  session = superAdmin;
  assert.equal(db.issued, 1, 'refusals issue nothing');
  assert.deepEqual(bot.deliveries, []);
});

test('the route passes refusals through and asks to wait when codes come too fast', async () => {
  const unlinked = serve({ link: null });
  const missing = await request({ purpose: 'db-admin' });
  assert.equal(missing.status, 409);
  assert.deepEqual(missing.body, { code: 'NO_MAX_LINK' });
  assert.deepEqual(unlinked.queries[0].params, [ADMIN]);

  const rushing = serve({ recent: { total: 0, wait: 12 } });
  const limited = await request({ purpose: 'admin-impersonate', subject: TARGET });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '12');
  assert.deepEqual(limited.body, { code: 'OTP_RATE_LIMIT', retryAfterSeconds: 12 });
  assert.equal(rushing.issued, 0);

  const unknown = await request({ purpose: 'login', subject: '' });
  assert.equal(unknown.status, 400);
  assert.deepEqual(unknown.body, { code: 'BAD_INPUT' });
});

test('a code MAX did not accept is withdrawn', async () => {
  const db = serve();
  bot.status = 422;
  try {
    const answer = await request({ purpose: 'export-database' });
    assert.equal(answer.status, 502);
    assert.deepEqual(answer.body, { code: 'MAX_DELIVERY_FAILED' });
  } finally {
    bot.status = 200;
  }
  assert.deepEqual(withdrawn(db), [['code-1']]);
});

test('a bot of the previous version is reported as not released yet', async () => {
  const db = serve();
  bot.status = 404;
  try {
    const answer = await request({ purpose: 'export-database' });
    assert.equal(answer.status, 503);
    assert.deepEqual(answer.body, { code: 'MAX_BOT_UNAVAILABLE' });
  } finally {
    bot.status = 200;
  }
  assert.deepEqual(withdrawn(db), [['code-1']]);
});

test('the bot being unreachable is reported and the code is withdrawn', async () => {
  const db = serve();
  await new Promise((resolve) => botServer.close(resolve));
  try {
    const answer = await request({ purpose: 'export-database' });
    assert.equal(answer.status, 503);
    assert.deepEqual(answer.body, { code: 'MAX_BOT_UNAVAILABLE' });
  } finally {
    botServer.listen(botPort, '127.0.0.1');
    await once(botServer, 'listening');
  }
  assert.deepEqual(withdrawn(db), [['code-1']]);
});

test('nothing reaches the bot without a strong shared secret', async () => {
  const db = serve();
  const secret = process.env.MAX_INTERNAL_SECRET;
  bot.deliveries.length = 0;
  try {
    for (const weak of [undefined, 'short']) {
      if (weak === undefined) delete process.env.MAX_INTERNAL_SECRET;
      else process.env.MAX_INTERNAL_SECRET = weak;
      assert.equal((await request({ purpose: 'db-admin' })).status, 503);
    }
  } finally {
    process.env.MAX_INTERNAL_SECRET = secret;
  }
  assert.deepEqual(bot.deliveries, []);
  assert.deepEqual(withdrawn(db), [['code-1'], ['code-2']]);
});
