import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'max-chat-link-tests-only-secret-longer-than-32-characters';

const { pool } = await import('../src/db.js');
const { readPasswordVersion, readSessionVersion } = await import('../src/security/session-version.js');
const { linkedMaxAccount } = await import('../src/services/max-chat-profiles.js');

test('the password counter is read apart from the session counter', () => {
  assert.equal(readPasswordVersion({}), 0);
  assert.equal(readPasswordVersion({ raw_user_meta_data: null }), 0);
  // Счётчик сессий не выдаёт себя за счётчик пароля.
  assert.equal(readPasswordVersion({ raw_user_meta_data: { session_version: 7 } }), 0);
  assert.equal(readPasswordVersion({ raw_user_meta_data: { session_version: 7, password_version: 3 } }), 3);
  for (const broken of [-1, 'x', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(readPasswordVersion({ raw_user_meta_data: { password_version: broken } }), 0);
  }
  assert.equal(readSessionVersion({ session_version: 7 }), 7);
  assert.equal(readSessionVersion({ raw_user_meta_data: { password_version: 3 } }), 0);
});

test('a MAX link lives while the password counter stands still, whatever sessions do', async () => {
  const rows = [];
  pool.query = async () => ({ rows });
  const account = { id: 'user-1', email: 'artist@example.invalid', linked_version: 2, active: true };

  rows.push({ ...account, raw_user_meta_data: { session_version: 4, password_version: 2 } });
  assert.equal((await linkedMaxAccount('5'))?.mode, 'site');

  // «Выйти» закрыл сессии — привязка осталась.
  rows[0] = { ...account, raw_user_meta_data: { session_version: 9, password_version: 2 } };
  assert.equal((await linkedMaxAccount('5'))?.mode, 'site');

  // Пароль сменился — привязка сброшена.
  rows[0] = { ...account, raw_user_meta_data: { session_version: 10, password_version: 3 } };
  assert.equal(await linkedMaxAccount('5'), null);

  // Привязка, устаревшая до смены правила, остаётся устаревшей.
  rows[0] = { ...account, raw_user_meta_data: { session_version: 10 }, linked_version: -1 };
  assert.equal(await linkedMaxAccount('5'), null);

  rows.length = 0;
  assert.equal(await linkedMaxAccount('5'), null);
});
