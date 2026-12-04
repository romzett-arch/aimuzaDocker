import { pool } from '../db.js';

// Renewal charges balances, so a slow run must not overlap the next tick.
let running = false;
const intervalMs = Math.min(Math.max(Number(process.env.SUBSCRIPTION_RENEW_INTERVAL_MS) || 3600000, 60000), 86400000);

// pg_cron is not available in the project image, so the schedule lives here next to the
// other lifecycle services. The database function also takes a transaction advisory lock,
// which keeps replicas and manual runs from charging the same period twice.
export async function runSubscriptionRenewal() {
  if (running) return;
  running = true;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true)");
      const { rows } = await client.query('SELECT public.renew_expired_subscriptions() AS result');
      await client.query('COMMIT');
      const result = rows[0]?.result || {};
      if (result.renewed || result.past_due || result.expired) console.log('[Subscription renewal] processed', result);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } catch (error) { console.error('[Subscription renewal] cycle failed', error.code || 'renewal_failed'); }
  finally { client?.release(); running = false; }
}

export function startSubscriptionRenewal() {
  void runSubscriptionRenewal();
  setInterval(() => void runSubscriptionRenewal(), intervalMs).unref();
}
