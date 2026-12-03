CREATE OR REPLACE FUNCTION public.validate_silk_release_status_transition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'archived' AND NEW.status = 'ready' THEN
    IF NOT public.is_admin(auth.uid()) THEN
      IF auth.uid() IS DISTINCT FROM OLD.user_id THEN
        RAISE EXCEPTION 'Доступ запрещён';
      END IF;
      IF OLD.has_assigned_isrc THEN
        RAISE EXCEPTION 'Релизу уже присваивали ISRC. Вернуть его к отправке может только администратор';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.silk_release_requests request
        WHERE request.release_id = OLD.id AND request.user_id = OLD.user_id
          AND request.request_type = 'deletion' AND request.status = 'approved'
      ) THEN
        RAISE EXCEPTION 'Нет одобренного запроса на удаление';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'draft' AND NEW.submitted_at IS NULL
     AND NEW.metadata->>'admin_action' = 'remove_from_queue'
     AND public.is_admin(auth.uid()) THEN
    RETURN NEW;
  END IF;

  IF NEW.status IN ('suspended', 'withdrawn')
     OR (NEW.status = 'archived' AND public.is_admin(auth.uid()))
     OR (OLD.status = 'suspended' AND NEW.status = OLD.metadata->>'admin_previous_status') THEN
    IF NOT coalesce(public.is_admin(auth.uid()), false) THEN
      RAISE EXCEPTION 'Доступ запрещён';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'archived' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.silk_release_requests request_row
      WHERE request_row.release_id = OLD.id
        AND request_row.request_type = 'deletion'
        AND request_row.status = 'open'
    ) THEN
      RAISE EXCEPTION 'Архивация разрешена только по открытому запросу на удаление';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'sent_to_silk'
     AND btrim(coalesce(NEW.isrc_code, '')) = ''
     AND btrim(coalesce(NEW.upc_code, '')) = '' THEN
    RAISE EXCEPTION 'Отправленным релиз становится только после ввода ISRC или UPC';
  END IF;

  IF NEW.status = 'live' AND OLD.status IN ('approved', 'sending') THEN
    IF NOT coalesce(public.is_admin(auth.uid()), false) THEN
      RAISE EXCEPTION 'Доступ запрещён';
    END IF;
    IF coalesce(NEW.isrc_code, '') !~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$'
       OR coalesce(NEW.upc_code, '') !~ '^[0-9]{12,13}$' THEN
      RAISE EXCEPTION 'Для публикации укажите действительные ISRC и UPC';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT (
    (OLD.status IN ('draft', 'ready', 'needs_changes', 'rejected') AND NEW.status = 'submitted')
    OR (OLD.status = 'submitted' AND NEW.status IN ('needs_changes', 'approved', 'rejected'))
    OR (OLD.status = 'approved' AND NEW.status IN ('needs_changes', 'sending', 'rejected', 'sent_to_silk'))
    OR (OLD.status = 'sending' AND NEW.status IN ('needs_changes', 'rejected', 'sent_to_silk'))
    OR (OLD.status = 'sent_to_silk' AND NEW.status IN ('live', 'rejected'))
  ) THEN
    RAISE EXCEPTION 'Недопустимый переход статуса: % → %', OLD.status, NEW.status;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_set_silk_release_codes(
  p_release_id uuid,
  p_isrc text DEFAULT NULL,
  p_upc text DEFAULT NULL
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
  v_isrc text := upper(regexp_replace(coalesce(p_isrc, ''), '[^A-Za-z0-9]', '', 'g'));
  v_upc text := regexp_replace(coalesce(p_upc, ''), '[^0-9]', '', 'g');
  v_now timestamptz := now();
BEGIN
  IF v_admin_id IS NULL OR NOT coalesce(public.is_admin(v_admin_id), false) THEN
    RAISE EXCEPTION 'Доступ запрещён';
  END IF;

  IF v_isrc = '' OR v_upc = '' THEN
    RAISE EXCEPTION 'Введите оба кода — ISRC и UPC';
  END IF;
  IF v_isrc !~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$' THEN
    RAISE EXCEPTION 'ISRC состоит из 12 знаков: 2 буквы страны, 3 знака регистратора, 7 цифр (например RU0123456789)';
  END IF;
  IF v_upc !~ '^[0-9]{12,13}$' THEN
    RAISE EXCEPTION 'UPC/EAN состоит из 12 или 13 цифр';
  END IF;

  SELECT * INTO v_release FROM public.silk_releases WHERE id = p_release_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Релиз не найден'; END IF;

  IF v_release.status = 'live'
     AND v_release.isrc_code = v_isrc AND v_release.upc_code = v_upc THEN
    RETURN v_release;
  END IF;
  IF v_release.status NOT IN ('approved', 'sending', 'sent_to_silk') THEN
    RAISE EXCEPTION 'В этом статусе нельзя отметить релиз опубликованным';
  END IF;
  v_from_status := v_release.status;

  UPDATE public.silk_releases SET
    isrc_code = v_isrc,
    upc_code = v_upc,
    status = 'live',
    sent_to_silk_at = coalesce(sent_to_silk_at, v_now),
    live_at = v_now,
    updated_at = v_now
  WHERE id = p_release_id
  RETURNING * INTO v_release;

  INSERT INTO public.silk_release_events(release_id, actor_id, event_type, from_status, to_status, payload)
  VALUES (p_release_id, v_admin_id, 'codes_set', v_from_status, 'live',
    jsonb_build_object('isrc', v_isrc, 'upc', v_upc));

  INSERT INTO public.notifications(user_id, type, title, message, target_type, target_id, link, metadata)
  VALUES (v_release.user_id, 'system', 'Релиз: live',
    'Релиз «' || v_release.title || '» опубликован и доступен слушателям. ISRC: ' || v_isrc || '. UPC: ' || v_upc || '.',
    'silk_release', p_release_id, '/?tab=my-releases', jsonb_build_object('status', 'live'));

  RETURN v_release;
END;
$$;
