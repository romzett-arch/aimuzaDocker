CREATE INDEX IF NOT EXISTS idx_tracks_admin_created_id ON public.tracks (created_at DESC, id DESC);

CREATE FUNCTION public.admin_list_tracks_page(
  p_search text,
  p_author text,
  p_status text,
  p_visibility text,
  p_oldest_first boolean,
  p_offset integer,
  p_limit integer
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  search_term text := lower(left(btrim(coalesce(p_search, '')), 200));
  author_term text := lower(left(btrim(coalesce(p_author, '')), 200));
  oldest_first boolean := coalesce(p_oldest_first, false);
  first_row integer := greatest(coalesce(p_offset, 0), 0);
  page_size integer := least(greatest(coalesce(p_limit, 25), 1), 100);
  result jsonb;
BEGIN
  IF NOT public.is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Administrator required' USING ERRCODE = '42501';
  END IF;

  WITH matches AS NOT MATERIALIZED (
    SELECT t.id, t.created_at
    FROM public.tracks t
    LEFT JOIN public.profiles p ON p.user_id = t.user_id
    WHERE (coalesce(p_status, '') = '' OR t.status = p_status)
      AND CASE p_visibility
        WHEN 'public' THEN t.is_public IS TRUE
        WHEN 'private' THEN t.is_public IS NOT TRUE
        ELSE true
      END
      AND (author_term = '' OR t.user_id::text = author_term
        OR strpos(lower(p.username), author_term) > 0)
      AND (search_term = '' OR strpos(t.id::text, search_term) > 0
        OR strpos(lower(t.title), search_term) > 0
        OR strpos(lower(t.description), search_term) > 0
        OR strpos(lower(p.username), search_term) > 0)
  ), page AS (
    SELECT id, row_number() OVER (ORDER BY
      CASE WHEN oldest_first THEN created_at END ASC,
      CASE WHEN oldest_first THEN id END ASC,
      created_at DESC, id DESC) AS position
    FROM matches
    ORDER BY position
    OFFSET first_row LIMIT page_size
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM matches),
    'tracks', coalesce(jsonb_agg(
      to_jsonb(t) || jsonb_build_object(
        'profiles', CASE WHEN p.user_id IS NOT NULL THEN jsonb_build_object('username', p.username, 'avatar_url', p.avatar_url) END,
        'genre', CASE WHEN g.id IS NOT NULL THEN jsonb_build_object('name_ru', g.name_ru) END,
        'ai_model', CASE WHEN m.id IS NOT NULL THEN jsonb_build_object('name', m.name) END
      ) ORDER BY page.position
    ), '[]'::jsonb)
  )
  INTO result
  FROM page
  JOIN public.tracks t ON t.id = page.id
  LEFT JOIN public.profiles p ON p.user_id = t.user_id
  LEFT JOIN public.genres g ON g.id = t.genre_id
  LEFT JOIN public.ai_models m ON m.id = t.model_id;

  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_tracks_page(text, text, text, text, boolean, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_list_tracks_page(text, text, text, text, boolean, integer, integer) TO authenticated;
