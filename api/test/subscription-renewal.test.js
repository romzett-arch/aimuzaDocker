import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'test-only-jwt-secret-that-is-longer-than-32-characters';

const { pool } = await import('../src/db.js');
const { runSubscriptionRenewal } = await import('../src/services/subscription-renewal.js');

function fakeClient(result) {
  return {
    queries: [],
    released: 0,
    async query(sql) {
      this.queries.push(sql);
      return { rows: sql.includes('renew_expired_subscriptions') ? [{ result }] : [] };
    },
    release() { this.released += 1; },
  };
}

const CLAIM = "SELECT set_config('request.jwt.claim.role', 'service_role', true)";
const RENEW = 'SELECT public.renew_expired_subscriptions() AS result';

test('renewal runs the database function once inside a service-role transaction', async () => {
  const client = fakeClient({ renewed: 2, past_due: 1, expired: 0 });
  pool.connect = async () => client;
  await runSubscriptionRenewal();
  assert.deepEqual(client.queries, ['BEGIN', CLAIM, RENEW, 'COMMIT']);
  assert.equal(client.released, 1);
});

test('a failed renewal is rolled back and the connection is released', async () => {
  const client = fakeClient({});
  client.query = async (sql) => {
    client.queries.push(sql);
    if (sql === RENEW) throw Object.assign(new Error('boom'), { code: 'E_FAIL' });
    return { rows: [] };
  };
  pool.connect = async () => client;
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  try { await runSubscriptionRenewal(); } finally { console.error = original; }
  assert.equal(client.queries.at(-1), 'ROLLBACK');
  assert.ok(!client.queries.includes('COMMIT'));
  assert.equal(client.released, 1);
  assert.deepEqual(logged, [['[Subscription renewal] cycle failed', 'E_FAIL']]);
});

test('a run still in progress is not started again by the next tick', async () => {
  const client = fakeClient({});
  let finish;
  client.query = async (sql) => {
    client.queries.push(sql);
    if (sql === RENEW) await new Promise((resolve) => { finish = resolve; });
    return { rows: [{ result: {} }] };
  };
  let connects = 0;
  pool.connect = async () => { connects += 1; return client; };
  const first = runSubscriptionRenewal();
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  await runSubscriptionRenewal();
  assert.equal(connects, 1);
  finish();
  await first;
  assert.equal(client.queries.at(-1), 'COMMIT');
  assert.equal(client.released, 1);
});
