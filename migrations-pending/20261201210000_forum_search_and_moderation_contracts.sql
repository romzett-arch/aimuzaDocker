-- Rename in place so row contents, identifiers, constraints and RLS survive.
DO $migration$
DECLARE
  rename_column record;
BEGIN
  FOR rename_column IN
    SELECT * FROM (VALUES
      ('forum_staff_notes', 'note', 'content'),
      ('forum_warning_appeals', 'reason', 'message'),
      ('forum_warning_appeals', 'resolution', 'moderator_response'),
      ('forum_warning_appeals', 'moderator_id', 'resolved_by')
    ) AS columns(table_name, legacy_name, contract_name)
  LOOP
    IF EXISTS (
      SELECT FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.table_name = rename_column.table_name
        AND c.column_name = rename_column.legacy_name
    ) THEN
      EXECUTE format('ALTER TABLE public.%I RENAME COLUMN %I TO %I',
        rename_column.table_name, rename_column.legacy_name, rename_column.contract_name);
    ELSIF NOT EXISTS (
      SELECT FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.table_name = rename_column.table_name
        AND c.column_name = rename_column.contract_name
    ) THEN
      RAISE EXCEPTION 'Missing forum contract column: %.%',
        rename_column.table_name, rename_column.contract_name;
    END IF;
  END LOOP;
END;
$migration$;

CREATE INDEX IF NOT EXISTS idx_forum_topics_contract_search
  ON public.forum_topics USING gin ((
    setweight(to_tsvector('pg_catalog.russian'::regconfig, title), 'A')
    || setweight(to_tsvector('pg_catalog.russian'::regconfig, coalesce(content, '')), 'B')
  ));

CREATE INDEX IF NOT EXISTS idx_forum_posts_contract_search
  ON public.forum_posts USING gin (to_tsvector('pg_catalog.russian'::regconfig, content));

-- Require all five arguments to keep two-argument named calls unambiguous.
CREATE OR REPLACE FUNCTION public.forum_search(
  p_query text, p_type text, p_category_id uuid, p_limit integer, p_offset integer
)
RETURNS TABLE (
  result_type text, id uuid, title text, excerpt text, category_id uuid,
  category_name text, category_slug text, category_color text, user_id uuid,
  author_username text, author_avatar text, topic_id uuid, topic_title text,
  created_at timestamptz, posts_count integer, views_count integer, relevance real
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = ''
AS $function$
  WITH query AS (
    SELECT plainto_tsquery('pg_catalog.russian'::regconfig, p_query) AS terms
  ), matches AS (
    SELECT 'topic'::text AS result_type, t.id, t.title, coalesce(t.excerpt, left(t.content, 200)) AS excerpt,
      t.category_id, coalesce(c.name_ru, c.name) AS category_name, c.slug AS category_slug,
      c.color AS category_color, t.user_id, NULL::uuid AS topic_id, NULL::text AS topic_title,
      t.created_at, coalesce(t.posts_count, 0) AS posts_count, coalesce(t.views_count, 0) AS views_count,
      ts_rank_cd(d.document, q.terms) AS relevance
    FROM public.forum_topics t
    LEFT JOIN public.forum_categories c ON c.id = t.category_id
    CROSS JOIN query q
    CROSS JOIN LATERAL (
      SELECT setweight(to_tsvector('pg_catalog.russian'::regconfig, t.title), 'A')
        || setweight(to_tsvector('pg_catalog.russian'::regconfig, coalesce(t.content, '')), 'B') AS document
    ) d
    WHERE p_type IN ('all', 'topics')
      AND (p_category_id IS NULL OR t.category_id = p_category_id)
      AND (t.category_id IS NULL OR c.id IS NOT NULL)
      AND NOT coalesce(t.is_hidden, false)
      AND to_jsonb(t)->>'hidden_at' IS NULL
      AND c.is_active IS NOT FALSE AND NOT coalesce(c.is_hidden, false)
      AND numnode(q.terms) > 0 AND d.document @@ q.terms

    UNION ALL

    SELECT 'post'::text, p.id, NULL::text, left(p.content, 200),
      t.category_id, coalesce(c.name_ru, c.name), c.slug, c.color, p.user_id,
      p.topic_id, t.title, p.created_at, 0, 0, ts_rank_cd(d.document, q.terms)
    FROM public.forum_posts p
    JOIN public.forum_topics t ON t.id = p.topic_id
    LEFT JOIN public.forum_categories c ON c.id = t.category_id
    CROSS JOIN query q
    CROSS JOIN LATERAL (
      SELECT to_tsvector('pg_catalog.russian'::regconfig, p.content) AS document
    ) d
    WHERE p_type IN ('all', 'posts')
      AND (p_category_id IS NULL OR t.category_id = p_category_id)
      AND (t.category_id IS NULL OR c.id IS NOT NULL)
      AND NOT coalesce(t.is_hidden, false)
      AND to_jsonb(t)->>'hidden_at' IS NULL
      AND c.is_active IS NOT FALSE AND NOT coalesce(c.is_hidden, false)
      AND NOT coalesce(p.is_hidden, false) AND p.hidden_at IS NULL
      AND numnode(q.terms) > 0 AND d.document @@ q.terms
  )
  SELECT m.result_type, m.id, m.title, m.excerpt, m.category_id, m.category_name,
    m.category_slug, m.category_color, m.user_id, pp.username, pp.avatar_url,
    m.topic_id, m.topic_title, m.created_at, m.posts_count, m.views_count, m.relevance
  FROM matches m
  LEFT JOIN public.profiles_public pp ON pp.user_id = m.user_id
  ORDER BY m.relevance DESC, m.created_at DESC NULLS LAST, m.result_type, m.id
  LIMIT least(greatest(coalesce(p_limit, 20), 0), 100)
  OFFSET greatest(coalesce(p_offset, 0), 0);
$function$;

REVOKE ALL ON FUNCTION public.forum_search(text, text, uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.forum_search(text, text, uuid, integer, integer)
  TO anon, authenticated, service_role;
