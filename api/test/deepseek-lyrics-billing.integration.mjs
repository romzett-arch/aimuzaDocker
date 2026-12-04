import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import express from 'express';
import { pool } from '../src/db.js';
import { gatewayPool } from '../src/gateway-db.js';
import rpcRouter from '../src/routes/rpc.js';

const isolated = process.env.SECURITY_TEST_LOCAL === 'yes' && process.env.DB_NAME === 'aimuza_api_test';
const chargeRpc = 'security_charge_deepseek_lyrics';
const refundRpc = 'security_refund_deepseek_lyrics';

async function waitForLock(blocker, fn) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(`
      SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE $2
    `, [blocker, `%public.${fn}(%`]);
    if (rows.length) return;
    await delay(25);
  }
  assert.fail(`${fn} did not wait for the in-flight top-up`);
}

test('DeepSeek debit and repeated refund preserve concurrent top-ups', { skip: !isolated }, async () => {
  const app = express();
  app.use(express.json());
  // Inject the identity normally established by the HTTP auth middleware.
  app.use((req, _res, next) => {
    const role = req.get('x-fixture-role');
    if (role) req.user = { role, id: role === 'service_role' ? 'service-role' : randomUUID() };
    next();
  });
  app.use('/rpc', rpcRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const call = async (fn, body, role = 'service_role') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/rpc/${fn}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-fixture-role': role },
      body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    return { status: response.status, data: await response.json() };
  };
  const user = randomUUID();
  const service = `deepseek-test-${user}`;
  const operation = randomUUID();
  const refund = { p_operation_id: operation, p_user_id: user };
  const charge = { ...refund, p_service_name: service, p_description: 'Supply fixture lyrics' };
  const getBalance = async () => (await pool.query('SELECT balance FROM public.profiles WHERE user_id = $1', [user])).rows[0].balance;
  const db = await pool.connect();
  async function beginTopUp(amount) {
    await db.query('BEGIN');
    const { rows: [payment] } = await db.query(`
      INSERT INTO public.payments (user_id, amount, payment_system) VALUES ($1, $2, 'robokassa') RETURNING id
    `, [user, amount]);
    const { rows: [result] } = await db.query('SELECT public.process_payment_completion($1, $2) AS result', [payment.id, amount]);
    assert.equal(result.result.success, true);
  }

  const pending = [];
  try {
    await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [user, `${user}@fixture.invalid`]);
    await db.query('UPDATE public.profiles SET balance = 100 WHERE user_id = $1', [user]);
    await db.query('INSERT INTO public.addon_services (name, price_rub) VALUES ($1, 5)', [service]);
    const { rows: [{ pid }] } = await db.query('SELECT pg_backend_pid() AS pid');

    for (const [fn, body, signature] of [
      [chargeRpc, charge, '(uuid,uuid,text,text)'], [refundRpc, refund, '(uuid,uuid)'],
    ]) {
      assert.equal((await call(fn, body, 'authenticated')).status, 403);
      const { rows: [grants] } = await db.query(`
        SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anonymous,
               has_function_privilege('authenticated', $1, 'EXECUTE') AS authenticated,
               has_function_privilege('service_role', $1, 'EXECUTE') AS service
      `, [`public.${fn}${signature}`]);
      assert.deepEqual(grants, { anonymous: false, authenticated: false, service: true });
    }

    await beginTopUp(40);
    pending.push(call(chargeRpc, charge));
    await waitForLock(pid, chargeRpc);
    await db.query('COMMIT');
    assert.deepEqual(await pending.pop(), { status: 200, data: true });
    assert.equal(await getBalance(), 135);

    assert.deepEqual(await call(refundRpc, { ...refund, p_user_id: randomUUID() }), { status: 200, data: false });
    await beginTopUp(25);
    pending.push(call(refundRpc, refund), call(refundRpc, refund));
    await waitForLock(pid, refundRpc);
    await db.query('COMMIT');
    const attempts = await Promise.all(pending.splice(0));
    assert.deepEqual(attempts.map(({ status }) => status), [200, 200]);
    assert.deepEqual(attempts.map(({ data }) => data).sort(), [false, true]);
    assert.deepEqual(await call(refundRpc, refund), { status: 200, data: false });
    assert.equal(await getBalance(), 165);

    // A repeated call with the same operation id is idempotent: no second debit, no second ledger row.
    assert.deepEqual(await call(chargeRpc, charge), { status: 200, data: true });
    assert.equal(await getBalance(), 165);
    const { rows: ledger } = await db.query(`
      SELECT type, amount, balance_before, balance_after FROM public.balance_transactions
      WHERE user_id = $1 AND reference_id = $2 ORDER BY amount
    `, [user, operation]);
    assert.deepEqual(ledger, [
      { type: 'lyrics_gen', amount: -5, balance_before: 140, balance_after: 135 },
      { type: 'refund', amount: 5, balance_before: 160, balance_after: 165 },
    ]);

    await db.query('UPDATE public.addon_services SET price_rub = 166 WHERE name = $1', [service]);
    assert.deepEqual(await call(chargeRpc, { ...charge, p_operation_id: randomUUID() }), { status: 200, data: false });
    assert.equal(await getBalance(), 165);
  } finally {
    await db.query('ROLLBACK');
    await Promise.allSettled(pending);
    db.release();
    await new Promise(resolve => server.close(resolve));
    await Promise.all([pool.end(), gatewayPool.end()]);
  }
});
