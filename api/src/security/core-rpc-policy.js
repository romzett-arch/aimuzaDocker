const PUBLIC_RPC=new Set(['get_feed_tracks_with_profiles','get_hero_stats','get_marketplace_items','get_active_announcements','get_catalog_visible_author_ids','get_track_by_share_token','get_track_comments_counts','get_track_prompt_info','get_smart_feed','get_smart_feed_v3','get_velocity_tracks','get_contest_leaderboard','get_radio_stats','get_radio_listeners','get_radio_smart_queue','get_public_progression_config','get_deposit_method_catalog','get_public_ad_settings','get_ad_for_slot','request_ad_for_slot','get_reputation_leaderboard','get_user_stats','get_users_roles','get_users_subscription_tiers','forum_get_hub_stats','forum_get_leaderboard','forum_authority_leaderboard','forum_get_user_profile','forum_get_users_profiles','forum_search','forum_find_similar_topics','is_maintenance_active','check_maintenance_access','record_track_play','record_feed_listen','forum_increment_topic_views','forum_increment_knowledge_views','record_ad_impression_v2','record_ad_click_v2','record_ad_view_duration_v2']);
import { COMMUNITY_FEED_SCOPED_RPC } from './feed-rpc-policy.js';

PUBLIC_RPC.add('get_site_maintenance_status');
// Админские вызовы без префикса admin_: чистка журналов и платёжные сводки.
const ADMIN_ONLY_RPC=new Set(['cleanup_old_logs','get_admin_deposit_stats','get_admin_gateway_payments_dashboard']);

export function assertCoreRpcAccess(name,user) {
 if(user?.role==='service_role') return;
 if(!user?.id && !PUBLIC_RPC.has(name)) throw Object.assign(new Error('Authentication required'),{status:401,code:'AUTH_REQUIRED'});
 if(COMMUNITY_FEED_SCOPED_RPC.has(name)) return;
 if ((/^(admin_|super_admin_)/.test(name) || ADMIN_ONLY_RPC.has(name)) && !['admin','super_admin','superadmin'].includes(user?.app_role)) throw Object.assign(new Error('Administrator required'),{status:403,code:'ADMIN_REQUIRED'});
 if (name.startsWith('security_') || name==='radio_award_listen_xp') throw Object.assign(new Error('Service role required'),{status:403,code:'SERVICE_ROLE_REQUIRED'});
}
