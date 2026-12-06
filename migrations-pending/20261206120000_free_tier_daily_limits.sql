-- «Новичок» получает идеи для песни и релиз-пакеты с дневным лимитом (3 в сутки),
-- платные тарифы — без ограничений. Сутки — календарный день по Москве, как у бустов.
-- Лимиты лежат колонками плана, 0 — без ограничения; меняются в админке без миграции.

ALTER TABLE public.subscription_plans
  ADD COLUMN IF NOT EXISTS can_use_song_ideas BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS song_ideas_daily_limit INTEGER NOT NULL DEFAULT 0
    CHECK (song_ideas_daily_limit >= 0),
  ADD COLUMN IF NOT EXISTS release_packages_daily_limit INTEGER NOT NULL DEFAULT 0
    CHECK (release_packages_daily_limit >= 0);

COMMENT ON COLUMN public.subscription_plans.can_use_song_ideas IS 'Идеи для песни без дневного лимита';
COMMENT ON COLUMN public.subscription_plans.song_ideas_daily_limit IS 'Идей для песни в сутки; 0 — без ограничения';
COMMENT ON COLUMN public.subscription_plans.release_packages_daily_limit IS 'Релиз-пакетов в сутки; 0 — без ограничения';

-- Доступ к идеям переезжает из service_quotas в колонку: клиент читал квоты только
-- как числа и терял булев флаг, а сохранение плана в админке записывал квоты без него.
UPDATE public.subscription_plans
SET can_use_song_ideas = tier_key IN ('creator', 'pro', 'label'),
    song_ideas_daily_limit = CASE WHEN tier_key = 'free' THEN 3 ELSE 0 END,
    release_packages_daily_limit = CASE WHEN tier_key = 'free' THEN 3 ELSE 0 END,
    service_quotas = COALESCE(service_quotas, '{}'::jsonb) - 'song_ideas_access' - 'song_ideas',
    updated_at = now();


-- Действующий план подписки пользователя. Отменённая подписка действует до конца
-- оплаченного периода. Без подписки строки нет — вызывающие берут план «Новичок».
CREATE OR REPLACE FUNCTION public.effective_subscription_plan(p_user_id UUID)
RETURNS SETOF public.subscription_plans
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT sp.*
  FROM public.user_subscriptions us
  JOIN public.subscription_plans sp ON sp.id = us.plan_id
  WHERE us.user_id = p_user_id
    AND us.status IN ('active', 'canceled')
    AND us.current_period_end > now()
  ORDER BY us.created_at DESC
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.effective_subscription_plan(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.effective_subscription_plan(UUID) TO service_role;


-- Дневная квота релиз-пакетов. Считаются собранные сегодня пакеты и незавершённые
-- сборки. Строка в release_packages одна на трек, поэтому пересборка того же трека
-- в тот же день не занимает новое место. Сервисный вызов без сессии разрешён:
-- функцию используют Edge Functions и API.
CREATE OR REPLACE FUNCTION public.release_package_quota(p_user_id UUID, p_track_id UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_plan public.subscription_plans%ROWTYPE;
  v_limit INTEGER := 0;
  v_used INTEGER := 0;
  v_today TEXT[] := '{}';
  v_day_start TIMESTAMPTZ := date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow';
BEGIN
  IF auth.uid() IS NOT NULL AND auth.uid() <> p_user_id AND NOT public.is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  SELECT * INTO v_plan FROM public.effective_subscription_plan(p_user_id);
  IF NOT FOUND THEN
    SELECT * INTO v_plan FROM public.subscription_plans WHERE tier_key = 'free' AND is_active = true LIMIT 1;
  END IF;

  v_limit := COALESCE(v_plan.release_packages_daily_limit, 0);
  IF v_limit <= 0 THEN
    RETURN jsonb_build_object(
      'allowed', true, 'unlimited', true, 'limit', 0, 'used', 0, 'remaining', NULL, 'today_track_ids', '[]'::jsonb
    );
  END IF;

  SELECT count(*), array_agg(DISTINCT p.track_id::text)
    INTO v_used, v_today
  FROM public.release_packages p
  WHERE p.user_id = p_user_id
    AND (
      (p.status = 'completed' AND p.updated_at >= v_day_start)
      OR (p.status = 'processing' AND p.lease_until > now())
    );

  v_today := COALESCE(v_today, '{}');
  RETURN jsonb_build_object(
    'allowed', (p_track_id IS NOT NULL AND p_track_id::text = ANY(v_today)) OR v_used < v_limit,
    'unlimited', false,
    'limit', v_limit,
    'used', v_used,
    'remaining', GREATEST(v_limit - v_used, 0),
    'today_track_ids', to_jsonb(v_today)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.release_package_quota(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_package_quota(UUID, UUID) TO authenticated, service_role;


-- Заявка на сборку проверяет дневную квоту под блокировкой профиля: параллельные
-- сборки разных треков не смогут одновременно занять последнее место.
CREATE OR REPLACE FUNCTION public.begin_release_package(p_user_id uuid, p_track_id uuid, p_promo boolean, p_details jsonb) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  lease uuid := gen_random_uuid();
  current_package public.release_packages%ROWTYPE;
BEGIN
  PERFORM FROM public.profiles WHERE user_id = p_user_id FOR UPDATE;

  PERFORM FROM public.tracks WHERE id = p_track_id AND user_id = p_user_id
    AND status = 'completed' AND audio_url IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'denied'; END IF;

  SELECT * INTO current_package FROM public.release_packages WHERE track_id = p_track_id FOR UPDATE;
  IF current_package.lease_until > now() THEN RETURN 'processing'; END IF;

  -- Бонус на релиз-пакет расходуется независимо от дневной квоты тарифа.
  IF p_promo THEN
    IF NOT public.promo_release_access(p_user_id, p_track_id, true) THEN RETURN 'denied'; END IF;
  ELSIF NOT COALESCE((public.release_package_quota(p_user_id, p_track_id)->>'allowed')::boolean, false) THEN
    RETURN 'quota_exceeded';
  END IF;

  INSERT INTO public.release_packages(track_id, user_id, status, lease_id, lease_until,
    requested_title, requested_performer_name, requested_author_name, requested_genre,
    requested_cover_id, requested_has_lyrics, requested_include_deposit, requested_move_to_my_releases)
  VALUES(p_track_id, p_user_id, 'processing', lease, now() + interval '30 minutes',
    p_details->>'requested_title', p_details->>'requested_performer_name',
    p_details->>'requested_author_name', p_details->>'requested_genre',
    (p_details->>'requested_cover_id')::uuid, (p_details->>'requested_has_lyrics')::boolean,
    (p_details->>'requested_include_deposit')::boolean,
    coalesce((p_details->>'requested_move_to_my_releases')::boolean, false))
  ON CONFLICT (track_id) DO UPDATE SET status = 'processing', lease_id = EXCLUDED.lease_id,
    lease_until = EXCLUDED.lease_until, requested_title = EXCLUDED.requested_title,
    requested_performer_name = EXCLUDED.requested_performer_name, requested_author_name = EXCLUDED.requested_author_name,
    requested_genre = EXCLUDED.requested_genre, requested_cover_id = EXCLUDED.requested_cover_id,
    requested_has_lyrics = EXCLUDED.requested_has_lyrics, requested_include_deposit = EXCLUDED.requested_include_deposit,
    requested_move_to_my_releases = EXCLUDED.requested_move_to_my_releases, error_message = NULL, updated_at = now();
  RETURN lease::text;
END;
$$;


-- Остаток идей: has_access ложен и без права по тарифу, и когда дневной лимит исчерпан.
CREATE OR REPLACE FUNCTION public.song_idea_quota(p_user_id UUID DEFAULT auth.uid())
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_plan public.subscription_plans%ROWTYPE;
  v_enabled BOOLEAN := false;
  v_limit INTEGER := 0;
  v_used INTEGER := 0;
BEGIN
  IF auth.uid() IS NULL OR (auth.uid() <> p_user_id AND NOT public.is_admin(auth.uid())) THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  SELECT is_enabled INTO v_enabled FROM public.song_idea_settings WHERE singleton = true;

  SELECT * INTO v_plan FROM public.effective_subscription_plan(p_user_id);
  IF NOT FOUND THEN
    SELECT * INTO v_plan FROM public.subscription_plans WHERE tier_key = 'free' AND is_active = true LIMIT 1;
  END IF;

  v_limit := COALESCE(v_plan.song_ideas_daily_limit, 0);
  IF v_limit > 0 THEN
    SELECT count(*) INTO v_used FROM public.song_idea_discoveries
    WHERE user_id = p_user_id
      AND found_at >= date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow';
  END IF;

  RETURN jsonb_build_object(
    'enabled', COALESCE(v_enabled, false),
    'has_access', COALESCE(v_plan.can_use_song_ideas, false) OR v_limit > v_used,
    'subscription_name', v_plan.name_ru,
    'limit', v_limit,
    'used', v_used,
    'remaining', CASE WHEN v_limit > 0 THEN GREATEST(v_limit - v_used, 0) ELSE NULL END
  );
END;
$$;


-- Подбор идеи: право по тарифу или дневной лимит. Строка профиля уже заблокирована
-- от повторного запроса — она же не даёт превысить лимит параллельными вызовами.
CREATE OR REPLACE FUNCTION public.find_song_idea(p_query text DEFAULT NULL::text, p_genre text DEFAULT NULL::text, p_mood text DEFAULT NULL::text, p_energy text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_user UUID := auth.uid();
  v_settings public.song_idea_settings%ROWTYPE;
  v_idea public.song_ideas%ROWTYPE;
  v_plan public.subscription_plans%ROWTYPE;
  v_limit INTEGER := 0;
  v_used INTEGER := 0;
  v_bucket SMALLINT := floor(random() * 64)::smallint;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Необходимо войти в систему'; END IF;

  PERFORM 1 FROM public.profiles WHERE user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Профиль пользователя не найден'; END IF;

  SELECT * INTO v_settings FROM public.song_idea_settings WHERE singleton = true;
  IF NOT COALESCE(v_settings.is_enabled, false) THEN
    RAISE EXCEPTION 'Функция временно недоступна';
  END IF;

  SELECT * INTO v_plan FROM public.effective_subscription_plan(v_user);
  IF NOT FOUND THEN
    SELECT * INTO v_plan FROM public.subscription_plans WHERE tier_key = 'free' AND is_active = true LIMIT 1;
  END IF;

  v_limit := COALESCE(v_plan.song_ideas_daily_limit, 0);
  IF NOT COALESCE(v_plan.can_use_song_ideas, false) AND v_limit <= 0 THEN
    RAISE EXCEPTION 'Функция доступна в подходящем тарифе';
  END IF;

  IF v_limit > 0 THEN
    SELECT count(*) INTO v_used FROM public.song_idea_discoveries
    WHERE user_id = v_user
      AND found_at >= date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow';
    IF v_used >= v_limit THEN
      RAISE EXCEPTION 'Дневной лимит идей исчерпан: % в сутки на тарифе «%»', v_limit, COALESCE(v_plan.name_ru, 'Новичок');
    END IF;
  END IF;

  SELECT i.* INTO v_idea
  FROM public.song_ideas i
  WHERE i.is_published
    AND i.discovery_bucket = v_bucket
    AND NOT EXISTS (
      SELECT 1 FROM public.song_idea_discoveries d
      WHERE d.user_id = v_user AND d.idea_id = i.id
    )
  ORDER BY i.sort_order, i.id
  LIMIT 1;

  IF NOT FOUND THEN
    SELECT i.* INTO v_idea
    FROM public.song_ideas i
    WHERE i.is_published
      AND NOT EXISTS (
        SELECT 1 FROM public.song_idea_discoveries d
        WHERE d.user_id = v_user AND d.idea_id = i.id
      )
    ORDER BY i.sort_order, i.id
    LIMIT 1;
  END IF;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false, 'reason', 'no_matching_ideas');
  END IF;

  INSERT INTO public.song_idea_discoveries (user_id, idea_id, charged_amount, used_subscription_quota)
  VALUES (v_user, v_idea.id, 0, false);

  RETURN jsonb_build_object(
    'found', true,
    'idea', to_jsonb(v_idea) - 'search_document',
    'limit', v_limit,
    'remaining', CASE WHEN v_limit > 0 THEN GREATEST(v_limit - v_used - 1, 0) ELSE NULL END
  );
END;
$$;
