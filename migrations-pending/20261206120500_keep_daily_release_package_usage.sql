-- Successful packages consume a slot until midnight even if the package is
-- rebuilt, fails on a later attempt or is deleted along with its track.
ALTER TABLE public.release_packages
  ADD COLUMN quota_uses_promo boolean NOT NULL DEFAULT false;

CREATE TABLE public.release_package_daily_usage (
  user_id uuid NOT NULL REFERENCES public.profiles(user_id) ON DELETE CASCADE,
  quota_date date NOT NULL,
  track_id uuid NOT NULL,
  PRIMARY KEY (user_id, quota_date, track_id)
);

ALTER TABLE public.release_package_daily_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.release_package_daily_usage FROM PUBLIC, anon, authenticated;

INSERT INTO public.release_package_daily_usage (user_id, quota_date, track_id)
SELECT p.user_id, (p.updated_at AT TIME ZONE 'Europe/Moscow')::date, p.track_id
FROM public.release_packages p
JOIN public.profiles profile ON profile.user_id = p.user_id
WHERE p.status = 'completed'
  AND p.updated_at >= date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow'
ON CONFLICT DO NOTHING;

CREATE FUNCTION public.record_release_package_daily_usage()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.release_package_daily_usage (user_id, quota_date, track_id)
  VALUES (NEW.user_id, (now() AT TIME ZONE 'Europe/Moscow')::date, NEW.track_id)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.record_release_package_daily_usage() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER record_release_package_daily_usage
AFTER UPDATE OF status ON public.release_packages
FOR EACH ROW
WHEN (OLD.status = 'processing' AND NEW.status = 'completed' AND NOT NEW.quota_uses_promo)
EXECUTE FUNCTION public.record_release_package_daily_usage();

CREATE OR REPLACE FUNCTION public.release_package_quota(p_user_id UUID, p_track_id UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_plan public.subscription_plans%ROWTYPE;
  v_limit INTEGER := 0;
  v_used INTEGER := 0;
  v_today TEXT[] := '{}';
  v_today_moscow DATE := (now() AT TIME ZONE 'Europe/Moscow')::date;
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

  SELECT count(*), array_agg(track_id::text)
    INTO v_used, v_today
  FROM (
    SELECT track_id FROM public.release_package_daily_usage
    WHERE user_id = p_user_id AND quota_date = v_today_moscow
    UNION
    SELECT track_id FROM public.release_packages
    WHERE user_id = p_user_id AND status = 'processing' AND lease_until > now()
      AND NOT quota_uses_promo
  ) reserved_or_used;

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

  INSERT INTO public.release_packages(track_id, user_id, status, lease_id, lease_until, quota_uses_promo,
    requested_title, requested_performer_name, requested_author_name, requested_genre,
    requested_cover_id, requested_has_lyrics, requested_include_deposit, requested_move_to_my_releases)
  VALUES(p_track_id, p_user_id, 'processing', lease, now() + interval '30 minutes', p_promo,
    p_details->>'requested_title', p_details->>'requested_performer_name',
    p_details->>'requested_author_name', p_details->>'requested_genre',
    (p_details->>'requested_cover_id')::uuid, (p_details->>'requested_has_lyrics')::boolean,
    (p_details->>'requested_include_deposit')::boolean,
    coalesce((p_details->>'requested_move_to_my_releases')::boolean, false))
  ON CONFLICT (track_id) DO UPDATE SET status = 'processing', lease_id = EXCLUDED.lease_id,
    lease_until = EXCLUDED.lease_until, quota_uses_promo = EXCLUDED.quota_uses_promo, requested_title = EXCLUDED.requested_title,
    requested_performer_name = EXCLUDED.requested_performer_name, requested_author_name = EXCLUDED.requested_author_name,
    requested_genre = EXCLUDED.requested_genre, requested_cover_id = EXCLUDED.requested_cover_id,
    requested_has_lyrics = EXCLUDED.requested_has_lyrics, requested_include_deposit = EXCLUDED.requested_include_deposit,
    requested_move_to_my_releases = EXCLUDED.requested_move_to_my_releases, error_message = NULL, updated_at = now();
  RETURN lease::text;
END;
$$;
