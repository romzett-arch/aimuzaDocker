CREATE OR REPLACE FUNCTION public.admin_transition_silk_release(
  p_release_id uuid,
  p_status text,
  p_admin_note text DEFAULT NULL,
  p_request_status text DEFAULT NULL
)
RETURNS public.silk_releases
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_release public.silk_releases%ROWTYPE;
  v_from_status text;
  v_now timestamptz := now();
BEGIN
  IF v_admin_id IS NULL OR NOT public.is_admin(v_admin_id) THEN RAISE EXCEPTION 'Доступ запрещён'; END IF;
  IF p_status IS NULL OR p_status NOT IN ('submitted', 'needs_changes', 'approved', 'sending', 'live', 'rejected', 'archived') THEN
    RAISE EXCEPTION 'Неизвестный статус релиза';
  END IF;
  IF p_status IN ('needs_changes', 'rejected') AND btrim(coalesce(p_admin_note, '')) = '' THEN
    RAISE EXCEPTION 'Укажите причину решения';
  END IF;

  SELECT * INTO v_release FROM public.silk_releases WHERE id = p_release_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Релиз не найден'; END IF;
  v_from_status := v_release.status;

  IF p_status <> 'archived' AND NOT (
    (v_from_status = 'submitted' AND p_status IN ('needs_changes', 'approved', 'rejected'))
    OR (v_from_status = 'needs_changes' AND p_status = 'submitted')
    OR (v_from_status = 'approved' AND p_status IN ('needs_changes', 'sending', 'rejected'))
    OR (v_from_status = 'sending' AND p_status IN ('needs_changes', 'rejected'))
    OR (v_from_status = 'sent_to_silk' AND p_status IN ('live', 'rejected'))
  ) THEN
    RAISE EXCEPTION 'Недопустимый переход статуса: % → %', v_from_status, p_status;
  END IF;

  -- Для сгенерированных релизов комплект — это готовый ZIP релиз-пакета;
  -- для загруженных и внешних — WAV, MP3, обложка и архив.
  IF p_status IN ('approved', 'sending') THEN
    IF v_release.source_kind = 'generated' THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.silk_release_assets asset
        WHERE asset.release_id = p_release_id
          AND asset.asset_type = 'package_zip'
          AND asset.validation_status = 'valid'
          AND (btrim(coalesce(asset.storage_path, '')) <> ''
               OR btrim(coalesce(asset.public_url, '')) <> '')
      ) THEN RAISE EXCEPTION 'ZIP релиз-пакета недоступен'; END IF;
    ELSE
      IF EXISTS (
        SELECT 1 FROM unnest(ARRAY['master_wav', 'reference_mp3', 'cover_art', 'package_zip']) required_type
        WHERE NOT EXISTS (
          SELECT 1 FROM public.silk_release_assets asset
          WHERE asset.release_id = p_release_id AND asset.asset_type = required_type
            AND asset.validation_status = 'valid' AND coalesce(asset.file_size, 0) > 0
        )
      ) THEN RAISE EXCEPTION 'Комплект релиза неполный'; END IF;
    END IF;
  END IF;

  UPDATE public.silk_releases SET
    status = p_status,
    admin_note = CASE WHEN p_status = 'submitted' THEN NULL ELSE nullif(btrim(coalesce(p_admin_note, '')), '') END,
    reviewed_at = CASE WHEN p_status = 'submitted' THEN NULL WHEN p_status IN ('needs_changes', 'approved', 'rejected') THEN v_now ELSE reviewed_at END,
    sending_started_at = CASE WHEN p_status = 'submitted' THEN NULL WHEN p_status = 'sending' THEN v_now ELSE sending_started_at END,
    live_at = CASE WHEN p_status = 'live' THEN v_now ELSE live_at END,
    updated_at = v_now
  WHERE id = p_release_id RETURNING * INTO v_release;

  IF p_status <> 'submitted' AND p_request_status IS NOT NULL THEN
    IF p_request_status NOT IN ('approved', 'declined') THEN RAISE EXCEPTION 'Неизвестный статус запроса'; END IF;
    UPDATE public.silk_release_requests SET status = p_request_status,
      admin_note = nullif(btrim(coalesce(p_admin_note, '')), ''), resolved_at = v_now
    WHERE id = (SELECT id FROM public.silk_release_requests
      WHERE release_id = p_release_id AND status = 'open' ORDER BY created_at DESC LIMIT 1);
  END IF;

  INSERT INTO public.silk_release_events(release_id, actor_id, event_type, from_status, to_status, payload)
  VALUES (p_release_id, v_admin_id, 'status_changed', v_from_status, p_status,
    CASE WHEN p_status = 'submitted' THEN jsonb_build_object('action', 'recall_changes')
      ELSE jsonb_build_object('admin_note', p_admin_note) END);
  INSERT INTO public.notifications(user_id, type, title, message, target_type, target_id, link, metadata)
  VALUES (v_release.user_id, 'system', 'Релиз: ' || p_status,
    CASE WHEN p_status = 'submitted' THEN 'Релиз «' || v_release.title || '» возвращён с доработки на модерацию.'
      ELSE coalesce(nullif(btrim(coalesce(p_admin_note, '')), ''), 'Статус «' || v_release.title || '» изменён') END,
    'silk_release', p_release_id, '/?tab=my-releases', jsonb_build_object('status', p_status));

  RETURN v_release;
END;
$$;
