CREATE OR REPLACE FUNCTION public.feed_save_post(p_id uuid, p_body text, p_details jsonb, p_edit boolean DEFAULT false)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor uuid := auth.uid();
  format text := coalesce(p_details->>'kind', 'news');
  title text := nullif(btrim(p_details->>'headline'), '');
  genre uuid := nullif(p_details->>'genre_id', '')::uuid;
  requested_role text := nullif(p_details->>'collaboration_role', '');
  attached_track uuid := nullif(p_details->>'track_id', '')::uuid;
  cue integer := nullif(p_details->>'cue_seconds', '')::integer;
  images jsonb := coalesce(p_details->'images', '[]');
  image_item record;
  labels text[];
  announcement boolean := coalesce((p_details->>'release_announcement')::boolean, false);
  existing public.feed_posts;
BEGIN
  IF actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(actor::text, 24));
  IF NOT p_edit AND EXISTS (SELECT 1 FROM public.feed_posts WHERE id = p_id AND author_id = actor AND hidden_at IS NULL)
  THEN RETURN p_id; END IF;
  IF p_edit THEN
    SELECT * INTO existing FROM public.feed_posts WHERE id = p_id AND author_id = actor AND hidden_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'POST_UNAVAILABLE'; END IF;
    announcement := existing.is_release_announcement;
    IF announcement THEN
      format := 'news';
      attached_track := existing.track_id;
    END IF;
  ELSIF announcement THEN
    IF format <> 'news' OR attached_track IS NULL OR public.feed_release_target(attached_track) IS NULL
    THEN RAISE EXCEPTION 'TRACK_UNAVAILABLE'; END IF;
    IF EXISTS (SELECT 1 FROM public.feed_posts WHERE track_id = attached_track AND is_release_announcement AND NOT author_deleted)
    THEN RAISE EXCEPTION 'RELEASE_ALREADY_ANNOUNCED'; END IF;
  END IF;
  IF format NOT IN ('news','feedback','collaboration')
    OR (format = 'feedback' AND (title IS NULL OR attached_track IS NULL))
    OR (format = 'collaboration' AND (genre IS NULL OR requested_role IS NULL))
    OR (cue IS NOT NULL AND (cue < 0 OR attached_track IS NULL))
    OR jsonb_typeof(images) <> 'array' OR jsonb_array_length(images) > 4
  THEN RAISE EXCEPTION 'INVALID_POST_DETAILS'; END IF;
  IF attached_track IS NOT NULL AND (NOT (p_edit AND announcement) OR cue IS NOT NULL) AND NOT EXISTS (
    SELECT 1 FROM public.tracks WHERE id = attached_track AND user_id = actor AND is_public IS TRUE
      AND status = 'completed' AND moderation_status IS DISTINCT FROM 'rejected'
      AND audio_url IS NOT NULL AND (cue IS NULL OR cue < duration)
  ) THEN RAISE EXCEPTION 'TRACK_UNAVAILABLE'; END IF;
  SELECT coalesce(array_agg(DISTINCT btrim(value)), '{}') INTO labels
  FROM jsonb_array_elements_text(coalesce(p_details->'tags', '[]')) tags(value) WHERE btrim(value) <> '';
  IF cardinality(labels) > 3 OR EXISTS (SELECT 1 FROM unnest(labels) label WHERE char_length(label) > 32)
  THEN RAISE EXCEPTION 'INVALID_TAGS'; END IF;

  PERFORM public.feed_write_post(p_id, p_body, p_edit);
  UPDATE public.feed_posts SET kind = format, headline = title,
    genre_id = CASE WHEN format = 'collaboration' THEN genre END,
    collaboration_role = CASE WHEN format = 'collaboration' THEN requested_role END,
    closed_at = CASE WHEN format = 'collaboration' AND kind = format THEN closed_at END,
    track_id = attached_track, cue_seconds = cue, tags = labels, is_release_announcement = announcement
    WHERE id = p_id AND author_id = actor AND hidden_at IS NULL;

  UPDATE public.feed_images SET position = NULL WHERE post_id = p_id;
  FOR image_item IN SELECT value, ordinality FROM jsonb_array_elements(images) WITH ORDINALITY LOOP
    UPDATE public.feed_images SET post_id = p_id, position = image_item.ordinality,
      alt = coalesce(image_item.value->>'alt', '')
    WHERE id = (image_item.value->>'id')::uuid AND author_id = actor AND position IS NULL
      AND (post_id = p_id OR post_id IS NULL);
    IF NOT FOUND THEN RAISE EXCEPTION 'IMAGE_UNAVAILABLE'; END IF;
  END LOOP;
  DELETE FROM public.feed_images WHERE post_id = p_id AND position IS NULL;
  RETURN p_id;
END;
$$;
