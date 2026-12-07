ALTER TABLE public.feed_posts ADD COLUMN IF NOT EXISTS announcement_url text;
ALTER TABLE public.feed_post_replies ADD COLUMN IF NOT EXISTS moderation_hidden boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.feed_community_admin_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  post_id uuid NOT NULL,
  reply_id uuid,
  action text NOT NULL CHECK (action IN ('publish','schedule','reschedule','cancel_schedule','pin','unpin','hide_reply','restore_reply')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.feed_community_admin_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.feed_community_admin_log FROM PUBLIC, anon, authenticated;

INSERT INTO public.permission_categories(key, name, name_ru, description, icon, sort_order, is_active)
VALUES
  ('community_feed_publish', 'AIMUZA announcements', 'Публикации AIMUZA', 'Публикация, расписание и закрепление записей AIMUZA', 'newspaper', 220, true),
  ('community_feed_moderate', 'Community feed moderation', 'Модерация ленты сообщества', 'Поиск публикаций и модерация записей, ответов и жалоб', 'shield', 221, true)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.feed_staff_allowed(p_key text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.is_super_admin(auth.uid()) OR (
    public.get_user_role(auth.uid()) IN ('admin', 'moderator') AND EXISTS (
      SELECT 1 FROM public.moderator_permissions permission
      JOIN public.permission_categories category ON category.id = permission.category_id
      WHERE permission.user_id = auth.uid() AND category.key = p_key AND category.is_active
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.admin_feed_access()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'publish', coalesce(public.feed_staff_allowed('community_feed_publish'), false),
    'moderate', coalesce(public.feed_staff_allowed('community_feed_moderate'), false),
    'manage', coalesce(public.is_admin(auth.uid()), false)
  );
$$;

CREATE OR REPLACE FUNCTION public.admin_feed_staff(p_search text DEFAULT '', p_offset integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE result jsonb;
BEGIN
  IF NOT coalesce(public.is_admin(auth.uid()), false) THEN RAISE EXCEPTION 'ADMIN_REQUIRED'; END IF;
  SELECT jsonb_agg(to_jsonb(row) ORDER BY row.name, row.id) INTO result FROM (
    SELECT staff.user_id AS id, staff.role, coalesce(profile.display_name, profile.username, staff.user_id::text) AS name,
      (SELECT coalesce(jsonb_object_agg(category.key, category.id), '{}'::jsonb)
        FROM public.permission_categories category WHERE category.is_active AND category.key IN ('community_feed_publish','community_feed_moderate')) AS categories,
      ARRAY(SELECT category.key FROM public.moderator_permissions permission
        JOIN public.permission_categories category ON category.id = permission.category_id
        WHERE permission.user_id = staff.user_id AND category.key IN ('community_feed_publish','community_feed_moderate')) AS granted
    FROM public.user_roles staff LEFT JOIN public.profiles profile ON profile.user_id = staff.user_id
    WHERE (staff.role = 'moderator' OR (staff.role = 'admin' AND public.is_super_admin(auth.uid())))
      AND staff.role = public.get_user_role(staff.user_id)
      AND (p_search = '' OR staff.user_id::text = p_search
        OR strpos(lower(concat_ws(' ', profile.display_name, profile.username)), lower(left(p_search, 200))) > 0)
    ORDER BY name, staff.user_id LIMIT 26 OFFSET greatest(p_offset, 0)
  ) row;
  RETURN coalesce(result, '[]');
END;
$$;

ALTER TABLE public.feed_posts ADD COLUMN IF NOT EXISTS scheduled_at timestamptz;
ALTER TABLE public.feed_posts ADD COLUMN IF NOT EXISTS pinned_until timestamptz;
CREATE INDEX IF NOT EXISTS feed_posts_scheduled_due ON public.feed_posts (scheduled_at, id) WHERE scheduled_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS feed_posts_active_pin ON public.feed_posts (pinned_until) WHERE pinned_until IS NOT NULL AND hidden_at IS NULL;
CREATE INDEX IF NOT EXISTS feed_community_admin_log_post ON public.feed_community_admin_log (post_id, id DESC);
CREATE OR REPLACE FUNCTION public.feed_publish_due()
RETURNS integer LANGUAGE sql SET search_path = '' AS $$
  WITH due AS (
    SELECT id FROM public.feed_posts WHERE scheduled_at <= now()
    ORDER BY scheduled_at, id LIMIT 100 FOR UPDATE SKIP LOCKED
  ), released AS (
    UPDATE public.feed_posts post SET hidden_at = NULL, scheduled_at = NULL, created_at = now()
    FROM due WHERE post.id = due.id RETURNING post.id
  ), audit AS (
    INSERT INTO public.feed_community_admin_log(actor_id, post_id, action)
    SELECT original.actor_id, released.id, 'publish' FROM released
    CROSS JOIN LATERAL (
      SELECT log.actor_id FROM public.feed_community_admin_log log
      WHERE log.post_id = released.id AND log.action IN ('schedule','reschedule')
      ORDER BY log.id DESC LIMIT 1
    ) original RETURNING post_id, actor_id
  ), events AS (
    INSERT INTO public.feed_events(event, subject, event_key, actor)
    SELECT 'publish', post_id, post_id, actor_id FROM audit ON CONFLICT DO NOTHING
  )
  SELECT count(*)::integer FROM released;
$$;

CREATE OR REPLACE FUNCTION public.admin_feed_update_announcement(p_post uuid, p_action text, p_at timestamptz DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  target public.feed_posts;
  log_action text;
BEGIN
  IF NOT coalesce(public.feed_staff_allowed('community_feed_publish'), false) THEN RAISE EXCEPTION 'PUBLISH_PERMISSION_REQUIRED'; END IF;
  SELECT * INTO target FROM public.feed_posts
    WHERE id = p_post AND author_id = '00000000-0000-0000-0000-000000000000' AND NOT author_deleted FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POST_UNAVAILABLE'; END IF;
  IF p_at IS NOT NULL AND (NOT isfinite(p_at) OR p_at <= now()) THEN RAISE EXCEPTION 'DATE_MUST_BE_FUTURE'; END IF;

  CASE p_action
    WHEN 'schedule' THEN
      IF target.scheduled_at IS NULL OR p_at IS NULL THEN RAISE EXCEPTION 'INVALID_SCHEDULE'; END IF;
      IF target.pinned_until <= p_at THEN RAISE EXCEPTION 'PIN_MUST_FOLLOW_PUBLICATION'; END IF;
      UPDATE public.feed_posts SET scheduled_at = p_at WHERE id = p_post;
      log_action := 'reschedule';
    WHEN 'cancel_schedule' THEN
      IF target.scheduled_at IS NULL THEN RAISE EXCEPTION 'INVALID_SCHEDULE'; END IF;
      UPDATE public.feed_posts SET scheduled_at = NULL, author_deleted = true, pinned_until = NULL WHERE id = p_post;
      log_action := 'cancel_schedule';
    WHEN 'pin' THEN
      IF target.hidden_at IS NOT NULL AND target.scheduled_at IS NULL AND p_at IS NOT NULL
      THEN RAISE EXCEPTION 'POST_UNAVAILABLE'; END IF;
      IF p_at <= target.scheduled_at THEN RAISE EXCEPTION 'PIN_MUST_FOLLOW_PUBLICATION'; END IF;
      UPDATE public.feed_posts SET pinned_until = p_at WHERE id = p_post;
      log_action := CASE WHEN p_at IS NULL THEN 'unpin' ELSE 'pin' END;
    ELSE RAISE EXCEPTION 'INVALID_DECISION';
  END CASE;
  INSERT INTO public.feed_community_admin_log(actor_id, post_id, action) VALUES (auth.uid(), p_post, log_action);
END;
$$;

REVOKE ALL ON FUNCTION public.feed_staff_allowed(text), public.feed_publish_due(),
  public.admin_feed_access(), public.admin_feed_staff(text,integer),
  public.admin_feed_update_announcement(uuid,text,timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_feed_access(), public.admin_feed_staff(text,integer),
  public.admin_feed_update_announcement(uuid,text,timestamptz) TO authenticated;

CREATE OR REPLACE FUNCTION public.feed_read_image(p_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('mime', image.mime, 'data', replace(encode(image.content,'base64'), chr(10), ''))
  FROM public.feed_images image JOIN public.feed_posts post ON post.id = image.post_id
  WHERE image.id = p_id AND (
    post.hidden_at IS NULL
    OR (post.scheduled_at IS NULL AND public.feed_staff_allowed('community_feed_moderate'))
    OR (post.author_id = '00000000-0000-0000-0000-000000000000'
      AND public.feed_staff_allowed('community_feed_publish'))
  );
$$;


CREATE OR REPLACE FUNCTION public.admin_feed_publish(p_id uuid, p_body text, p_details jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor uuid := auth.uid();
  system_author constant uuid := '00000000-0000-0000-0000-000000000000';
  headline text := nullif(btrim(p_details->>'headline'), '');
  link text := nullif(btrim(p_details->>'announcement_url'), '');
  images jsonb := coalesce(p_details->'images', '[]');
  tags text[];
  scheduled timestamptz := nullif(p_details->>'scheduled_at', '')::timestamptz;
  pin timestamptz := nullif(p_details->>'pinned_until', '')::timestamptz;
  image record;
BEGIN
  IF NOT coalesce(public.feed_staff_allowed('community_feed_publish'), false) THEN RAISE EXCEPTION 'PUBLISH_PERMISSION_REQUIRED'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_id::text, 70));
  IF EXISTS (SELECT 1 FROM public.feed_community_admin_log WHERE post_id = p_id AND actor_id = actor AND action IN ('publish','schedule'))
  THEN RETURN p_id; END IF;
  IF p_body IS NULL OR char_length(btrim(p_body)) NOT BETWEEN 1 AND 2000
  THEN RAISE EXCEPTION 'INVALID_POST_TEXT'; END IF;
  IF char_length(headline) > 120 OR (link IS NOT NULL AND (
    headline IS NULL OR char_length(link) > 1000 OR link ~ '[[:space:][:cntrl:]]' OR strpos(link, chr(92)) > 0
    OR link !~ '^(https://[a-zA-Z0-9][^/@?#]*([/?#]|$)|/([^/]|$))'
  )) OR jsonb_typeof(images) <> 'array' OR jsonb_array_length(images) > 4
  THEN RAISE EXCEPTION 'INVALID_POST_DETAILS'; END IF;
  SELECT coalesce(array_agg(DISTINCT btrim(value)), '{}') INTO tags
  FROM jsonb_array_elements_text(coalesce(p_details->'tags', '[]')) item(value) WHERE btrim(value) <> '';
  IF cardinality(tags) > 3 OR EXISTS (SELECT 1 FROM unnest(tags) tag WHERE char_length(tag) > 32)
  THEN RAISE EXCEPTION 'INVALID_TAGS'; END IF;

  IF (scheduled IS NOT NULL AND (NOT isfinite(scheduled) OR scheduled <= now()))
    OR (pin IS NOT NULL AND (NOT isfinite(pin) OR pin <= coalesce(scheduled, now())))
  THEN RAISE EXCEPTION 'INVALID_SCHEDULE'; END IF;
  INSERT INTO public.feed_posts(id, author_id, body, kind, headline, tags, announcement_url, scheduled_at, pinned_until, hidden_at)
    VALUES (p_id, system_author, btrim(p_body), 'news', headline, tags, link, scheduled, pin,
      CASE WHEN scheduled IS NOT NULL THEN now() END);
  FOR image IN SELECT value, ordinality FROM jsonb_array_elements(images) WITH ORDINALITY LOOP
    UPDATE public.feed_images SET post_id = p_id, author_id = system_author, position = image.ordinality, alt = coalesce(image.value->>'alt', '')
      WHERE id = (image.value->>'id')::uuid AND author_id = actor AND post_id IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'IMAGE_UNAVAILABLE'; END IF;
  END LOOP;
  INSERT INTO public.feed_community_admin_log(actor_id, post_id, action) VALUES (actor, p_id, CASE WHEN scheduled IS NULL THEN 'publish' ELSE 'schedule' END);
  IF scheduled IS NULL THEN
    INSERT INTO public.feed_events(event, subject, event_key, actor) VALUES ('publish', p_id, p_id, actor)
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN p_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_feed_browse(p_view text, p_search text DEFAULT '', p_offset integer DEFAULT 0, p_post uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  result jsonb;
  needle text := lower(left(btrim(coalesce(p_search, '')), 200));
BEGIN
  IF p_view = 'announcements' THEN
    IF NOT coalesce(public.feed_staff_allowed('community_feed_publish'), false) THEN RAISE EXCEPTION 'PUBLISH_PERMISSION_REQUIRED'; END IF;
  ELSIF NOT coalesce(public.feed_staff_allowed('community_feed_moderate'), false) THEN
    RAISE EXCEPTION 'MODERATION_PERMISSION_REQUIRED';
  END IF;
  IF p_view = 'posts' AND needle = '' THEN RETURN '[]'; END IF;
  IF p_view IN ('posts', 'announcements') THEN
    SELECT jsonb_agg(to_jsonb(row) ORDER BY row.created_at DESC, row.id DESC) INTO result FROM (
      SELECT post.id, post.author_id, post.body, post.headline, post.created_at, post.hidden_at IS NOT NULL AS hidden,
        post.moderation_hidden, post.author_deleted, post.scheduled_at, post.pinned_until, coalesce(profile.display_name, profile.username, 'Автор') AS author_name,
        public.feed_public_post_details(post) AS details
      FROM public.feed_posts post LEFT JOIN public.profiles profile ON profile.user_id = post.author_id
      WHERE (CASE WHEN p_view = 'announcements' THEN post.author_id = '00000000-0000-0000-0000-000000000000' AND NOT post.author_deleted ELSE post.scheduled_at IS NULL END)
        AND (needle = '' OR post.id::text = needle OR post.author_id::text = needle
        OR strpos(lower(concat_ws(' ', post.body, post.headline, profile.display_name, profile.username, array_to_string(post.tags, ' '))), needle) > 0)
      ORDER BY post.created_at DESC, post.id DESC LIMIT 26 OFFSET greatest(p_offset, 0)
    ) row;
  ELSIF p_view = 'replies' THEN
    SELECT jsonb_agg(to_jsonb(row) ORDER BY row.created_at DESC, row.id DESC) INTO result FROM (
      SELECT reply.id, reply.post_id, reply.author_id, reply.body, reply.created_at, reply.moderation_hidden AS hidden,
        coalesce(profile.display_name, profile.username, 'Автор') AS author_name
      FROM public.feed_post_replies reply LEFT JOIN public.profiles profile ON profile.user_id = reply.author_id
      WHERE (p_post IS NULL OR reply.post_id = p_post) AND (
        needle = '' OR reply.id::text = needle OR reply.post_id::text = needle OR reply.author_id::text = needle
        OR strpos(lower(concat_ws(' ', reply.body, profile.display_name, profile.username)), needle) > 0)
      ORDER BY reply.created_at DESC, reply.id DESC LIMIT 26 OFFSET greatest(p_offset, 0)
    ) row;
  ELSIF p_view = 'history' THEN
    SELECT jsonb_agg(to_jsonb(row) ORDER BY row.created_at DESC, row.id DESC) INTO result FROM (
      SELECT log.*, coalesce(profile.display_name, profile.username, 'Администратор') AS author_name
      FROM public.feed_community_admin_log log LEFT JOIN public.profiles profile ON profile.user_id = log.actor_id
      ORDER BY log.created_at DESC, log.id DESC LIMIT 26 OFFSET greatest(p_offset, 0)
    ) row;
  ELSE
    RAISE EXCEPTION 'INVALID_VIEW';
  END IF;
  RETURN coalesce(result, '[]');
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_feed_moderate_reply(p_reply uuid, p_hide boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE target_post uuid;
BEGIN
  IF NOT coalesce(public.feed_staff_allowed('community_feed_moderate'), false) THEN RAISE EXCEPTION 'MODERATION_PERMISSION_REQUIRED'; END IF;
  IF p_hide IS NULL THEN RAISE EXCEPTION 'INVALID_DECISION'; END IF;
  UPDATE public.feed_post_replies SET moderation_hidden = p_hide
    WHERE id = p_reply AND moderation_hidden <> p_hide RETURNING post_id INTO target_post;
  IF FOUND THEN
    INSERT INTO public.feed_community_admin_log(actor_id, post_id, reply_id, action)
      VALUES (auth.uid(), target_post, p_reply, CASE WHEN p_hide THEN 'hide_reply' ELSE 'restore_reply' END);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_feed_review(p_view text, p_offset integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE result jsonb;
BEGIN
  IF NOT coalesce(public.feed_staff_allowed('community_feed_moderate'), false) THEN RAISE EXCEPTION 'MODERATION_PERMISSION_REQUIRED'; END IF;
  IF p_view = 'history' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(row) ORDER BY row.created_at DESC, row.id DESC), '[]') INTO result
    FROM (SELECT log.id, log.post_id, log.decision, log.created_at, log.moderator_id
      FROM public.feed_moderation_log log ORDER BY log.created_at DESC, log.id DESC
      LIMIT 25 OFFSET greatest(p_offset, 0)) row;
  ELSE
    SELECT coalesce(jsonb_agg(to_jsonb(row) ORDER BY row.created_at, row.id), '[]') INTO result FROM (
      SELECT post.id, post.author_id, post.body, post.created_at, post.moderation_hidden AS hidden,
        public.feed_public_post_details(post) AS details,
        ARRAY(SELECT report.reason FROM public.feed_reports report WHERE report.post_id = post.id AND report.resolved_at IS NULL ORDER BY report.created_at) AS reasons
      FROM public.feed_posts post
      WHERE NOT post.author_deleted AND (CASE WHEN p_view = 'hidden' THEN post.moderation_hidden ELSE
        post.hidden_at IS NULL AND EXISTS (SELECT 1 FROM public.feed_reports report WHERE report.post_id = post.id AND report.resolved_at IS NULL)
      END)
      ORDER BY post.created_at, post.id LIMIT 25 OFFSET greatest(p_offset, 0)) row;
  END IF;
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_feed_moderate(p_post uuid, p_decision text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE post public.feed_posts;
BEGIN
  IF NOT coalesce(public.feed_staff_allowed('community_feed_moderate'), false) THEN RAISE EXCEPTION 'MODERATION_PERMISSION_REQUIRED'; END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('keep','hide','restore') THEN RAISE EXCEPTION 'INVALID_DECISION'; END IF;
  SELECT * INTO post FROM public.feed_posts WHERE id = p_post FOR UPDATE;
  IF NOT FOUND OR post.author_deleted OR (post.hidden_at IS NOT NULL AND NOT post.moderation_hidden)
  THEN RAISE EXCEPTION 'POST_UNAVAILABLE'; END IF;
  IF p_decision = 'hide' AND NOT post.moderation_hidden THEN
    UPDATE public.feed_posts SET hidden_at = now(), moderation_hidden = true WHERE id = p_post;
    INSERT INTO public.notifications(user_id, actor_id, type, title, target_type, target_id)
      VALUES (post.author_id, auth.uid(), 'system', 'Ваша публикация скрыта модератором', 'feed_post', p_post);
    INSERT INTO public.feed_events(event, subject, event_key, actor) VALUES ('hide', p_post, gen_random_uuid(), auth.uid());
  ELSIF p_decision = 'restore' AND post.moderation_hidden THEN
    UPDATE public.feed_posts SET hidden_at = NULL, moderation_hidden = false WHERE id = p_post;
  ELSIF p_decision <> 'keep' THEN RETURN;
  END IF;
  UPDATE public.feed_reports SET resolved_at = now() WHERE post_id = p_post AND resolved_at IS NULL;
  IF p_decision = 'keep' AND NOT FOUND THEN RETURN; END IF;
  INSERT INTO public.feed_moderation_log(post_id, moderator_id, decision)
    VALUES (p_post, auth.uid(), p_decision);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_feed_analytics(p_days integer DEFAULT 14)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE since timestamptz := now() - make_interval(days => least(90, greatest(1, p_days)));
BEGIN
  IF NOT coalesce(public.feed_staff_allowed('community_feed_moderate'), false) THEN RAISE EXCEPTION 'MODERATION_PERMISSION_REQUIRED'; END IF;
  RETURN (
    WITH events AS (
      SELECT event.*, CASE WHEN event.actor IS NULL THEN 'guest'
        WHEN event.created_at < account.created_at + interval '7 days' THEN 'new' ELSE 'established' END AS account_age
      FROM public.feed_events event LEFT JOIN auth.users account ON account.id = event.actor WHERE event.created_at >= since
    ), segments AS (
      SELECT event, stream, device, account_age, count(*) AS total FROM events GROUP BY 1,2,3,4
    ), visitors AS (
      SELECT DISTINCT actor FROM events WHERE event = 'impression' AND actor IS NOT NULL AND created_at >= now() - interval '7 days'
    ), first_visits AS (
      SELECT actor, min((created_at AT TIME ZONE 'UTC')::date) AS first_day
      FROM public.feed_events WHERE event = 'impression' AND actor IS NOT NULL GROUP BY actor
    ), return_cohort AS (
      SELECT visitor.actor, EXISTS (
        SELECT 1 FROM public.feed_events event WHERE event.event = 'impression' AND event.actor = visitor.actor
          AND event.created_at >= ((visitor.first_day + 7)::timestamp AT TIME ZONE 'UTC')
          AND event.created_at < ((visitor.first_day + 8)::timestamp AT TIME ZONE 'UTC')
      ) AS returned
      FROM first_visits visitor
      WHERE visitor.first_day >= (since AT TIME ZONE 'UTC')::date
        AND visitor.first_day < (now() AT TIME ZONE 'UTC')::date - 7
    ), answered AS (
      SELECT post.id, EXISTS (SELECT 1 FROM public.feed_post_replies reply WHERE reply.post_id = post.id
        AND reply.author_id <> post.author_id AND reply.created_at <= post.created_at + interval '48 hours') AS has_answer
      FROM public.feed_posts post WHERE post.kind IN ('feedback','collaboration') AND post.hidden_at IS NULL
        AND post.created_at BETWEEN since AND now() - interval '48 hours'
    )
    SELECT jsonb_build_object(
      'segments', (SELECT coalesce(jsonb_agg(to_jsonb(segments) ORDER BY event, stream, device, account_age), '[]') FROM segments),
      'weekly_visitors', (SELECT count(*) FROM visitors),
      'weekly_engaged', (SELECT count(*) FROM visitors v WHERE EXISTS (SELECT 1 FROM events e WHERE e.actor = v.actor
        AND e.created_at >= now() - interval '7 days' AND e.event IN ('reply','save','follow','publish'))),
      'return_cohort', (SELECT count(*) FROM return_cohort),
      'returned_on_day_7', (SELECT count(*) FROM return_cohort WHERE returned),
      'requests', (SELECT count(*) FROM answered),
      'answered', (SELECT count(*) FROM answered WHERE has_answer)
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.feed_public_post_details(p_post public.feed_posts)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'kind', p_post.kind, 'announcement_url', p_post.announcement_url, 'pinned_until', CASE WHEN p_post.pinned_until > now() THEN p_post.pinned_until END, 'release_announcement', p_post.is_release_announcement,
    'release_track', CASE WHEN p_post.is_release_announcement THEN
      public.feed_stream_preview('track', p_post.track_id, NULL, 'fresh', NULL)->'preview' END, 'headline', p_post.headline, 'genre_id', p_post.genre_id,
    'genre', (SELECT name_ru FROM public.genres WHERE id = p_post.genre_id),
    'collaboration_role', p_post.collaboration_role, 'closed_at', p_post.closed_at, 'tags', p_post.tags,
    'images', coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, 'alt', alt) ORDER BY position)
      FROM public.feed_images WHERE post_id = p_post.id), '[]'::jsonb),
    'track', (SELECT jsonb_build_object('id', track.id, 'title', track.title, 'audio_url', track.audio_url,
      'cover_url', track.cover_url, 'duration', track.duration, 'cue_seconds', p_post.cue_seconds)
      FROM public.tracks track WHERE track.id = p_post.track_id AND track.is_public IS TRUE
      AND track.status = 'completed' AND track.moderation_status IS DISTINCT FROM 'rejected' AND track.audio_url IS NOT NULL)
  );
$$;

CREATE OR REPLACE FUNCTION public.feed_stream_entries(p_stream text, p_format text, p_genre uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH tracks AS (
    SELECT 'track' AS kind, track.id, track.created_at AS sort_at,
      CASE WHEN p_stream = 'following' THEN 'following' ELSE 'fresh' END AS reason,
      extract(epoch FROM track.created_at) AS rank
    FROM public.tracks track
    WHERE p_stream IN ('fresh', 'following') AND p_format IN ('all', 'track')
      AND public.feed_track_visible(track) AND (p_genre IS NULL OR track.genre_id = p_genre)
      AND public.feed_stream_author_visible(track.user_id, track.id)
      AND (p_stream = 'fresh' OR EXISTS (SELECT 1 FROM public.user_follows f
        WHERE f.follower_id = auth.uid() AND f.following_id = track.user_id))
    UNION ALL
    SELECT 'track', track.id, track.created_at, smart.recommendation_reason,
      CASE WHEN p_stream IN ('main', 'trending') THEN 1000.0 - smart.ordinality * 3 ELSE 1000.0 - smart.ordinality END
    FROM (SELECT p_stream AS stream WHERE p_stream IN ('main', 'trending', 'deep') AND p_format IN ('all', 'track')) mode
    CROSS JOIN LATERAL public.get_smart_feed_v3(auth.uid(), mode.stream, p_genre, 0, 500) WITH ORDINALITY smart
    JOIN public.tracks track ON track.id = smart.id
    WHERE public.feed_track_visible(track) AND public.feed_stream_author_visible(track.user_id, track.id)
  ), post_activity AS (
    SELECT post_id, count(DISTINCT actor) AS participants FROM (
      SELECT post_id, author_id AS actor FROM public.feed_post_replies WHERE NOT moderation_hidden AND p_stream = 'trending' AND created_at >= now() - interval '24 hours'
      UNION ALL
      SELECT post_id, user_id FROM public.feed_post_bookmarks WHERE p_stream = 'trending' AND created_at >= now() - interval '24 hours'
    ) activity JOIN public.feed_posts post ON post.id = activity.post_id AND post.author_id <> activity.actor
    GROUP BY post_id
  ), forum_activity AS (
    SELECT reply.topic_id, count(DISTINCT reply.user_id) AS participants
    FROM public.forum_posts reply JOIN public.forum_topics topic ON topic.id = reply.topic_id
    WHERE p_stream = 'trending' AND reply.created_at >= now() - interval '24 hours'
      AND NOT coalesce(reply.is_hidden, false) AND reply.user_id <> topic.user_id
    GROUP BY reply.topic_id
  ), posts AS (
    SELECT post.id, activity.participants, post.pinned_until, CASE WHEN post.is_release_announcement THEN attachment.id END AS announced_track,
      CASE WHEN p_stream = 'saved' THEN bookmark.created_at ELSE post.created_at END AS sort_at,
      CASE p_stream WHEN 'following' THEN 'following' WHEN 'saved' THEN 'saved'
        WHEN 'trending' THEN 'trending' ELSE 'fresh' END AS reason
    FROM public.feed_posts post
    LEFT JOIN public.feed_post_bookmarks bookmark ON bookmark.post_id = post.id AND bookmark.user_id = auth.uid()
    LEFT JOIN public.tracks attachment ON attachment.id = post.track_id AND public.feed_track_visible(attachment)
    LEFT JOIN post_activity activity ON activity.post_id = post.id
    WHERE post.hidden_at IS NULL AND public.feed_stream_author_visible(post.author_id)
      AND p_format IN ('all', 'post', post.kind)
      AND (p_genre IS NULL OR post.genre_id = p_genre OR attachment.genre_id = p_genre)
      AND (p_stream IN ('main','fresh') OR (p_stream = 'saved' AND bookmark.post_id IS NOT NULL)
        OR (p_stream = 'trending' AND activity.participants > 0)
        OR (p_stream = 'following' AND EXISTS (SELECT 1 FROM public.user_follows f
          WHERE f.follower_id = auth.uid() AND f.following_id = post.author_id)))
      AND (p_stream <> 'main' OR post.kind <> 'collaboration' OR post.closed_at IS NULL)
  ), topics AS (
    SELECT topic.id, topic.created_at, topic.last_post_at, activity.participants,
      CASE WHEN p_stream = 'following' THEN 'following' ELSE 'discussion' END AS reason
    FROM public.forum_topics topic JOIN public.forum_categories category ON category.id = topic.category_id
    LEFT JOIN forum_activity activity ON activity.topic_id = topic.id
    WHERE p_stream IN ('main', 'fresh', 'following', 'trending') AND p_format IN ('all', 'forum') AND p_genre IS NULL
      AND public.feed_topic_visible(topic, category) AND public.feed_stream_author_visible(topic.user_id)
      AND (p_stream <> 'trending' OR activity.participants > 0)
      AND (p_stream <> 'main' OR coalesce(topic.last_post_at, topic.created_at) >= now() - interval '30 days')
      AND (p_stream <> 'following' OR EXISTS (SELECT 1 FROM public.user_follows f
        WHERE f.follower_id = auth.uid() AND f.following_id = topic.user_id))
  ), combined AS (
    SELECT CASE WHEN announcement.id IS NULL THEN 'track' ELSE 'post' END AS kind,
      coalesce(announcement.id, tracks.id) AS id, coalesce(announcement.sort_at, tracks.sort_at) AS sort_at,
      coalesce(announcement.reason, tracks.reason) AS reason,
      CASE WHEN announcement.id IS NOT NULL AND p_stream IN ('fresh', 'following')
        THEN extract(epoch FROM announcement.sort_at) ELSE tracks.rank END AS rank
    FROM tracks LEFT JOIN posts announcement ON announcement.announced_track = tracks.id
    UNION ALL
    SELECT 'post', id, sort_at, reason, CASE WHEN p_stream IN ('main', 'fresh') AND pinned_until > now()
      THEN 1e15 + extract(epoch FROM pinned_until) WHEN p_stream IN ('main', 'trending')
      THEN 999 - row_number() OVER (ORDER BY participants DESC NULLS LAST, sort_at DESC, id DESC) * 3 ELSE extract(epoch FROM sort_at) END
    FROM posts
    UNION ALL
    SELECT 'forum', id, created_at, reason, CASE WHEN p_stream IN ('main', 'trending')
      THEN 998 - row_number() OVER (ORDER BY participants DESC NULLS LAST, coalesce(last_post_at, created_at) DESC, id DESC) * 3
      ELSE extract(epoch FROM created_at) END
    FROM topics
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('type', kind, 'id', id, 'reason', reason)
    ORDER BY rank DESC, sort_at DESC, kind, id DESC), '[]'::jsonb)
  FROM (
    SELECT * FROM (SELECT DISTINCT ON (kind, id) * FROM combined ORDER BY kind, id, rank DESC, sort_at DESC) unique_entries
    ORDER BY rank DESC, sort_at DESC, kind, id DESC LIMIT 500
  ) ordered;
$$;

CREATE OR REPLACE FUNCTION public.feed_read_posts(p_stream text, p_id uuid DEFAULT NULL, p_before timestamptz DEFAULT NULL, p_before_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(result) ORDER BY sort_at DESC, id DESC), '[]'::jsonb)
  FROM (
    SELECT post.id, post.author_id, post.body, post.created_at, public.feed_public_post_details(post) AS details, public.feed_post_reaction(post.id) AS reaction, public.feed_mention_links(post.id,post.id) AS mentions,
      CASE WHEN p_stream = 'saved' THEN bookmark.created_at WHEN p_stream IN ('main', 'fresh') AND post.pinned_until > now() THEN post.pinned_until ELSE post.created_at END AS sort_at,
      coalesce(profile.display_name, profile.username, 'Автор') AS author_name,
      profile.avatar_url,
      bookmark.post_id IS NOT NULL AS saved,
      (SELECT count(*) FROM public.feed_post_replies reply WHERE reply.post_id = post.id AND NOT reply.moderation_hidden) AS reply_count
    FROM public.feed_posts post
    LEFT JOIN public.profiles profile ON profile.user_id = post.author_id
    LEFT JOIN public.feed_post_bookmarks bookmark ON bookmark.post_id = post.id AND bookmark.user_id = auth.uid()
    WHERE post.hidden_at IS NULL
      AND (p_id IS NULL OR post.id = p_id)
      AND (p_id IS NOT NULL OR p_stream IN ('main', 'fresh')
        OR (p_stream = 'saved' AND bookmark.post_id IS NOT NULL)
        OR (p_stream = 'following' AND EXISTS (
          SELECT 1 FROM public.user_follows follow WHERE follow.follower_id = auth.uid() AND follow.following_id = post.author_id
        )))
      AND (p_before IS NULL OR (
        CASE WHEN p_stream = 'saved' THEN bookmark.created_at WHEN p_stream IN ('main', 'fresh') AND post.pinned_until > now() THEN post.pinned_until ELSE post.created_at END, post.id
      ) < (p_before, p_before_id))
    ORDER BY sort_at DESC, post.id DESC
    LIMIT 20
  ) result;
$$;

CREATE OR REPLACE FUNCTION public.feed_read_stream(
  p_stream text, p_format text DEFAULT 'all', p_genre uuid DEFAULT NULL,
  p_cursor text DEFAULT NULL, p_limit integer DEFAULT 20
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  snapshot public.feed_stream_snapshots;
  cursor_data text;
  position integer := 0;
  page_size integer := least(20, greatest(1, coalesce(p_limit, 20)));
  items jsonb;
  last_position integer;
  more boolean;
BEGIN
  IF p_stream IS NULL OR p_stream NOT IN ('main','fresh','following','trending','deep','saved')
    OR p_format IS NULL OR p_format NOT IN ('all','track','post','news','feedback','collaboration','forum')
  THEN RAISE EXCEPTION 'INVALID_FEED_FILTER'; END IF;
  IF p_cursor IS NULL THEN
    DELETE FROM public.feed_stream_snapshots WHERE id IN (
      SELECT id FROM public.feed_stream_snapshots WHERE expires_at <= now() ORDER BY expires_at LIMIT 250 FOR UPDATE SKIP LOCKED
    );
    INSERT INTO public.feed_stream_snapshots(viewer, stream, format, genre, entries, expires_at)
    VALUES (auth.uid(), p_stream, p_format, p_genre, public.feed_stream_entries(p_stream, p_format, p_genre),
      least(now() + interval '20 minutes', CASE WHEN p_stream IN ('main','fresh') THEN (
        SELECT min(pinned_until) FROM public.feed_posts WHERE hidden_at IS NULL AND pinned_until > now()
      ) END))
    RETURNING * INTO snapshot;
  ELSE
    IF length(p_cursor) > 100 THEN RAISE EXCEPTION 'FEED_CURSOR_EXPIRED'; END IF;
    BEGIN
      cursor_data := convert_from(decode(p_cursor, 'base64'), 'UTF8');
      IF cursor_data !~ '^[0-9a-f-]{36}:[0-9]{1,3}$' THEN RAISE EXCEPTION 'FEED_CURSOR_EXPIRED'; END IF;
      position := split_part(cursor_data, ':', 2)::integer;
      SELECT * INTO snapshot FROM public.feed_stream_snapshots
      WHERE id = split_part(cursor_data, ':', 1)::uuid AND expires_at > now() AND viewer IS NOT DISTINCT FROM auth.uid()
        AND stream = p_stream AND format = p_format AND genre IS NOT DISTINCT FROM p_genre;
      IF NOT FOUND OR (position > 0 AND position >= jsonb_array_length(snapshot.entries))
      THEN RAISE EXCEPTION 'FEED_CURSOR_EXPIRED'; END IF;
    EXCEPTION WHEN data_exception THEN RAISE EXCEPTION 'FEED_CURSOR_EXPIRED';
    END;
  END IF;
  WITH visible AS MATERIALIZED (
    SELECT entry.ordinality, item.value FROM jsonb_array_elements(snapshot.entries) WITH ORDINALITY entry
    CROSS JOIN LATERAL (SELECT public.feed_stream_preview(entry.value->>'type', (entry.value->>'id')::uuid,
      entry.value->>'reason', p_stream, p_genre) AS value OFFSET 0) item
    WHERE entry.ordinality > position AND item.value IS NOT NULL
      AND (p_format = 'all' OR item.value->>'type' = p_format OR item.value->>'format' = p_format)
    ORDER BY entry.ordinality LIMIT page_size + 1
  ), numbered AS (
    SELECT *, row_number() OVER (ORDER BY ordinality) AS number FROM visible
  )
  SELECT coalesce(jsonb_agg(value ORDER BY ordinality) FILTER (WHERE number <= page_size), '[]'::jsonb),
    max(ordinality) FILTER (WHERE number <= page_size), count(*) > page_size
  INTO items, last_position, more FROM numbered;
  RETURN jsonb_build_object('items', items,
    'startCursor', encode(convert_to(snapshot.id::text || ':0', 'UTF8'), 'base64'),
    'nextCursor', CASE WHEN more THEN encode(convert_to(snapshot.id::text || ':' || last_position, 'UTF8'), 'base64') END);
END;
$$;

CREATE OR REPLACE FUNCTION public.feed_stream_preview(p_type text, p_id uuid, p_reason text, p_stream text, p_genre uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE preview jsonb; format text; actions text[]; author uuid;
BEGIN
  CASE p_type
  WHEN 'track' THEN
    SELECT jsonb_build_object(
      'id', t.id, 'title', t.title, 'description', t.description, 'audio_url', t.audio_url, 'cover_url', t.cover_url,
      'duration', t.duration, 'user_id', t.user_id, 'genre_id', t.genre_id, 'is_public', true,
      'likes_count', t.likes_count, 'plays_count', t.plays_count,
      'comments_count', (SELECT count(*) FROM public.track_comments WHERE track_id = t.id),
      'shares_count', t.shares_count, 'saves_count', (SELECT count(*) FROM public.playlist_tracks WHERE track_id = t.id),
      'status', t.status, 'created_at', t.created_at,
      'profile', jsonb_build_object('username', p.username, 'display_name', p.display_name, 'avatar_url', p.avatar_url),
      'genre', CASE WHEN g.id IS NOT NULL THEN jsonb_build_object('id', g.id, 'name_ru', g.name_ru) END,
      'author_tier', coalesce(stats.tier, 'newcomer'), 'author_tier_icon', tier.icon, 'author_tier_color', tier.color,
      'author_verified', coalesce(p.is_verified, false), 'feed_score', coalesce(score.final_score, 0),
      'feed_velocity', coalesce(score.velocity_24h, 0), 'quality_score', coalesce(quality.quality_score, 5),
      'author_sub_tier', plan.tier_key, 'author_sub_badge', plan.badge_emoji,
      'is_boosted', promotion.expires_at IS NOT NULL, 'boost_expires_at', promotion.expires_at,
      'recommendation_reason', p_reason
    ), t.user_id INTO preview, author
    FROM public.tracks t LEFT JOIN public.profiles p ON p.user_id = t.user_id
    LEFT JOIN public.genres g ON g.id = t.genre_id
    LEFT JOIN public.forum_user_stats stats ON stats.user_id = t.user_id
    LEFT JOIN public.reputation_tiers tier ON tier.key = coalesce(stats.tier, 'newcomer')
    LEFT JOIN public.track_feed_scores score ON score.track_id = t.id
    LEFT JOIN public.track_quality_scores quality ON quality.track_id = t.id
    LEFT JOIN LATERAL (SELECT expires_at FROM public.track_promotions
      WHERE track_id = t.id AND is_active AND expires_at > now() ORDER BY expires_at DESC LIMIT 1) promotion ON true
    LEFT JOIN LATERAL (SELECT plan_id FROM public.user_subscriptions
      WHERE user_id = t.user_id AND status = 'active' AND current_period_end > now()
      ORDER BY created_at DESC LIMIT 1) subscription ON true
    LEFT JOIN public.subscription_plans plan ON plan.id = subscription.plan_id
    WHERE t.id = p_id AND public.feed_track_visible(t) AND public.feed_stream_author_visible(t.user_id, t.id)
      AND (p_genre IS NULL OR t.genre_id = p_genre);
    format := 'track';
    actions := ARRAY['open','play'];
    IF auth.uid() IS NOT NULL THEN actions := actions || ARRAY['like','comment','feedback']; END IF;
  WHEN 'post' THEN
    SELECT jsonb_build_object(
      'id', p.id, 'author_id', p.author_id, 'body', p.body, 'created_at', p.created_at,
      'author_name', coalesce(profile.display_name, profile.username, 'Автор'), 'avatar_url', profile.avatar_url,
      'saved', bookmark.post_id IS NOT NULL, 'sort_at', coalesce(bookmark.created_at, p.created_at),
      'reply_count', (SELECT count(*) FROM public.feed_post_replies reply WHERE reply.post_id = p.id AND NOT reply.moderation_hidden),
      'details', public.feed_public_post_details(p), 'reaction', public.feed_post_reaction(p.id), 'mentions', public.feed_mention_links(p.id, p.id)
    ), p.kind, p.author_id INTO preview, format, author
    FROM public.feed_posts p LEFT JOIN public.profiles profile ON profile.user_id = p.author_id
    LEFT JOIN public.feed_post_bookmarks bookmark ON bookmark.post_id = p.id AND bookmark.user_id = auth.uid()
    LEFT JOIN public.tracks attachment ON attachment.id = p.track_id AND public.feed_track_visible(attachment)
    WHERE p.id = p_id AND p.hidden_at IS NULL AND public.feed_stream_author_visible(p.author_id)
      AND (p_stream <> 'main' OR p.kind <> 'collaboration' OR p.closed_at IS NULL)
      AND (p_genre IS NULL OR p.genre_id = p_genre OR attachment.genre_id = p_genre)
      AND (p_stream <> 'saved' OR bookmark.post_id IS NOT NULL);
    actions := ARRAY['open','share'];
    IF auth.uid() IS NOT NULL THEN
      actions := actions || ARRAY['reply','save','like'] || CASE WHEN auth.uid() = author THEN ARRAY['edit','delete'] ELSE ARRAY['follow','report'] END;
    END IF;
  WHEN 'forum' THEN
    SELECT jsonb_build_object('id', topic.id, 'title', topic.title, 'category', category.name_ru,
      'reply_count', greatest(coalesce(topic.posts_count, 1) - 1, 0),
      'last_post_at', topic.last_post_at, 'created_at', topic.created_at), topic.user_id INTO preview, author
    FROM public.forum_topics topic JOIN public.forum_categories category ON category.id = topic.category_id
    WHERE topic.id = p_id AND public.feed_topic_visible(topic, category) AND public.feed_stream_author_visible(topic.user_id);
    format := 'forum';
    actions := ARRAY['open','share'];
  ELSE RETURN NULL;
  END CASE;
  IF preview IS NULL OR (p_stream = 'following' AND NOT EXISTS (
    SELECT 1 FROM public.user_follows f WHERE f.follower_id = auth.uid() AND f.following_id = author
  )) THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('type', p_type, 'format', format, 'key', p_type || ':' || p_id,
    'source', jsonb_build_object('type', p_type, 'id', p_id), 'createdAt', preview->'created_at',
    'actions', actions, 'reason', p_reason, 'preview', preview);
END;
$$;

CREATE OR REPLACE FUNCTION public.feed_capture_write()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_TABLE_NAME = 'feed_posts' THEN
    IF NEW.scheduled_at IS NULL THEN
      INSERT INTO public.feed_events(event, subject, event_key, actor) VALUES ('publish', NEW.id, NEW.id, NEW.author_id);
    END IF;
  ELSIF TG_TABLE_NAME = 'feed_post_replies' THEN
    INSERT INTO public.feed_events(event, subject, event_key, actor) VALUES ('reply', NEW.post_id, NEW.id, NEW.author_id);
  ELSE
    INSERT INTO public.feed_events(event, subject, event_key, actor) VALUES ('save', NEW.post_id, NEW.user_id, NEW.user_id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_feed_publish(uuid,text,jsonb), public.admin_feed_browse(text,text,integer,uuid),
  public.admin_feed_moderate_reply(uuid,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_feed_publish(uuid,text,jsonb), public.admin_feed_browse(text,text,integer,uuid),
  public.admin_feed_moderate_reply(uuid,boolean) TO authenticated;
