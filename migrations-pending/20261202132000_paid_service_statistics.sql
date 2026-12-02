CREATE FUNCTION public.admin_paid_service_metrics(p_from timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH boost_rows AS (
    SELECT id, created_at,
      CASE
        WHEN COALESCE(ends_at, expires_at) - COALESCE(starts_at, created_at) BETWEEN interval '59 minutes' AND interval '61 minutes' THEN 'boost_track_1h'
        WHEN COALESCE(ends_at, expires_at) - COALESCE(starts_at, created_at) BETWEEN interval '359 minutes' AND interval '361 minutes' THEN 'boost_track_6h'
        WHEN COALESCE(ends_at, expires_at) - COALESCE(starts_at, created_at) BETWEEN interval '1439 minutes' AND interval '1441 minutes' THEN 'boost_track_24h'
      END service_name
    FROM public.track_promotions WHERE type = 'boost'
  ), ledger AS (
    SELECT t.amount, t.type, COALESCE(
      NULLIF(t.metadata->>'service_name', ''), NULLIF(t.metadata->>'service', ''),
      NULLIF(original.metadata->>'service_name', ''), s.name, b.service_name, bundle.pack_key,
      CASE
        WHEN t.type = 'generation' AND t.reference_type = 'generation' THEN 'generate_music_v6'
        WHEN t.type = 'addon_service' AND t.description = 'Конвертация в WAV' THEN 'convert_wav'
        WHEN t.type = 'forum_ai' THEN CASE t.metadata->>'mode'
          WHEN 'spell_check' THEN 'forum_spell_check'
          WHEN 'expand_reply' THEN 'forum_expand_reply'
          WHEN 'expand_topic' THEN 'forum_expand_topic'
          WHEN 'expand_to_topic' THEN 'forum_expand_topic'
          WHEN 'summarize_thread' THEN 'forum_summarize_thread'
          WHEN 'suggest_arguments' THEN 'forum_suggest_arguments'
          WHEN 'auto_tags' THEN 'forum_auto_tags'
        END
        WHEN t.type = 'lyrics_gen' THEN CASE
          WHEN t.metadata->>'mode' = 'markup' OR t.description = 'Разметка текста' THEN 'analyze_lyrics'
          WHEN t.metadata->>'mode' = 'improve' OR t.description = 'Улучшение текста' THEN 'improve_lyrics'
          WHEN t.metadata->>'mode' = 'create_prompt' OR t.description = 'Создание промпта' THEN 'create_prompt'
          ELSE 'generate_lyrics'
        END
      END
    ) service_name
    FROM public.balance_transactions t
    LEFT JOIN public.balance_transactions original ON t.type = 'refund' AND t.reference_type = 'deepseek_lyrics'
      AND original.id = t.reference_id AND original.user_id = t.user_id
    LEFT JOIN public.track_addons a ON t.reference_type = 'track_addon' AND t.reference_id = a.id
    LEFT JOIN public.addon_services s ON a.addon_service_id = s.id
    LEFT JOIN boost_rows b ON t.reference_type = 'promotion' AND t.reference_id = b.id
    LEFT JOIN public.user_track_upload_packs bundle ON t.reference_type = 'track_upload_pack' AND t.reference_id = bundle.id
    WHERE t.created_at >= p_from AND (t.amount < 0 OR t.type = 'refund')
  ), charges AS (
    SELECT service_name, count(*) FILTER (WHERE amount < 0) charged,
      COALESCE(sum(-amount) FILTER (WHERE amount < 0), 0) revenue,
      COALESCE(sum(amount) FILTER (WHERE type = 'refund' AND amount > 0), 0) refunded
    FROM ledger WHERE service_name IS NOT NULL GROUP BY service_name
  ), outcomes AS (
    SELECT service_name, status FROM public.generation_logs
    WHERE created_at >= p_from AND service_name IN ('generate_music_v6', 'generate_lyrics', 'replace_music_section', 'upload_cover')
    UNION ALL SELECT s.name, a.status FROM public.track_addons a JOIN public.addon_services s ON s.id = a.addon_service_id
      WHERE a.created_at >= p_from AND s.name NOT IN ('generate_music_v6', 'generate_lyrics', 'replace_music_section', 'upload_cover',
        'vocal_separation', 'generate_image', 'track_upload_pack_10', 'song_idea_request')
    UNION ALL SELECT 'vocal_separation', status FROM public.audio_separations
      WHERE created_at >= p_from AND type = 'vocal'
    UNION ALL SELECT 'generate_image', status FROM public.image_generation_jobs WHERE created_at >= p_from
    UNION ALL SELECT service_name, 'completed' FROM boost_rows WHERE created_at >= p_from AND service_name IS NOT NULL
    UNION ALL SELECT pack_key, 'completed' FROM public.user_track_upload_packs
      WHERE created_at >= p_from AND pack_key = 'track_upload_pack_10'
    UNION ALL SELECT 'song_idea_request', 'completed' FROM public.song_idea_discoveries WHERE created_at >= p_from
    UNION ALL SELECT entity_type, status FROM public.ai_request_logs WHERE created_at >= p_from
      AND source IN ('forum-ai-helper', 'track-metadata', 'deepseek-lyrics', 'analyze-lyrics')
      AND entity_type IS NOT NULL
  ), outcome_totals AS (
    SELECT service_name, count(*) total,
      count(*) FILTER (WHERE status = 'completed') completed,
      count(*) FILTER (WHERE status = 'failed') failed
    FROM outcomes GROUP BY service_name
  ), catalog AS (
    SELECT s.*, c.charged, c.revenue, c.refunded, o.total, o.completed, o.failed,
      s.name IN ('generate_music_v6', 'generate_lyrics', 'replace_music_section', 'upload_cover',
        'convert_wav', 'vocal_separation', 'generate_image', 'boost_track_1h', 'boost_track_6h', 'boost_track_24h',
        'track_upload_pack_10', 'song_idea_request') AS has_job_history,
      s.name IN ('boost_track_1h', 'boost_track_6h', 'boost_track_24h', 'track_upload_pack_10', 'song_idea_request') AS success_only
    FROM public.addon_services s
    LEFT JOIN charges c ON c.service_name = s.name
    LEFT JOIN outcome_totals o ON o.service_name = s.name
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'name', name, 'name_ru', name_ru, 'price_rub', price_rub,
    'total', GREATEST(COALESCE(total, 0), COALESCE(charged, 0)),
    'charged', COALESCE(charged, 0), 'revenue_rub', COALESCE(revenue, 0),
    'refunded_rub', COALESCE(refunded, 0),
    'completed', CASE WHEN has_job_history THEN COALESCE(completed, 0) ELSE completed END,
    'failed', CASE WHEN success_only THEN NULL WHEN has_job_history THEN COALESCE(failed, 0) ELSE failed END
  ) ORDER BY sort_order, name), '[]'::jsonb) FROM catalog;
$$;

REVOKE ALL ON FUNCTION public.admin_paid_service_metrics(timestamptz) FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public.get_admin_monetization_dashboard(p_days integer DEFAULT 30)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_caller UUID := auth.uid();
  v_days INTEGER := GREATEST(1, LEAST(COALESCE(p_days,30),3650));
  v_from TIMESTAMPTZ := date_trunc('day', timezone('Europe/Moscow',now()) - (v_days-1)*interval '1 day') AT TIME ZONE 'Europe/Moscow';
  v_reset_at TIMESTAMPTZ;
BEGIN
  IF v_caller IS NULL OR NOT public.is_admin(v_caller) THEN RAISE EXCEPTION 'access_denied'; END IF;

  SELECT NULLIF(value->>'reset_at','')::timestamptz
  INTO v_reset_at
  FROM public.system_settings
  WHERE key='monetization_dashboard_reset';

  v_from := GREATEST(v_from, COALESCE(v_reset_at, v_from));

  RETURN (
    WITH cash AS (
      SELECT COALESCE(SUM(amount) FILTER (WHERE paid_at>=v_from),0) cash_inflow,
             COALESCE(SUM(amount) FILTER (WHERE refunded_at>=v_from),0) cash_refunds,
             COUNT(*) FILTER (WHERE paid_at>=v_from) topup_count
      FROM public.admin_gateway_topups WHERE paid_at>=v_from OR refunded_at>=v_from
    ), wallet_rows AS (
      SELECT * FROM public.balance_transactions
      WHERE created_at>=v_from AND amount<0 AND type NOT IN ('refund','payout_hold')
    ), wallet AS (
      SELECT COALESCE(SUM(ABS(amount)),0)::BIGINT internal_consumption, COUNT(*)::BIGINT paid_operations,
             COALESCE(SUM(ABS(amount)) FILTER (WHERE type NOT IN (
               'debit','generation','forum_ai','addon_service','lyrics_gen','purchase',
               'track_deposit','lyrics_deposit','video','contest_entry_fee','item_purchase'
             )),0)::BIGINT unclassified_amount,
             COUNT(*) FILTER (WHERE type NOT IN (
               'debit','generation','forum_ai','addon_service','lyrics_gen','purchase',
               'track_deposit','lyrics_deposit','video','contest_entry_fee','item_purchase'
             ))::BIGINT unclassified_count
      FROM wallet_rows
    ), marketplace AS (
      SELECT COALESCE(SUM(platform_fee) FILTER (WHERE status<>'refunded' AND created_at>=v_from),0)::BIGINT fee,
             COALESCE(SUM(net_amount) FILTER (WHERE status IN ('pending','available') AND created_at>=v_from),0)::BIGINT seller_liability
      FROM public.seller_earnings
    ), costs AS (
      SELECT COALESCE(SUM(cost_rub) FILTER (WHERE status='completed'),0)::NUMERIC generation_cost,
             COUNT(*) FILTER (WHERE status='completed') completed_generations,
             COUNT(*) FILTER (WHERE status='failed') failed_generations
      FROM public.generation_logs WHERE created_at>=v_from
    )
    SELECT jsonb_build_object(
      'periodDays',v_days,'periodFrom',v_from,'resetAt',v_reset_at,
      'cashInflow',c.cash_inflow,'cashRefunds',c.cash_refunds,'netCashRevenue',c.cash_inflow-c.cash_refunds,
      'topupRevenue',c.cash_inflow,'topupCount',c.topup_count,
      'internalConsumption',w.internal_consumption,'platformRevenue',w.internal_consumption+m.fee,
      'unclassifiedAmount',w.unclassified_amount,'unclassifiedCount',w.unclassified_count,
      'marketplaceFeeRevenue',m.fee,'sellerLiability',m.seller_liability,
      'completedGenerations',co.completed_generations,'failedGenerations',co.failed_generations,
      'paidOperations',w.paid_operations,'actualGenerationCost',co.generation_cost,'addonStats',public.admin_paid_service_metrics(v_from)
    ) FROM cash c CROSS JOIN wallet w CROSS JOIN marketplace m CROSS JOIN costs co
  );
END;
$function$;
