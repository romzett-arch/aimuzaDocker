-- Запросы подтверждения авторских прав.
--
-- Таблица copyright_requests давно пересоздана в другом виде (description, evidence_urls, response,
-- reviewed_by, reviewed_at), а три функции из 20260802153000_moderation_state_machine продолжали писать
-- в прежние колонки (moderator_id, request_reason, plagiarism_data, user_response, user_documents,
-- moderator_decision, responded_at, resolved_at, resolved_by). Каждый вызов заканчивался ошибкой
-- «column ... does not exist»: модератор не мог запросить права, пользователь — ответить, модератор —
-- принять решение.
--
-- Недостающие данные возвращаем четырьмя пустыми колонками и приводим функции к текущей таблице.
-- Существующие строки не меняются; проверки прав, смена статусов трека и уведомления — прежние.

ALTER TABLE public.copyright_requests ADD COLUMN IF NOT EXISTS requested_by uuid;
ALTER TABLE public.copyright_requests ADD COLUMN IF NOT EXISTS plagiarism_data jsonb;
ALTER TABLE public.copyright_requests ADD COLUMN IF NOT EXISTS responded_at timestamp with time zone;
ALTER TABLE public.copyright_requests ADD COLUMN IF NOT EXISTS decision_notes text;

COMMENT ON COLUMN public.copyright_requests.requested_by IS 'Модератор, который запросил подтверждение авторских прав';
COMMENT ON COLUMN public.copyright_requests.description IS 'Причина запроса — что именно должен подтвердить автор трека';
COMMENT ON COLUMN public.copyright_requests.evidence_urls IS 'Ссылки на документы, которые приложил автор трека в ответ на запрос';
COMMENT ON COLUMN public.copyright_requests.plagiarism_data IS 'Результат проверки на совпадения, приложенный модератором к запросу';
COMMENT ON COLUMN public.copyright_requests.response IS 'Ответ автора трека на запрос';
COMMENT ON COLUMN public.copyright_requests.responded_at IS 'Когда автор трека ответил на запрос';
COMMENT ON COLUMN public.copyright_requests.decision_notes IS 'Комментарий модератора к решению';
COMMENT ON COLUMN public.copyright_requests.reviewed_by IS 'Модератор, который принял решение по запросу';
COMMENT ON COLUMN public.copyright_requests.reviewed_at IS 'Когда по запросу принято решение';

CREATE OR REPLACE FUNCTION public.request_track_copyright_evidence(p_track_id uuid, p_reason text, p_plagiarism_data jsonb DEFAULT NULL::jsonb) RETURNS public.copyright_requests
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE v_actor uuid := auth.uid(); v_track public.tracks%ROWTYPE; v_request public.copyright_requests%ROWTYPE;
BEGIN
  IF v_actor IS NULL OR NOT (public.is_admin(v_actor) OR public.has_permission(v_actor, 'moderation')) THEN RAISE EXCEPTION 'Требуются права модератора'; END IF;
  IF COALESCE(btrim(p_reason), '') = '' THEN RAISE EXCEPTION 'Укажите причину запроса'; END IF;
  SELECT * INTO v_track FROM public.tracks WHERE id = p_track_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Трек не найден'; END IF;
  IF v_track.moderation_status NOT IN ('pending', 'voting') THEN RAISE EXCEPTION 'Запрос нельзя создать из текущего статуса'; END IF;
  IF EXISTS (SELECT 1 FROM public.copyright_requests WHERE track_id=p_track_id AND status IN ('pending','responded')) THEN RAISE EXCEPTION 'По треку уже есть активный запрос'; END IF;
  INSERT INTO public.copyright_requests(track_id,user_id,type,status,description,evidence_urls,plagiarism_data,requested_by)
  VALUES (p_track_id,v_track.user_id,'copyright','pending',btrim(p_reason),'[]'::jsonb,p_plagiarism_data,v_actor) RETURNING * INTO v_request;
  UPDATE public.tracks SET moderation_status='copyright_pending',is_public=false,updated_at=now() WHERE id=p_track_id;
  INSERT INTO public.moderation_events(track_id,track_user_id,actor_id,action,from_status,to_status,reason)
  VALUES(p_track_id,v_track.user_id,v_actor,'copyright_requested',v_track.moderation_status,'copyright_pending',btrim(p_reason));
  INSERT INTO public.notifications(user_id,type,title,message,actor_id,target_type,target_id)
  VALUES(v_track.user_id,'copyright_request','Запрос подтверждения авторских прав',format('Предоставьте доказательства авторских прав для трека "%s".',v_track.title),v_actor,'copyright_request',v_request.id);
  RETURN v_request;
END; $$;

CREATE OR REPLACE FUNCTION public.respond_copyright_request(p_request_id uuid, p_response text, p_documents text[] DEFAULT ARRAY[]::text[]) RETURNS public.copyright_requests
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE v_actor uuid:=auth.uid(); v_request public.copyright_requests%ROWTYPE; v_title text; v_recipient uuid;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Необходимо войти в систему'; END IF;
  IF COALESCE(btrim(p_response),'')='' THEN RAISE EXCEPTION 'Введите ответ'; END IF;
  SELECT * INTO v_request FROM public.copyright_requests WHERE id=p_request_id AND user_id=v_actor FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Запрос не найден'; END IF;
  IF v_request.status<>'pending' THEN RAISE EXCEPTION 'На этот запрос уже был дан ответ'; END IF;
  UPDATE public.copyright_requests
     SET status='responded',response=btrim(p_response),evidence_urls=to_jsonb(COALESCE(p_documents,ARRAY[]::text[])),responded_at=now(),updated_at=now()
   WHERE id=p_request_id RETURNING * INTO v_request;
  SELECT title INTO v_title FROM public.tracks WHERE id=v_request.track_id;
  INSERT INTO public.moderation_events(track_id,track_user_id,actor_id,action,from_status,to_status)
  VALUES(v_request.track_id,v_request.user_id,v_actor,'copyright_responded','copyright_pending','copyright_pending');
  -- Уведомление уходит модератору, который запросил права; для старых строк без автора запроса — тому, кто указан в reviewed_by.
  v_recipient:=COALESCE(v_request.requested_by,v_request.reviewed_by);
  IF v_recipient IS NOT NULL THEN
    INSERT INTO public.notifications(user_id,type,title,message,actor_id,target_type,target_id)
    VALUES(v_recipient,'copyright_response','Получен ответ на запрос авторских прав',format('Получен ответ по треку "%s".',v_title),v_actor,'copyright_request',v_request.id);
  END IF;
  RETURN v_request;
END; $$;

CREATE OR REPLACE FUNCTION public.resolve_copyright_request(p_request_id uuid, p_decision text, p_notes text DEFAULT NULL::text) RETURNS public.copyright_requests
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE v_actor uuid:=auth.uid(); v_request public.copyright_requests%ROWTYPE; v_track public.tracks%ROWTYPE;
BEGIN
  IF v_actor IS NULL OR NOT (public.is_admin(v_actor) OR public.has_permission(v_actor,'moderation')) THEN RAISE EXCEPTION 'Требуются права модератора'; END IF;
  IF p_decision NOT IN ('approved','rejected') THEN RAISE EXCEPTION 'Некорректное решение'; END IF;
  SELECT * INTO v_request FROM public.copyright_requests WHERE id=p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Запрос не найден'; END IF;
  IF v_request.status<>'responded' THEN RAISE EXCEPTION 'Запрос ещё не готов к решению или уже закрыт'; END IF;
  SELECT * INTO v_track FROM public.tracks WHERE id=v_request.track_id FOR UPDATE;
  UPDATE public.copyright_requests SET status=p_decision,decision_notes=NULLIF(btrim(p_notes),''),reviewed_by=v_actor,reviewed_at=now(),updated_at=now()
  WHERE id=p_request_id RETURNING * INTO v_request;
  IF p_decision='approved' THEN
    UPDATE public.tracks SET moderation_status='pending',copyright_check_status='clean',plagiarism_check_status='clean',is_public=false,updated_at=now() WHERE id=v_track.id;
  ELSE
    UPDATE public.tracks SET moderation_status='rejected',moderation_rejection_reason='Не удалось подтвердить авторские права',moderation_reviewed_by=v_actor,moderation_reviewed_at=now(),is_public=false,updated_at=now() WHERE id=v_track.id;
  END IF;
  INSERT INTO public.moderation_events(track_id,track_user_id,actor_id,action,from_status,to_status,notes)
  VALUES(v_track.id,v_track.user_id,v_actor,CASE WHEN p_decision='approved' THEN 'copyright_approved' ELSE 'copyright_rejected' END,'copyright_pending',CASE WHEN p_decision='approved' THEN 'pending' ELSE 'rejected' END,NULLIF(btrim(p_notes),''));
  INSERT INTO public.notifications(user_id,type,title,message,actor_id,target_type,target_id)
  VALUES(v_track.user_id,CASE WHEN p_decision='approved' THEN 'copyright_approved' ELSE 'copyright_rejected' END,CASE WHEN p_decision='approved' THEN 'Авторские права подтверждены' ELSE 'Авторские права не подтверждены' END,format('Решение по треку "%s" принято.',v_track.title),v_actor,'track',v_track.id);
  RETURN v_request;
END; $$;
