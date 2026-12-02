CREATE FUNCTION public.feed_home_revision()
RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT greatest(
    (SELECT post.created_at
     FROM public.feed_posts post
     WHERE post.hidden_at IS NULL
       AND public.feed_stream_author_visible(post.author_id)
     ORDER BY post.created_at DESC LIMIT 1),
    (SELECT track.created_at
     FROM public.tracks track
     WHERE public.feed_track_visible(track)
       AND public.feed_stream_author_visible(track.user_id, track.id)
     ORDER BY track.created_at DESC LIMIT 1)
  );
$$;

REVOKE ALL ON FUNCTION public.feed_home_revision() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.feed_home_revision() TO anon, authenticated;
