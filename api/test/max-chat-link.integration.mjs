// Изолированная база: привязка MAX переживает выход с сайта и сбрасывается только сменой пароля.
// Настоящие маршруты входа и настоящая привязка; всё идёт в одной транзакции и откатывается.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { pool } from '../src/db.js';
import { recoveryCodeForToken } from '../src/security/password.js';
import { linkedMaxAccount, maxAccount, selectMaxMode } from '../src/services/max-chat-profiles.js';
import { verifyMaxAuth } from '../src/services/max-chat-registration.js';
import { registerToken } from '../src/routes/auth-token.js';
import { registerPassword } from '../src/routes/auth-password.js';
import { registerAdmin } from '../src/routes/auth-admin.js';
import { registerRecovery } from '../src/routes/auth-recovery.js';

if (process.env.SECURITY_TEST_LOCAL !== 'yes') throw new Error('Local test opt-in required');
const connection = await pool.connect();
await connection.query('BEGIN');
// Один клиент на всё: вложенные BEGIN/COMMIT маршрутов не трогают общую транзакцию.
const transaction = {
  query: (sql, params) => ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)
    ? Promise.resolve({ rows: [] }) : connection.query(sql, params),
  connect: async () => transaction,
  release() {},
};
pool.query = transaction.query;
pool.connect = async () => transaction;

const routes = {};
const router = {
  post: (path, ...handlers) => { routes[`POST ${path}`] = handlers.at(-1); },
  put: (path, ...handlers) => { routes[`PUT ${path}`] = handlers.at(-1); },
  get() {},
  delete() {},
};
registerToken(router);
registerPassword(router, transaction);
registerAdmin(router);
registerRecovery(router);

const response = () => ({
  statusCode: 200, body: undefined, ended: false,
  set() { return this; },
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
  end() { this.ended = true; return this; },
});

const email = `max-link-${randomUUID()}@example.invalid`;
const maxId = `link-${randomUUID()}`;
const userId = (await pool.query(
  `INSERT INTO auth.users (email, encrypted_password, email_confirmed_at, raw_user_meta_data)
   VALUES ($1, $2, now(), '{"session_version":0}'::jsonb) RETURNING id`,
  [email, await bcrypt.hash('Initial!pass1', 12)],
)).rows[0].id;

const counters = async () => {
  const meta = (await pool.query('SELECT raw_user_meta_data FROM auth.users WHERE id=$1', [userId])).rows[0].raw_user_meta_data;
  return [meta.session_version, meta.password_version];
};
const link = async () => (await linkedMaxAccount(maxId))?.mode ?? null;
const linkAgain = async (code) => {
  await pool.query(
    `INSERT INTO public.email_verifications (email, code, verified, expires_at)
     VALUES ($1, $2, false, now() + interval '15 minutes')`, [email, code]);
  return verifyMaxAuth(maxId, { email, code });
};
let checks = 0;
try {
  assert.deepEqual(await linkAgain('AB12CD'), { ok: true, mode: 'login' }); checks++;
  assert.equal(await link(), 'site'); checks++;

  // «Выйти» по-прежнему закрывает все сессии, но привязку не сбрасывает.
  const signedOut = response();
  await routes['POST /logout']({ user: { id: userId, role: 'authenticated' } }, signedOut);
  assert.equal(signedOut.statusCode, 204); checks++;
  assert.deepEqual(await counters(), [1, undefined]); checks++;
  assert.equal(await link(), 'site'); checks++;
  assert.equal((await maxAccount(maxId)).mode, 'site'); checks++;

  // Смена пароля владельцем закрывает боту доступ к аккаунту сайта.
  const changed = response();
  await routes['POST /password'](
    { user: { id: userId, role: 'authenticated', session_origin: 'direct', session_version: 1 }, body: { password: 'Changed!pass2' } },
    changed);
  assert.equal(changed.statusCode, 200); checks++;
  assert.deepEqual(await counters(), [2, 1]); checks++;
  assert.equal(await link(), null); checks++;
  assert.equal((await maxAccount(maxId)).siteLinked, false); checks++;
  assert.equal(await selectMaxMode(maxId, 'site'), false); checks++;

  // Повторная привязка восстанавливает доступ…
  assert.equal((await linkAgain('EF34GH')).ok, true); checks++;
  assert.equal(await link(), 'site'); checks++;
  // …а сброс пароля администратором снова его закрывает.
  const reset = response();
  await routes['PUT /admin/users/:id']({ params: { id: userId }, body: { password: 'Reset!pass3' } }, reset);
  assert.equal(reset.statusCode, 200); checks++;
  assert.deepEqual(await counters(), [3, 2]); checks++;
  assert.equal(await link(), null); checks++;

  // Восстановление пароля по ссылке из письма — тоже смена пароля.
  await linkAgain('IJ56KL');
  assert.equal(await link(), 'site'); checks++;
  const token = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
  await pool.query(
    `INSERT INTO public.email_verifications (email, code, verified, expires_at)
     VALUES ($1, $2, false, now() + interval '1 hour')`, [email, recoveryCodeForToken(token)]);
  const recovered = response();
  await routes['POST /recover']({ body: { token, password: 'Recovered!pass4' } }, recovered);
  assert.equal(recovered.statusCode, 200); checks++;
  assert.deepEqual(await counters(), [4, 3]); checks++;
  assert.equal(await link(), null); checks++;

  // Правка профиля без смены пароля счётчик не двигает.
  await pool.query(`UPDATE auth.users SET raw_user_meta_data = raw_user_meta_data || '{"display_name":"Test"}'::jsonb WHERE id=$1`, [userId]);
  assert.deepEqual(await counters(), [4, 3]); checks++;
  await linkAgain('MN78OP');
  assert.equal(await link(), 'site'); checks++;
  console.log(`MAX link: ${checks} checks passed; fixtures rolled back.`);
} finally {
  await connection.query('ROLLBACK');
  connection.release();
  await pool.end();
}
