CREATE OR REPLACE FUNCTION public.radio_skip_ad_v2(p_ad_id uuid, p_break_id uuid, p_session_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_skip_price INTEGER := 5;
  v_balance INTEGER;
  v_event_id UUID;
BEGIN
  IF v_user_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'unauthorized'); END IF;
  IF char_length(COALESCE(p_session_id, '')) NOT BETWEEN 8 AND 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_session');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.radio_ad_breaks b
    JOIN public.radio_ad_placements p ON p.id = b.ad_id
    WHERE b.id = p_break_id AND b.ad_id = p_ad_id AND b.expires_at > now()
      AND p.is_active AND (p.starts_at IS NULL OR p.starts_at <= now())
      AND (p.ends_at IS NULL OR p.ends_at > now())
  ) THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_or_expired_break'); END IF;

  IF EXISTS (SELECT 1 FROM public.effective_subscription_plan(v_user_id) WHERE ad_free) THEN
    RETURN jsonb_build_object('ok', true, 'charged', 0);
  END IF;

  SELECT COALESCE((rc.value->>'skip_ad_price_rub')::integer,
                  (rc.value->>'skip_price_rub')::integer, 5)
  INTO v_skip_price FROM public.radio_config rc WHERE rc.key = 'advertising';
  v_skip_price := GREATEST(COALESCE(v_skip_price, 5), 0);

  SELECT balance INTO v_balance FROM public.profiles WHERE user_id = v_user_id FOR UPDATE;
  IF v_balance IS NULL OR v_balance < v_skip_price THEN
    RETURN jsonb_build_object('ok', false, 'error', 'insufficient_balance');
  END IF;

  INSERT INTO public.radio_ad_events(ad_id, break_id, session_id, user_id, event_type)
  VALUES (p_ad_id, p_break_id, p_session_id, v_user_id, 'skip')
  ON CONFLICT (break_id, session_id, event_type) DO NOTHING
  RETURNING id INTO v_event_id;
  IF v_event_id IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'already_processed', true, 'charged', 0);
  END IF;

  UPDATE public.profiles SET balance = balance - v_skip_price WHERE user_id = v_user_id;
  UPDATE public.radio_ad_placements SET clicks = COALESCE(clicks, 0) + 1 WHERE id = p_ad_id;
  INSERT INTO public.balance_transactions(
    user_id, amount, type, description, reference_type, reference_id,
    balance_before, balance_after, metadata
  ) VALUES (
    v_user_id, -v_skip_price, 'radio_skip',
    'Пропуск рекламы: ' || v_skip_price || ' ₽', 'radio_ad', p_ad_id,
    v_balance, v_balance - v_skip_price,
    jsonb_build_object('break_id', p_break_id, 'session_id', p_session_id)
  );
  RETURN jsonb_build_object('ok', true, 'charged', v_skip_price, 'balance_after', v_balance - v_skip_price);
END;
$function$;

-- Тарифные карточки отражают действующие условия. Розничная цена
-- дополнительной загрузки для подписчиков не выше цены «Новичка».
UPDATE public.subscription_plans p
SET extra_track_price = LEAST(p.extra_track_price, free.extra_track_price),
    updated_at = now()
FROM public.subscription_plans free
WHERE free.tier_key = 'free' AND free.is_active
  AND p.tier_key IN ('creator', 'pro', 'label')
  AND p.extra_track_price > free.extra_track_price;

WITH revised AS (
  SELECT p.id, COALESCE(jsonb_agg(
    CASE
      WHEN f.text LIKE 'Дополнительные загрузки — %' THEN
        format('Дополнительные загрузки — %s ₽ за трек', p.extra_track_price)
      WHEN f.text = 'Радио: приоритет ×1.5' THEN 'Радио — вес тарифа ×1,5 в рейтинге очереди'
      WHEN f.text = 'Радио: приоритет ×2.5' THEN 'Радио — вес тарифа ×2,5 в рейтинге очереди'
      WHEN f.text = 'БЕЗ РЕКЛАМЫ везде' THEN 'Без рекламы на сайте и в радиоэфире'
      WHEN f.text = 'Детальная аналитика' THEN 'Аналитика в личном кабинете'
      WHEN f.text = 'Расширенная аналитика + экспорт' THEN 'Расширенная аналитика и экспорт в PDF'
      ELSE f.text
    END ORDER BY f.position
  ) FILTER (WHERE f.text NOT IN (
    'Приоритет в конкурсах', 'Максимальный приоритет в конкурсах',
    'Приоритетная модерация (~3 дня)', 'Ускоренная модерация (~24ч)',
    'Экспресс-модерация (~12ч)', 'Приоритетная поддержка',
    'Подача на дистрибуцию (~7 дней)', 'Стартовый баланс 50₽'
  )), '[]'::jsonb) AS features
  FROM public.subscription_plans p
  CROSS JOIN LATERAL jsonb_array_elements_text(p.features) WITH ORDINALITY AS f(text, position)
  WHERE jsonb_typeof(p.features) = 'array'
  GROUP BY p.id
)
UPDATE public.subscription_plans p
SET features = r.features, updated_at = now()
FROM revised r
WHERE p.id = r.id AND p.features IS DISTINCT FROM r.features;
