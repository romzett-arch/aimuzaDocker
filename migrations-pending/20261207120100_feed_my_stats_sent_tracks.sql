CREATE OR REPLACE FUNCTION public.feed_my_stats()
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  WITH sent_releases AS (
    SELECT r.id, r.source_track_id,
           nullif(upper(regexp_replace(coalesce(r.isrc_code, ''), '[^A-Za-z0-9]', '', 'g')), '') AS isrc
    FROM public.silk_releases r
    WHERE r.user_id = (SELECT auth.uid())
      AND r.status IN ('sent_to_silk', 'live')
  )
  SELECT jsonb_build_object(
    'tracks', count(*),
    'posts', (
      SELECT count(*) FROM public.feed_posts p
      WHERE p.author_id = (SELECT auth.uid())
        AND p.hidden_at IS NULL AND NOT p.author_deleted AND NOT p.moderation_hidden
    ),
    'plays', coalesce(sum(t.plays_count), 0),
    'likes', coalesce(sum(t.likes_count), 0),
    'sent_tracks', (
      SELECT count(DISTINCT CASE
        WHEN r.source_track_id IS NOT NULL THEN 'track:' || r.source_track_id::text
        WHEN r.isrc IS NOT NULL THEN 'isrc:' || r.isrc
        ELSE 'release:' || r.id::text
      END)
      FROM sent_releases r
      -- A release without a track link can still match a linked release by ISRC.
      WHERE r.source_track_id IS NOT NULL OR r.isrc IS NULL OR NOT EXISTS (
        SELECT 1 FROM sent_releases linked
        WHERE linked.source_track_id IS NOT NULL AND linked.isrc = r.isrc
      )
    )
  )
  FROM public.tracks t
  WHERE t.user_id = (SELECT auth.uid()) AND t.status = 'completed';
$$;
