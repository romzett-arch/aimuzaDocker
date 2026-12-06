-- Переносим включённые загрузки в суточную квоту, сохраняя количества тарифов.
UPDATE public.subscription_plans
SET tracks_free_daily = CASE tier_key
      WHEN 'free' THEN 1
      WHEN 'creator' THEN 10
      WHEN 'pro' THEN 20
      WHEN 'label' THEN 30
    END,
    tracks_free_monthly = 0,
    updated_at = now()
WHERE tier_key IN ('free', 'creator', 'pro', 'label');

-- Карточки строят строку включённых загрузок из колонок тарифа.
UPDATE public.subscription_plans p
SET features = COALESCE((
  SELECT jsonb_agg(f.text ORDER BY f.position)
  FROM jsonb_array_elements_text(p.features) WITH ORDINALITY AS f(text, position)
  WHERE f.text NOT LIKE 'Загрузки треков:%'
), '[]'::jsonb)
WHERE p.tier_key IN ('free', 'creator', 'pro', 'label')
  AND jsonb_typeof(p.features) = 'array';

-- Сервер применяет суточную квоту до расчёта стоимости. После неё по-прежнему
-- можно использовать промокод или купленные загрузки.
CREATE OR REPLACE FUNCTION public.check_track_upload_limit(p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tier JSONB;
  v_daily_count INTEGER;
  v_day_start timestamptz := date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow';
  v_monthly_count INTEGER;
  v_daily_limit INTEGER;
  v_monthly_free INTEGER;
  v_monthly_hard_limit INTEGER;
  v_extra_price INTEGER;
  v_pricing JSONB;
  v_price INTEGER := 0;
  v_is_free_tier BOOLEAN;
  v_nth INTEGER;
  v_item JSONB;
  v_pack_remaining INTEGER := 0;
  v_pack_applied BOOLEAN := false;
  v_fallback_paid_price INTEGER := 0;
BEGIN
  IF NOT public.can_manage_user_payload(p_user_id) THEN
    RETURN jsonb_build_object('can_upload', false, 'price', 0, 'reason', 'unauthorized');
  END IF;

  v_tier := public.get_user_subscription_tier(p_user_id);
  v_is_free_tier := (v_tier->>'tier_key') = 'free';
  v_daily_limit := COALESCE((v_tier->>'tracks_free_daily')::INTEGER, 0);
  v_monthly_free := COALESCE((v_tier->>'tracks_free_monthly')::INTEGER, 0);
  v_monthly_hard_limit := COALESCE((v_tier->>'tracks_monthly_hard_limit')::INTEGER, 0);
  v_extra_price := COALESCE((v_tier->>'extra_track_price')::INTEGER, 0);
  v_pricing := COALESCE(v_tier->'free_track_pricing', '[]'::jsonb);

  SELECT COUNT(*) INTO v_daily_count
  FROM public.user_track_uploads
  WHERE user_id = p_user_id
    AND refunded_at IS NULL
    AND created_at >= v_day_start
    AND created_at < v_day_start + interval '1 day';

  SELECT COUNT(*) INTO v_monthly_count
  FROM public.user_track_uploads
  WHERE user_id = p_user_id
    AND refunded_at IS NULL
    AND upload_date >= date_trunc('month', CURRENT_DATE)::DATE;

  SELECT COALESCE(SUM(GREATEST(tracks_total - tracks_used, 0)), 0) INTO v_pack_remaining
  FROM public.user_track_upload_packs
  WHERE user_id = p_user_id
    AND status = 'active';

  IF jsonb_typeof(v_pricing) = 'array' AND jsonb_array_length(v_pricing) > 0 THEN
    v_fallback_paid_price := COALESCE((v_pricing->(jsonb_array_length(v_pricing) - 1)->>'price')::INTEGER, 0);
  END IF;
  v_fallback_paid_price := COALESCE(NULLIF(v_extra_price, 0), v_fallback_paid_price);

  IF (v_daily_limit > 0 AND v_daily_count >= v_daily_limit)
     OR (v_monthly_hard_limit > 0 AND v_monthly_count >= v_monthly_hard_limit) THEN
    IF v_pack_remaining > 0 THEN
      v_pack_applied := true;
      v_price := 0;
    ELSE
      RETURN jsonb_build_object(
        'can_upload', false,
        'price', v_fallback_paid_price,
        'is_free', false,
        'daily_count', v_daily_count,
        'monthly_count', v_monthly_count,
        'daily_limit', v_daily_limit,
        'monthly_free', v_monthly_free,
        'monthly_hard_limit', v_monthly_hard_limit,
        'reason', 'purchase_required',
        'tier_key', v_tier->>'tier_key',
        'pack_remaining', v_pack_remaining,
        'pack_applied', false
      );
    END IF;
  END IF;

  IF NOT v_pack_applied AND v_is_free_tier AND jsonb_typeof(v_pricing) = 'array' AND jsonb_array_length(v_pricing) > 0 THEN
    IF NOT v_pack_applied THEN
      v_nth := v_daily_count + 1;

      FOR v_item IN SELECT * FROM jsonb_array_elements(v_pricing)
      LOOP
        IF (v_item->>'nth')::INTEGER = v_nth THEN
          v_price := (v_item->>'price')::INTEGER;
          EXIT;
        END IF;
      END LOOP;

      IF v_price = 0 AND v_nth > 1 THEN
        v_price := COALESCE((v_pricing->(jsonb_array_length(v_pricing) - 1)->>'price')::INTEGER, 0);
      END IF;

      IF v_price > 0 THEN
        RETURN jsonb_build_object(
          'can_upload', false,
          'price', v_price,
          'is_free', false,
          'daily_count', v_daily_count,
          'monthly_count', v_monthly_count,
          'daily_limit', v_daily_limit,
          'monthly_free', v_monthly_free,
          'monthly_hard_limit', v_monthly_hard_limit,
          'reason', 'purchase_required',
          'tier_key', v_tier->>'tier_key',
          'pack_remaining', v_pack_remaining,
          'pack_applied', false
        );
      END IF;
    END IF;
  ELSIF NOT v_pack_applied THEN
    IF v_monthly_count >= v_monthly_free AND v_monthly_free > 0 THEN
      IF v_pack_remaining > 0 THEN
        v_pack_applied := true;
        v_price := 0;
      ELSE
        RETURN jsonb_build_object(
          'can_upload', false,
          'price', v_extra_price,
          'is_free', false,
          'daily_count', v_daily_count,
          'monthly_count', v_monthly_count,
          'daily_limit', v_daily_limit,
          'monthly_free', v_monthly_free,
          'monthly_hard_limit', v_monthly_hard_limit,
          'reason', 'purchase_required',
          'tier_key', v_tier->>'tier_key',
          'pack_remaining', v_pack_remaining,
          'pack_applied', false
        );
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'can_upload', true,
    'price', v_price,
    'is_free', v_price = 0,
    'daily_count', v_daily_count,
    'monthly_count', v_monthly_count,
    'daily_limit', v_daily_limit,
    'monthly_free', v_monthly_free,
    'monthly_hard_limit', v_monthly_hard_limit,
    'tier_key', v_tier->>'tier_key',
    'pack_remaining', v_pack_remaining,
    'pack_applied', v_pack_applied
  );
END;
$function$;
