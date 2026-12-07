export const FEED_RPC = [
  'feed_home_enabled', 'feed_home_revision', 'feed_read_stream', 'feed_read_posts', 'feed_read_replies',
  'feed_read_reply', 'feed_read_image', 'feed_record_event', 'feed_my_stats',
  'feed_save_post', 'feed_delete_post', 'feed_write_reply', 'feed_set_bookmark',
  'feed_set_post_like', 'feed_upload_image', 'feed_close_collaboration', 'feed_report_post',
  'admin_feed_review', 'admin_feed_moderate', 'admin_feed_analytics',
  'admin_feed_publish', 'admin_feed_browse', 'admin_feed_moderate_reply',
  'admin_feed_access', 'admin_feed_staff', 'admin_feed_update_announcement',
];

// PostgreSQL checks the specific community-feed grant for these authenticated calls.
export const COMMUNITY_FEED_SCOPED_RPC = new Set([
  'admin_feed_access', 'admin_feed_publish', 'admin_feed_browse', 'admin_feed_update_announcement',
  'admin_feed_moderate_reply', 'admin_feed_review', 'admin_feed_moderate', 'admin_feed_analytics',
]);

const FEED_EVENT_WRITES = new Set([
  'feed_save_post', 'feed_write_reply', 'feed_set_bookmark', 'feed_report_post',
]);
const STREAMS = new Set(['main', 'fresh', 'following', 'trending', 'deep', 'saved', 'post']);
const DEVICES = new Set(['mobile', 'desktop']);

export function extractFeedContext(name, params) {
  if (!FEED_EVENT_WRITES.has(name)) return null;
  const context = params.p_context;
  delete params.p_context;
  if (!STREAMS.has(context?.stream) || !DEVICES.has(context?.device)) return null;
  return [context.stream, context.device];
}
