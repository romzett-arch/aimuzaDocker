/**
 * RPC Routes — вызов PostgreSQL функций
 * POST /rest/v1/rpc/:function_name
 * Body: { param1: val1, param2: val2 }
 */
import { Router } from 'express';
import { assertCoreRpcAccess } from '../security/core-rpc-policy.js';
import { FEED_RPC, extractFeedContext } from '../security/feed-rpc-policy.js';
import { gatewayPool as pool } from '../gateway-db.js';
import { setJwtClaims } from './rest-utils.js';
import { rpcAnonLimiter } from '../middleware/rpcRateLimit.js';
import { assertForumRpcAccess } from '../security/forum-rpc-policy.js';
import { assertEventsRpcAccess } from '../security/events-rpc-policy.js';
import { assertEconomyRpcAccess, ECONOMY_SERVICE_ROLE_ONLY_RPC } from '../security/economy-rpc-policy.js';
import { assertQaRpcAccess } from '../security/qa-rpc-policy.js';
import { assertAdsRpcAccess } from '../security/ads-rpc-policy.js';
import { assertRadioRpcAccess } from '../security/radio-rpc-policy.js';
import { assertModerationRpcAccess } from '../security/moderation-rpc-policy.js';

const router = Router();
const RPC_ERROR_SQL_BLACKLIST = /\b(select|insert|update|delete|syntax|column|relation|constraint|violates|duplicate key|null value|permission denied|operator does not exist|invalid input syntax)\b/i;
const RPC_BUSINESS_CODE_RE = /^[a-z][a-z0-9_]+$/i;
const LYRICS_RESERVATION_ERRORS = new Set(['Lyrics price changed', 'Lyrics request conflict']);

const ALLOWED_RPC = new Set([
  ...FEED_RPC,
  'get_site_maintenance_status',
  'admin_create_promo_campaign', 'admin_issue_promo_codes', 'admin_set_promo_status', 'admin_list_promo_campaigns',
  'admin_set_promo_topup_percent', 'create_promo_topup_payment', 'admin_delete_promo_campaign',
  'use_promo_code', 'get_my_promo_bonuses', 'get_my_promo_release_tracks', 'check_promo_track_upload_limit',
  'promo_release_access', 'begin_track_deposit_with_promo', 'record_lyrics_deposit_with_promo', 'claim_suno_generation',
  'get_my_payout_available', 'get_my_promo_entitlements', 'get_my_promo_history', 'fail_suno_generation',
  'register_suno_generation_task',
  'begin_lyrics_deposit_artifacts', 'claim_lyrics_deposit_artifacts', 'begin_release_package', 'process_verified_payment_completion',
  'complete_lyrics_job', 'fail_lyrics_job', 'reserve_lyrics_generation',
  'security_charge_deepseek_lyrics', 'security_refund_deepseek_lyrics',
  'security_site_text_model', 'security_pay_site_text',
  'security_reserve_wav','security_fail_wav','security_claim_wav_callback','security_complete_wav',
  'accept_role_invitation', 'add_user_credits', 'admin_add_xp',   'admin_approve_purchase',
  'cleanup_old_logs', 'get_admin_deposit_stats', 'get_admin_gateway_payments_dashboard',
  'admin_cancel_role_invitation', 'admin_create_role_invitation', 'admin_process_verification',
  'admin_reconcile_expired_blocks', 'admin_revoke_user_role', 'admin_set_user_permission',
  'admin_adjust_user_xp', 'admin_extend_promotion',
  'admin_get_user_financial_summary', 'admin_send_mass_broadcast', 'admin_set_maintenance_access',
  'admin_list_cash_topups', 'admin_reset_monetization_dashboard',
  'admin_get_ad_analytics', 'admin_get_addon_breakdown', 'admin_get_forum_activity',
  'admin_get_forum_overview', 'admin_get_forum_promo_stats', 'admin_get_generation_finance_daily',
  'admin_get_generation_hourly', 'admin_get_generation_summary', 'admin_get_log_summary',
  'admin_get_silk_release_counts', 'admin_get_store_stats', 'admin_get_support_ticket_counts',
  'admin_list_mailing_recipients',
  'admin_list_tracks_page',
  'admin_manually_confirm_email',
  'admin_otp_take_attempt', 'admin_otp_consume',
  'super_admin_assign_user_tariff', 'super_admin_revoke_user_tariff',
  'admin_get_all_promotions', 'admin_get_deal_blockchain_info', 'admin_get_deal_content',
  'admin_grant_user_income',
  'admin_reject_purchase', 'admin_stop_promotion',
  'approve_verification', 'award_contest_prize', 'award_xp',
  'block_user', 'calculate_track_quality', 'cancel_contest',
  'can_write_during_maintenance',
  'check_achievements_after_finalize', 'check_contest_achievements',
  'check_maintenance_access', 'check_user_achievements',
  'get_admin_moderation_history', 'get_admin_moderation_stats', 'moderate_track',
  'request_track_copyright_evidence', 'respond_copyright_request', 'resolve_copyright_request',
  'create_paid_user_prompt', 'deactivate_expired_promotions', 'debit_addon_service', 'debit_balance', 'debit_for_generation', 'debit_for_generation_v6',
  'deduct_user_xp', 'delete_forum_topic_cascade', 'delete_user_prompt', 'delete_user_prompts', 'finalize_contest',
  'expire_blocks', 'finalize_contest_winners', 'find_similar_qa_tickets', 'find_user_by_short_id',
  'fn_add_xp', 'forum_authority_leaderboard', 'forum_boost_topic',
  'forum_calculate_content_quality', 'forum_check_rate_limit', 'forum_expire_sanctions', 'forum_expire_warnings',
  'forum_find_similar_topics', 'forum_get_hub_stats',
  'forum_admin_delete_category', 'forum_admin_list_users', 'forum_admin_merge_tags', 'forum_admin_reorder_categories',
  'forum_increment_knowledge_views',
  'forum_get_leaderboard', 'forum_get_user_profile', 'forum_get_users_profiles', 'forum_increment_topic_views',
  'forum_issue_sanction', 'forum_lift_sanction',
  'forum_mark_read', 'forum_mark_solution', 'forum_moderate_promo', 'forum_purchase_promo',
  'forum_purchase_premium_content',
  'forum_recalculate_authority', 'forum_resolve_report', 'forum_search', 'forum_update_category_on_topic',
  'forum_update_topic_on_post', 'forum_update_user_stats_on_post',
  'forum_update_user_stats_on_topic', 'forum_user_is_banned',
  'generate_share_token', 'get_ad_for_slot', 'get_public_ad_settings', 'request_ad_for_slot', 'get_boosted_tracks', 'get_track_boost_state', 'get_my_active_track_boosts',
  'get_active_announcements', 'get_catalog_visible_author_ids', 'get_contest_leaderboard', 'get_creator_earnings_profile', 'get_economy_health',
  'get_feed_tracks_with_profiles', 'get_hero_stats', 'get_last_messages',
  'get_marketplace_items', 'marketplace_default_license_terms', 'get_my_marketplace_commission', 'get_my_sanction_status', 'get_or_create_referral_code', 'get_qa_dashboard_stats',
  'get_my_referral_stats', 'get_referral_overview', 'get_public_progression_config',
  'get_qa_leaderboard', 'get_qa_ticket_comment_counts', 'get_radio_listeners', 'get_radio_smart_queue',
  'get_l2e_admin_stats', 'get_radio_stats', 'get_radio_xp_today',
  'get_reputation_leaderboard', 'get_reputation_profile', 'get_smart_feed', 'get_smart_feed_v3', 'get_admin_monetization_dashboard', 'get_admin_subscription_metrics',
  'get_sidebar_pending_counts', 'get_track_by_share_token', 'get_track_comments_counts',
  'get_track_prompt_if_accessible', 'get_track_prompt_info', 'get_unread_counts', 'get_user_block_info', 'get_deposit_method_catalog',
  'get_user_contest_rating', 'get_user_emails', 'get_admin_user_auth_status', 'get_user_role',
  'get_importable_prompt_track_ids', 'get_user_prompt_stats', 'get_user_stats', 'get_user_subscription_tier',
  'get_users_roles', 'get_users_subscription_tiers',
  'has_permission',
  'has_purchased_item', 'has_purchased_prompt', 'has_role',
  'hide_contest_comment', 'hide_track_comment',
  'increment_prompt_downloads', 'increment_track_download_count',
  'claim_track_audio_ingest', 'enqueue_audio_master_job', 'claim_audio_master_jobs',
  'is_admin', 'is_maintenance_active', 'is_maintenance_whitelisted',
  'is_participant_in_conversation', 'is_super_admin', 'is_user_blocked',
  'messaging_archive_conversation', 'messaging_block_user', 'messaging_close_admin_conversation',
  'messaging_create_admin_conversation', 'messaging_create_direct_conversation',
  'messaging_get_conversations', 'messaging_get_direct_message_state', 'messaging_get_messages',
  'messaging_get_notification_payload', 'messaging_get_unread_count', 'messaging_mark_read',
  'messaging_send_message', 'messaging_unblock_user',
  'pin_comment', 'process_payment_completion', 'process_payment_refund', 'process_payout_request',
  'process_store_item_purchase', 'purchase_ad_free', 'purchase_track_boost', 'rename_my_release_track',
  'begin_track_deposit', 'fail_track_deposit_and_refund',
  'record_feed_listen', 'record_feed_feedback', 'record_lyrics_blockchain_deposit', 'record_track_promotion_event', 'register_referral',
  'process_contest_lifecycle',
  'create_support_ticket', 'promote_support_ticket_to_qa', 'qa_increment_reports_total', 'qa_recalculate_priority', 'qa_update_tester_tier',
  'admin_set_radio_queue_override', 'admin_update_radio_config',
  'radio_award_listen_xp', 'radio_create_next_slot', 'radio_heartbeat', 'radio_resolve_predictions', 'get_prediction_votes',
  'radio_place_bid', 'radio_place_prediction', 'radio_record_ad_event', 'radio_skip_ad', 'radio_skip_ad_v2',
  'cancel_subscription', 'check_deposit_limit', 'check_track_upload_limit', 'release_package_quota',
  'get_my_radio_stats', 'purchase_track_upload_pack', 'purchase_track_upload_units', 'record_track_upload',
  'record_track_play', 'record_track_like_update',
  'submit_silk_release', 'submit_generated_track_release', 'submit_track_for_moderation', 'request_silk_release_action', 'restore_archived_silk_release',
  'admin_transition_silk_release', 'admin_manage_silk_release', 'admin_set_silk_release_codes', 'admin_resolve_silk_release_request', 'delete_approved_silk_release',
  'refund_addon_service', 'refund_generation_failed', 'subscribe_to_plan', 'reorder_user_tracks', 'append_playlist_tracks',
  'recalculate_feed_scores', 'record_ad_click', 'record_ad_impression',
  'record_ad_click_v2', 'record_ad_impression_v2', 'record_ad_view_duration_v2',
  'admin_set_ad_campaign_slots', 'admin_set_ad_campaign_status', 'get_ad_campaign_readiness',
  'request_seller_payout', 'resolve_qa_ticket', 'revoke_share_token',
  'revoke_verification', 'safe_award_xp',
  'submit_contest_entry',
  'submit_verification_request',
  'song_idea_quota', 'get_my_song_idea_history', 'find_song_idea', 'accept_song_idea', 'record_song_idea_generation',
  'unblock_user', 'unhide_contest_comment', 'update_last_seen',
  'update_referral_settings',
  'vote_qa_ticket', 'withdraw_contest_entry',
]);

// These functions are internal transaction boundaries. The API connects as
// the database owner, so PostgreSQL GRANT alone cannot protect them here.
const SERVICE_ROLE_ONLY_RPC = new Set([
  'security_site_text_model', 'security_pay_site_text',
  'create_promo_topup_payment',
  'fail_suno_generation', 'register_suno_generation_task',
  'process_verified_payment_completion',
  'begin_lyrics_deposit_artifacts', 'claim_lyrics_deposit_artifacts', 'begin_release_package',
  'promo_release_access', 'begin_track_deposit_with_promo', 'record_lyrics_deposit_with_promo', 'claim_suno_generation',
  'complete_lyrics_job', 'fail_lyrics_job', 'reserve_lyrics_generation',
  'security_charge_deepseek_lyrics', 'security_refund_deepseek_lyrics',
  'begin_track_deposit',
  'fail_track_deposit_and_refund',
  'record_lyrics_blockchain_deposit',
  'claim_track_audio_ingest',
  'enqueue_audio_master_job',
  'claim_audio_master_jobs',
  // Принимает id любого пользователя — вызывает только forum-automod сервисным ключом.
  'forum_check_rate_limit',
  // Одноразовые коды администратора: забирают попытку и тратят код — вызывает только Deno сервисным ключом.
  'admin_otp_take_attempt', 'admin_otp_consume',
  ...ECONOMY_SERVICE_ROLE_ONLY_RPC,
]);

function getSafeRpcMessage(message) {
  const cleanMessage = String(message || '').trim();
  if (!cleanMessage) return 'RPC call failed';
  if (cleanMessage === 'insufficient_marketplace_funds') {
    return 'Для покупки у продавца недостаточно оплаченных средств. Бонусы доступны для сервисов АИМУЗА.';
  }
  if (cleanMessage.startsWith('RAISE:')) return cleanMessage.replace(/^RAISE:\s*/, '');
  if (cleanMessage.includes('Insufficient') || cleanMessage.includes('Unauthorized')) return cleanMessage;
  if (RPC_BUSINESS_CODE_RE.test(cleanMessage) && !RPC_ERROR_SQL_BLACKLIST.test(cleanMessage)) {
    return cleanMessage;
  }
  if (/[А-Яа-яЁё]/.test(cleanMessage) && !RPC_ERROR_SQL_BLACKLIST.test(cleanMessage)) {
    return cleanMessage;
  }
  return 'RPC call failed';
}

function sendRpcError(res, status, message, code, extra = {}) {
  return res.status(status).json({
    message,
    error: message,
    code,
    details: null,
    hint: null,
    ...extra,
  });
}

async function handleRpc(req, res) {
  const client = await pool.connect();
  try {
    const fnName = req.params.fn;
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(fnName)) {
      return sendRpcError(res, 400, 'Invalid function name', 'INVALID_RPC_NAME');
    }

    if (!ALLOWED_RPC.has(fnName)) {
      return sendRpcError(res, 403, 'Function not allowed', 'RPC_FORBIDDEN');
    }
    assertCoreRpcAccess(fnName,req.user);

    if (SERVICE_ROLE_ONLY_RPC.has(fnName) && req.user?.role !== 'service_role') {
      return sendRpcError(res, 403, 'Service role required', 'SERVICE_ROLE_REQUIRED');
    }

    const params = { ...((req.method === 'GET') ? req.query : (req.body || {})) };
    const feedContext = extractFeedContext(fnName, params);
    assertForumRpcAccess(fnName, req.user, params);
    assertEventsRpcAccess(fnName, req.user, params);
    assertEconomyRpcAccess(fnName, req.user, params);
    assertQaRpcAccess(fnName, req.user, params);
    assertAdsRpcAccess(fnName, req.user, params);
    assertRadioRpcAccess(fnName, req.user, params);
    assertModerationRpcAccess(fnName, req.user);
    const KEY_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
    const keys = Object.keys(params).filter(k =>
      !['select', 'order', 'limit', 'offset'].includes(k) && KEY_REGEX.test(k)
    );
    const rejectedKeys = Object.keys(params).filter(k =>
      !['select', 'order', 'limit', 'offset'].includes(k) && !KEY_REGEX.test(k)
    );
    if (rejectedKeys.length > 0) {
      return sendRpcError(res, 400, 'Invalid parameter names', 'INVALID_RPC_PARAMS', {
        rejected: rejectedKeys,
      });
    }

    // set_config(is_local=true) and the RPC call must share one transaction.
    // Parameter validation happens first so no early response can leak an open TX.
    await client.query('BEGIN');

    await setJwtClaims(client,req.user);
    if (feedContext) {
      await client.query("SELECT set_config('feed.stream', $1, true), set_config('feed.device', $2, true)", feedContext);
    }

    let sql;
    let sqlParams;

    if (keys.length === 0) {
      sql = `SELECT * FROM public.${fnName}()`;
      sqlParams = [];
    } else {
      const namedParams = keys.map((k, i) => `"${k}" := $${i + 1}`);
      sql = `SELECT * FROM public.${fnName}(${namedParams.join(', ')})`;
      sqlParams = keys.map(k => {
        const v = params[k];
        if (Array.isArray(v)) {
          return `{${v.join(',')}}`;
        }
        return (v !== null && typeof v === 'object') ? JSON.stringify(v) : v;
      });
    }

    const result = await client.query(sql, sqlParams);

    await client.query('COMMIT');

    // Если функция возвращает одну строку с одной колонкой — возвращаем значение напрямую
    if (result.rows.length === 1 && result.fields.length === 1) {
      const val = result.rows[0][result.fields[0].name];
      return res.json(val);
    }

    res.json(result.rows);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[RPC]', req.params.fn, err.message);
    const safeMsg = req.params.fn === 'reserve_lyrics_generation' && LYRICS_RESERVATION_ERRORS.has(err.message)
      ? err.message : getSafeRpcMessage(err.message);
    res.status(err.status || 400).json({ message: safeMsg, error: safeMsg, code: 'RPC_ERROR', details: null, hint: null });
  } finally {
    client.release();
  }
}

router.post('/:fn', rpcAnonLimiter, handleRpc);

export default router;
