CREATE OR REPLACE FUNCTION public.feed_my_stats()
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'tracks', count(*),
    'posts', (
      SELECT count(*) FROM public.feed_posts p
      WHERE p.author_id = (SELECT auth.uid())
        AND p.hidden_at IS NULL AND NOT p.author_deleted AND NOT p.moderation_hidden
    ),
    'plays', coalesce(sum(t.plays_count), 0),
    'likes', coalesce(sum(t.likes_count), 0)
  )
  FROM public.tracks t
  WHERE t.user_id = (SELECT auth.uid()) AND t.status = 'completed';
$$;

REVOKE ALL ON FUNCTION public.feed_my_stats() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.feed_my_stats() TO authenticated;
