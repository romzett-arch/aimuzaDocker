import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import express from 'express';
import { pool } from '../src/db.js';
import { gatewayPool } from '../src/gateway-db.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { registerToken } from '../src/routes/auth-token.js';
import rest from '../src/routes/rest.js';

const isolated = process.env.SECURITY_TEST_LOCAL === 'yes' && process.env.DB_NAME === 'aimuza_api_test';

test('ordinary forum reader receives the public identity fields of a post author', { skip: !isolated }, async () => {
  const app = express();
  app.use(express.json());
  app.use(authMiddleware);
  registerToken(app);
  app.use('/rest/v1', rest);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  const authorId = randomUUID();
  const readerId = randomUUID();
  const email = `${readerId}@fixture.invalid`;
  const password = randomUUID();
  const username = `author-${authorId.slice(0, 8)}`;
  const avatar = '/storage/v1/object/public/avatars/forum-author.png';
  try {
    await pool.query(`
      INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at)
      VALUES ($1, $2, $3, now()), ($4, $5, NULL, now())
    `, [readerId, email, await bcrypt.hash(password, 4), authorId, `${authorId}@fixture.invalid`]);
    await pool.query('UPDATE public.profiles SET username = $2, avatar_url = $3 WHERE user_id = $1', [authorId, username, avatar]);
    const { rows: [category] } = await pool.query(
      'INSERT INTO public.forum_categories (name, slug) VALUES ($1,$2) RETURNING id',
      ['Fixture public category', `category-${authorId}`],
    );
    const { rows: [topic] } = await pool.query(
      'INSERT INTO public.forum_topics (category_id, user_id, title, slug) VALUES ($1, $2, $3, $4) RETURNING id',
      [category.id, authorId, 'Fixture forum topic', `topic-${authorId}`],
    );
    await pool.query('INSERT INTO public.forum_posts (topic_id, user_id, content) VALUES ($1,$2,$3)', [topic.id, authorId, 'Fixture post']);

    const login = await fetch(`${base}/token?grant_type=password`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
    });
    assert.equal(login.status, 200);
    const session = await login.json();
    assert.equal(session.user.id, readerId);
    assert.equal(session.user.app_metadata.role, 'user');
    assert.equal(session.user.is_super_admin, false);

    const headers = { Authorization: `Bearer ${session.access_token}` };
    const read = (path, init = {}) => fetch(`${base}/rest/v1/${path}`, { ...init, headers: { ...headers, ...init.headers } });
    const posts = await read(`forum_posts?select=user_id&topic_id=eq.${topic.id}`);
    assert.equal(posts.status, 200);
    assert.deepEqual(await posts.json(), [{ user_id: authorId }]);

    const view = 'forum_author_profiles';
    const authors = `user_id=in.(${authorId},${readerId})`;
    const expected = [{ user_id: authorId, username, avatar_url: avatar }];
    for (const columns of ['user_id,username,avatar_url', '*']) {
      const response = await read(`${view}?select=${columns}&${authors}`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), expected);
    }
    const guest = await fetch(`${base}/rest/v1/${view}?select=username&${authors}`);
    assert.equal(guest.status, 200);
    assert.deepEqual(await guest.json(), [{ username }]);

    for (const column of ['email', 'balance']) {
      assert.equal((await read(`${view}?select=${column}&${authors}`)).status, 403);
      assert.equal((await read(`${view}?select=username&${column}=eq.fixture&${authors}`)).status, 403);
      assert.equal((await read(`profiles?select=${column}&user_id=eq.${authorId}`)).status, 403);
    }
    const mutation = await read(`${view}?user_id=eq.${authorId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'changed' }),
    });
    assert.equal(mutation.status, 403);
    assert.deepEqual(await (await read(`${view}?${authors}`)).json(), expected);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await Promise.all([pool.end(), gatewayPool.end()]);
  }
});
