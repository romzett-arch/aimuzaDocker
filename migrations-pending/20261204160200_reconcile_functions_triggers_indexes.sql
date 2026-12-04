-- Выравнивание структуры production с репозиторием (04.12.2026).
-- Источник: сравнение копии структуры сервера от 04.12.2026 14:57 с чистой базой
-- «базовая схема 20261201120000 + применённые на сервере миграции». Реестр — docs/architecture/AUDIT.md, A-43.
-- Все инструкции идемпотентны и ничего не удаляют: повторное применение и применение
-- к уже выровненной базе оставляют структуру без изменений.

-- 1. Тела функций. Для каждой функции верна версия из последней миграции репозитория:
--    десять функций на сервере уже соответствуют репозиторию, локальная база отстала;
--    три функции соответствуют репозиторию локально, на сервере остались прежние версии.
--    CREATE OR REPLACE сохраняет права и комментарии функции.

-- admin_stop_promotion: версия локальной базы (= репозиторий).
CREATE OR REPLACE FUNCTION public.admin_stop_promotion(p_promotion_id uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_is_admin BOOLEAN;
BEGIN
  SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = auth.uid() AND role IN ('admin', 'super_admin')) INTO v_is_admin;
  IF NOT v_is_admin THEN
    RETURN json_build_object('success', false, 'error', 'Доступ запрещён');
  END IF;
  UPDATE public.track_promotions SET is_active = false WHERE id = p_promotion_id;
  IF NOT FOUND THEN
    RETURN json_build_object('success', false, 'error', 'Промо не найдено');
  END IF;
  RETURN json_build_object('success', true);
END;
$$;

-- deactivate_expired_promotions: версия локальной базы (= репозиторий).
CREATE OR REPLACE FUNCTION public.deactivate_expired_promotions() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_count INTEGER;
BEGIN
  UPDATE public.track_promotions
  SET is_active = false
  WHERE is_active = true AND expires_at < now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- radio_skip_ad: версия локальной базы (= репозиторий).
CREATE OR REPLACE FUNCTION public.radio_skip_ad(p_user_id uuid, p_ad_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_skip_price INTEGER := 5;
  v_balance INTEGER;
  v_caller UUID;
BEGIN
  v_caller := (current_setting('request.jwt.claim.sub', true))::uuid;
  IF v_caller IS NULL OR v_caller != p_user_id THEN
    RETURN jsonb_build_object('ok', false, 'error', 'unauthorized');
  END IF;
  SELECT balance INTO v_balance FROM public.profiles WHERE user_id = p_user_id;
  IF v_balance IS NULL OR v_balance < v_skip_price THEN
    RETURN jsonb_build_object('ok', false, 'error', 'insufficient_balance');
  END IF;
  UPDATE public.profiles SET balance = balance - v_skip_price WHERE user_id = p_user_id;
  UPDATE public.radio_ad_placements SET clicks = clicks + 1 WHERE id = p_ad_id;
  RETURN jsonb_build_object('ok', true, 'charged', v_skip_price);
END;
$$;

-- enforce_published_song_idea_completeness: версия сервера (= репозиторий).
CREATE OR REPLACE FUNCTION public.enforce_published_song_idea_completeness() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
BEGIN
  IF NEW.is_published AND (
    trim(NEW.title) = '' OR trim(NEW.full_story) = '' OR trim(NEW.hero_pov) = ''
    OR trim(NEW.central_conflict) = '' OR trim(NEW.emotional_arc) = ''
    OR trim(NEW.ending_direction) = '' OR trim(NEW.hook_direction) = ''
    OR trim(NEW.energy) = '' OR trim(NEW.generator_brief) = ''
    OR COALESCE(cardinality(NEW.genres), 0) = 0 OR COALESCE(cardinality(NEW.moods), 0) = 0
    OR COALESCE(cardinality(NEW.themes), 0) = 0
    OR EXISTS (SELECT 1 FROM unnest(NEW.genres) AS value WHERE trim(value) = '')
    OR EXISTS (SELECT 1 FROM unnest(NEW.moods) AS value WHERE trim(value) = '')
    OR EXISTS (SELECT 1 FROM unnest(NEW.themes) AS value WHERE trim(value) = '')
  ) THEN
    RAISE EXCEPTION 'Нельзя опубликовать неполную карточку идеи';
  END IF;
  -- The gate applies to a new publication, not to legacy cards already public.
  IF NEW.is_published AND (TG_OP = 'INSERT' OR NOT OLD.is_published) THEN
    IF NEW.editorial_status <> 'accepted'
      OR NULLIF(trim(NEW.primary_genre), '') IS NULL
      OR NULLIF(trim(NEW.primary_mood), '') IS NULL
      OR NULLIF(trim(NEW.primary_theme), '') IS NULL
      OR NULLIF(trim(NEW.story_shelf), '') IS NULL
      OR NULLIF(trim(NEW.conflict_key), '') IS NULL
      OR NULLIF(trim(NEW.image_key), '') IS NULL
      OR NULLIF(trim(NEW.turn_key), '') IS NULL
      OR NULLIF(trim(NEW.hook_key), '') IS NULL THEN
      RAISE EXCEPTION 'Для публикации нужны принятый статус, основные фильтры и паспорт сюжета';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.song_idea_sources s
      WHERE s.idea_id = NEW.id AND s.editorial_status = 'accepted'
    ) THEN
      RAISE EXCEPTION 'Нельзя опубликовать идею без проверенного принятого первоисточника';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.song_idea_taxonomy_options t WHERE t.kind = 'genre' AND t.value = NEW.primary_genre AND t.is_active)
      OR NOT EXISTS (SELECT 1 FROM public.song_idea_taxonomy_options t WHERE t.kind = 'mood' AND t.value = NEW.primary_mood AND t.is_active)
      OR NOT EXISTS (SELECT 1 FROM public.song_idea_taxonomy_options t WHERE t.kind = 'theme' AND t.value = NEW.primary_theme AND t.is_active)
      OR NOT EXISTS (SELECT 1 FROM public.song_idea_taxonomy_options t WHERE t.kind = 'energy' AND t.value = NEW.energy AND t.is_active) THEN
      RAISE EXCEPTION 'Основные жанр, настроение, тема и энергия должны быть активными значениями словаря';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- generate_ticket_number: версия сервера (= репозиторий).
CREATE OR REPLACE FUNCTION public.generate_ticket_number() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $_$
DECLARE
  current_year TEXT;
  next_number INTEGER;
BEGIN
  IF NEW.ticket_number IS NOT NULL
     AND BTRIM(NEW.ticket_number) <> ''
     AND NEW.ticket_number <> 'AUTO' THEN
    RETURN NEW;
  END IF;
  current_year := TO_CHAR(COALESCE(NEW.created_at, now()), 'YY');
  SELECT COALESCE(
    MAX((regexp_match(ticket_number, '^TKT-' || current_year || '-([0-9]{5})$'))[1]::INTEGER),
    0
  ) + 1
  INTO next_number
  FROM public.support_tickets
  WHERE ticket_number ~ ('^TKT-' || current_year || '-[0-9]{5}$');
  NEW.ticket_number := 'TKT-' || current_year || '-' || LPAD(next_number::TEXT, 5, '0');
  RETURN NEW;
END;
$_$;

-- lifecycle_notification_title_for_support: версия сервера (= репозиторий).
CREATE OR REPLACE FUNCTION public.lifecycle_notification_title_for_support(p_status text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    AS $$
BEGIN
  RETURN CASE p_status
    WHEN 'open' THEN 'Обращение принято'
    WHEN 'in_progress' THEN 'Поддержка работает над обращением'
    WHEN 'waiting_response' THEN 'Нужен ваш ответ'
    WHEN 'resolved' THEN 'Решение предложено'
    WHEN 'closed' THEN 'Тикет закрыт'
    ELSE 'Статус тикета обновлён'
  END;
END;
$$;

-- notify_qa_ticket_comment: версия сервера (= репозиторий).
CREATE OR REPLACE FUNCTION public.notify_qa_ticket_comment() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_ticket RECORD;
  v_staff RECORD;
BEGIN
  IF COALESCE(NEW.is_system, false) THEN
    RETURN NEW;
  END IF;
  SELECT id, reporter_id, ticket_number, title
  INTO v_ticket
  FROM public.qa_tickets
  WHERE id = NEW.ticket_id;
  PERFORM public.create_qa_ticket_event(
    NEW.ticket_id,
    CASE WHEN COALESCE(NEW.is_staff, false) THEN 'comment_from_staff' ELSE 'comment_from_user' END,
    CASE WHEN COALESCE(NEW.is_staff, false) THEN 'Комментарий команды' ELSE 'Комментарий пользователя' END,
    LEFT(NEW.message, 240),
    NULL,
    NULL,
    NEW.user_id,
    jsonb_build_object('message_preview', LEFT(NEW.message, 120))
  );
  IF COALESCE(NEW.is_staff, false) THEN
    INSERT INTO public.notifications (user_id, type, title, message, actor_id, target_type, target_id, link, metadata)
    VALUES (
      v_ticket.reporter_id,
      'qa_staff_reply',
      'Комментарий по баг-репорту',
      LEFT(NEW.message, 140),
      NEW.user_id,
      'qa_ticket',
      NEW.ticket_id,
      '/bug-reports?ticket=' || NEW.ticket_id::TEXT,
      jsonb_build_object('ticket_number', v_ticket.ticket_number)
    );
  ELSE
    FOR v_staff IN
      SELECT DISTINCT user_id
      FROM public.user_roles
      WHERE role IN ('admin', 'super_admin', 'moderator')
    LOOP
      IF v_staff.user_id <> NEW.user_id THEN
        INSERT INTO public.notifications (user_id, type, title, message, actor_id, target_type, target_id, link, metadata)
        VALUES (
          v_staff.user_id,
          'qa_user_comment',
          'Новый комментарий в багрепорте ' || COALESCE(v_ticket.ticket_number, LEFT(NEW.ticket_id::TEXT, 8)),
          LEFT(NEW.message, 140),
          NEW.user_id,
          'qa_ticket',
          NEW.ticket_id,
          '/admin/support?tab=bugs&ticket=' || NEW.ticket_id::TEXT,
          jsonb_build_object(
            'ticket_number', v_ticket.ticket_number,
            'ticket_title', v_ticket.title
          )
        );
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;

-- notify_qa_ticket_created: версия сервера (= репозиторий).
CREATE OR REPLACE FUNCTION public.notify_qa_ticket_created() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_support_number TEXT;
  v_event_title TEXT;
  v_event_description TEXT;
  v_notification_title TEXT;
  v_notification_message TEXT;
BEGIN
  IF NEW.source_support_ticket_id IS NOT NULL THEN
    SELECT ticket_number INTO v_support_number
    FROM public.support_tickets
    WHERE id = NEW.source_support_ticket_id;
  END IF;
  v_event_title := CASE
    WHEN NEW.source_support_ticket_id IS NOT NULL THEN 'Дефект создан из обращения'
    ELSE 'Репорт отправлен'
  END;
  v_event_description := CASE
    WHEN NEW.source_support_ticket_id IS NOT NULL
      THEN 'Обращение ' || COALESCE(v_support_number, LEFT(NEW.source_support_ticket_id::TEXT, 8)) || ' передано в техническую очередь.'
    ELSE 'Репорт принят и ждёт первичной проверки команды.'
  END;
  v_notification_title := CASE
    WHEN NEW.source_support_ticket_id IS NOT NULL THEN 'Обращение передано в разработку'
    ELSE 'Баг-репорт принят'
  END;
  v_notification_message := CASE
    WHEN NEW.source_support_ticket_id IS NOT NULL
      THEN 'По тикету ' || COALESCE(v_support_number, LEFT(NEW.source_support_ticket_id::TEXT, 8))
        || ' создан дефект ' || COALESCE(NEW.ticket_number, LEFT(NEW.id::TEXT, 8)) || '. Его технический статус теперь можно отслеживать в баг-репортах.'
    ELSE 'Репорт ' || COALESCE(NEW.ticket_number, LEFT(NEW.id::TEXT, 8)) || ' создан и ждёт проверки.'
  END;
  PERFORM public.create_qa_ticket_event(
    NEW.id,
    'created',
    v_event_title,
    v_event_description,
    NULL,
    NEW.status,
    NEW.reporter_id,
    jsonb_build_object(
      'ticket_number', NEW.ticket_number,
      'severity', NEW.severity,
      'category', NEW.category,
      'source_support_ticket_id', NEW.source_support_ticket_id
    )
  );
  INSERT INTO public.notifications (user_id, type, title, message, actor_id, target_type, target_id, link, metadata)
  VALUES (
    NEW.reporter_id,
    'qa_ticket_received',
    v_notification_title,
    v_notification_message,
    NULL,
    'qa_ticket',
    NEW.id,
    '/bug-reports?ticket=' || NEW.id::TEXT,
    jsonb_build_object(
      'ticket_number', NEW.ticket_number,
      'status', NEW.status,
      'source_support_ticket_id', NEW.source_support_ticket_id
    )
  );
  RETURN NEW;
END;
$$;

-- notify_support_ticket_message: версия сервера (= репозиторий).
CREATE OR REPLACE FUNCTION public.notify_support_ticket_message() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_ticket RECORD;
  v_event_title TEXT;
BEGIN
  SELECT id, user_id, ticket_number, subject
  INTO v_ticket
  FROM public.support_tickets
  WHERE id = NEW.ticket_id;
  v_event_title := CASE
    WHEN COALESCE(NEW.is_staff_reply, false) THEN 'Ответ поддержки'
    ELSE 'Ответ пользователя'
  END;
  PERFORM public.create_support_ticket_event(
    NEW.ticket_id,
    CASE WHEN COALESCE(NEW.is_staff_reply, false) THEN 'message_from_staff' ELSE 'message_from_user' END,
    v_event_title,
    LEFT(NEW.message, 240),
    NULL,
    NULL,
    NEW.user_id,
    jsonb_build_object('message_preview', LEFT(NEW.message, 120))
  );
  IF COALESCE(NEW.is_staff_reply, false) THEN
    INSERT INTO public.notifications (user_id, type, title, message, actor_id, target_type, target_id, link, metadata)
    VALUES (
      v_ticket.user_id,
      'ticket_reply',
      'Ответ поддержки · ' || COALESCE(v_ticket.ticket_number, LEFT(v_ticket.id::TEXT, 8)),
      'По обращению «' || LEFT(v_ticket.subject, 60) || '» получен новый ответ. Откройте тикет и ответьте поддержке, чтобы продолжить работу.',
      NEW.user_id,
      'ticket',
      NEW.ticket_id,
      '/support?ticket=' || NEW.ticket_id::TEXT,
      jsonb_build_object(
        'ticket_number', v_ticket.ticket_number,
        'status', 'waiting_response',
        'message_preview', LEFT(NEW.message, 140)
      )
    );
  END IF;
  RETURN NEW;
END;
$$;

-- notify_support_ticket_updates: версия сервера (= репозиторий).
CREATE OR REPLACE FUNCTION public.notify_support_ticket_updates() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_title TEXT;
  v_message TEXT;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'waiting_response' AND NEW.status = 'in_progress' THEN
      v_title := 'Ответ получен';
      v_message := 'Ваше сообщение по обращению ' || NEW.ticket_number || ' передано команде. Диалог продолжается.';
    ELSIF OLD.status = 'resolved' AND NEW.status = 'in_progress' THEN
      v_title := 'Обращение возобновлено';
      v_message := 'Вы сообщили, что вопрос по ' || NEW.ticket_number || ' ещё актуален. Поддержка продолжит работу.';
    ELSE
      v_title := public.lifecycle_notification_title_for_support(NEW.status);
      v_message := CASE NEW.status
        WHEN 'in_progress' THEN 'Команда начала работу над обращением ' || NEW.ticket_number || '.'
        WHEN 'waiting_response' THEN 'По тикету ' || NEW.ticket_number || ' нужен ваш ответ, чтобы продолжить работу.'
        WHEN 'resolved' THEN 'По обращению ' || NEW.ticket_number || ' предложено решение. Если оно не помогло, ответьте в диалоге.'
        WHEN 'closed' THEN 'Обращение ' || NEW.ticket_number || ' закрыто окончательно.'
        ELSE 'Статус обращения обновлён.'
      END;
    END IF;
    PERFORM public.create_support_ticket_event(
      NEW.id,
      'status_changed',
      v_title,
      v_message,
      OLD.status,
      NEW.status,
      auth.uid(),
      jsonb_build_object('ticket_number', NEW.ticket_number)
    );
    IF NEW.status IN ('in_progress', 'resolved', 'closed') THEN
      INSERT INTO public.notifications (user_id, type, title, message, actor_id, target_type, target_id, link, metadata)
      VALUES (
        NEW.user_id,
        public.lifecycle_notification_type_for_support(NEW.status),
        v_title,
        v_message,
        auth.uid(),
        'ticket',
        NEW.id,
        '/support?ticket=' || NEW.id::TEXT,
        jsonb_build_object('ticket_number', NEW.ticket_number, 'status', NEW.status)
      );
    END IF;
  END IF;
  IF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to AND NEW.assigned_to IS NOT NULL THEN
    PERFORM public.create_support_ticket_event(
      NEW.id,
      'assigned',
      'Тикет назначен исполнителю',
      'У обращения появился ответственный сотрудник.',
      NULL,
      NEW.status,
      auth.uid(),
      jsonb_build_object('assigned_to', NEW.assigned_to)
    );
  END IF;
  RETURN NEW;
END;
$$;

-- protect_published_song_idea_source: версия сервера (= репозиторий).
CREATE OR REPLACE FUNCTION public.protect_published_song_idea_source() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.song_ideas i WHERE i.id = OLD.idea_id AND i.is_published)
    AND (TG_OP = 'DELETE' OR NEW.editorial_status <> 'accepted') THEN
    RAISE EXCEPTION 'Нельзя удалить или снять принятие источника у опубликованной идеи; сначала архивируйте карточку';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

-- refresh_track_voting_totals: версия сервера (= репозиторий).
CREATE OR REPLACE FUNCTION public.refresh_track_voting_totals(p_track_id uuid, p_round_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_likes numeric;
  v_dislikes numeric;
  v_like_count integer;
  v_dislike_count integer;
  v_previous_bypass text;
BEGIN
  SELECT
    COALESCE(SUM(final_weight) FILTER (WHERE vote_type = 'like' AND revoked_at IS NULL), 0),
    COALESCE(SUM(final_weight) FILTER (WHERE vote_type = 'dislike' AND revoked_at IS NULL), 0),
    COUNT(*) FILTER (WHERE vote_type = 'like' AND revoked_at IS NULL)::integer,
    COUNT(*) FILTER (WHERE vote_type = 'dislike' AND revoked_at IS NULL)::integer
  INTO v_likes, v_dislikes, v_like_count, v_dislike_count
  FROM public.weighted_votes
  WHERE track_id = p_track_id AND voting_round_id = p_round_id;
  v_previous_bypass := current_setting('app.bypass_track_protection', true);
  PERFORM set_config('app.bypass_track_protection', 'true', true);
  UPDATE public.tracks
  SET weighted_likes_sum = v_likes,
      weighted_dislikes_sum = v_dislikes,
      voting_likes_count = v_like_count,
      voting_dislikes_count = v_dislike_count
  WHERE id = p_track_id AND voting_round_id = p_round_id;
  PERFORM set_config('app.bypass_track_protection', COALESCE(v_previous_bypass, ''), true);
END;
$$;

-- submit_track_for_moderation: версия сервера (= репозиторий).
CREATE OR REPLACE FUNCTION public.submit_track_for_moderation(p_track_id uuid, p_title text DEFAULT NULL::text, p_description text DEFAULT NULL::text) RETURNS public.tracks
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_track public.tracks%ROWTYPE;
  v_title text;
  v_from_status text;
  v_previous_bypass text;
BEGIN
  IF v_user_id IS NULL THEN RAISE EXCEPTION 'Необходимо войти в систему'; END IF;
  SELECT * INTO v_track FROM public.tracks
  WHERE id = p_track_id AND user_id = v_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Трек не найден'; END IF;
  IF v_track.moderation_status = 'pending' THEN RETURN v_track; END IF;
  IF COALESCE(v_track.moderation_status, 'none') NOT IN ('none', 'rejected') THEN
    RAISE EXCEPTION 'Трек нельзя отправить на модерацию из текущего статуса';
  END IF;
  IF COALESCE(btrim(v_track.audio_url), '') = '' THEN RAISE EXCEPTION 'У трека отсутствует аудиофайл'; END IF;
  IF v_track.source_type = 'uploaded' AND (
    NOT COALESCE(v_track.exclusive_distribution_accepted, false)
    OR v_track.exclusive_distribution_accepted_at IS NULL
    OR NULLIF(btrim(v_track.exclusive_distribution_terms_version), '') IS NULL
  ) THEN
    RAISE EXCEPTION 'Необходимо принять условия эксклюзивной дистрибуции';
  END IF;
  v_title := COALESCE(NULLIF(btrim(p_title), ''), NULLIF(btrim(v_track.title), ''));
  IF v_title IS NULL THEN RAISE EXCEPTION 'Укажите название трека'; END IF;
  v_from_status := COALESCE(v_track.moderation_status, 'none');
  v_previous_bypass := current_setting('app.bypass_track_protection', true);
  PERFORM set_config('app.bypass_track_protection', 'true', true);
  UPDATE public.tracks SET
    title = v_title,
    description = CASE WHEN p_description IS NULL THEN description ELSE NULLIF(btrim(p_description), '') END,
    status = 'pending', moderation_status = 'pending', is_public = false,
    moderation_rejection_reason = NULL, moderation_notes = NULL,
    moderation_reviewed_at = NULL, moderation_reviewed_by = NULL, updated_at = now()
  WHERE id = p_track_id RETURNING * INTO v_track;
  INSERT INTO public.moderation_events
    (track_id, track_user_id, actor_id, action, from_status, to_status, metadata)
  VALUES (
    v_track.id, v_track.user_id, v_user_id, 'submitted', v_from_status, 'pending',
    jsonb_build_object(
      'exclusive_distribution_accepted', v_track.exclusive_distribution_accepted,
      'exclusive_distribution_accepted_at', v_track.exclusive_distribution_accepted_at,
      'exclusive_distribution_terms_version', v_track.exclusive_distribution_terms_version
    )
  );
  PERFORM set_config('app.bypass_track_protection', COALESCE(v_previous_bypass, 'false'), true);
  RETURN v_track;
END;
$$;

-- 2. Триггеры, которые есть в локальной базе и нет на сервере.
-- set_ticket_number на public.support_tickets
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'set_ticket_number' AND tgrelid = 'public.support_tickets'::regclass) THEN
    EXECUTE $sql$CREATE TRIGGER set_ticket_number BEFORE INSERT ON public.support_tickets FOR EACH ROW EXECUTE FUNCTION public.generate_ticket_number();$sql$;
  END IF;
END
$reconcile$;

-- update_settings_updated_at на public.settings
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_settings_updated_at' AND tgrelid = 'public.settings'::regclass) THEN
    EXECUTE $sql$CREATE TRIGGER update_settings_updated_at BEFORE UPDATE ON public.settings FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();$sql$;
  END IF;
END
$reconcile$;

-- update_track_addons_updated_at на public.track_addons
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_track_addons_updated_at' AND tgrelid = 'public.track_addons'::regclass) THEN
    EXECUTE $sql$CREATE TRIGGER update_track_addons_updated_at BEFORE UPDATE ON public.track_addons FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();$sql$;
  END IF;
END
$reconcile$;

-- 3. Индексы, которые есть в локальной базе и нет на сервере.
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON public.notifications USING btree (user_id, is_read) WHERE (is_read = false);
CREATE INDEX IF NOT EXISTS idx_track_addons_service_id ON public.track_addons USING btree (addon_service_id);
CREATE INDEX IF NOT EXISTS idx_track_addons_track_id ON public.track_addons USING btree (track_id);
CREATE INDEX IF NOT EXISTS idx_tracks_suno_audio_id ON public.tracks USING btree (suno_audio_id);

-- 4. Ограничение суммы платежа: вводится миграцией 20260224140000_payment_security_hardening.sql,
--    на сервере есть, в локальной базе нет.
-- payments_amount_range
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_amount_range' AND conrelid = 'public.payments'::regclass) THEN
    EXECUTE $sql$ALTER TABLE ONLY public.payments ADD CONSTRAINT payments_amount_range CHECK (((amount >= (1)::numeric) AND (amount <= (150000)::numeric))) NOT VALID$sql$;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_amount_range' AND conrelid = 'public.payments'::regclass AND NOT convalidated)
     AND NOT EXISTS (SELECT 1 FROM public.payments WHERE amount IS NULL OR amount < 1 OR amount > 150000) THEN
    EXECUTE $sql$ALTER TABLE ONLY public.payments VALIDATE CONSTRAINT payments_amount_range$sql$;
  END IF;
END
$reconcile$;

-- 5. Платформа релиза по умолчанию: на сервере как в миграциях репозитория, в локальной базе иначе.
ALTER TABLE ONLY public.silk_releases ALTER COLUMN platforms SET DEFAULT ARRAY['Музыкальный лейбл Нота-Фея'::text];

-- 6. Комментарий функции refund_generation_failed: на сервере сохранён в неверной кодировке.
COMMENT ON FUNCTION public.refund_generation_failed(p_user_id uuid, p_amount integer, p_track_id uuid, p_description text) IS 'Атомарный возврат средств при ошибке генерации трека. Используется suno-callback.';
