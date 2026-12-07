import { pool } from '../db.js';

export function startCommunityFeedScheduler() {
  let running = false;
  async function publishDue() {
    if (running) return;
    running = true;
    try {
      await pool.query('SELECT public.feed_publish_due()');
    } catch (error) {
      console.error('[community-feed] Scheduled publication failed:', error.message);
    } finally {
      running = false;
    }
  }

  void publishDue();
  setInterval(publishDue, 15_000).unref();
}
