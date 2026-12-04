-- Одноразовые коды подтверждения действий администратора.
-- Код выпускает шлюз (API), бот AIMUZA доставляет его личным сообщением в MAX. Здесь хранится
-- только отпечаток кода, привязанный к администратору, действию и его предмету. Код живёт
-- 5 минут и тратится одним действием; для управления базой успешный код открывает сеанс на 10 минут.
CREATE TABLE IF NOT EXISTS public.admin_one_time_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  purpose text NOT NULL,
  subject text NOT NULL DEFAULT '',
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  session_hash text,
  session_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.admin_one_time_codes IS
  'Одноразовые коды подтверждения действий администратора (доставка — бот AIMUZA в MAX). Хранится отпечаток кода.';

CREATE INDEX IF NOT EXISTS admin_one_time_codes_user_purpose_idx
  ON public.admin_one_time_codes (user_id, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_one_time_codes_session_idx
  ON public.admin_one_time_codes (session_hash) WHERE session_hash IS NOT NULL;

ALTER TABLE public.admin_one_time_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_one_time_codes FROM PUBLIC, anon, authenticated;

-- Атомарно забирает одну попытку ввода: параллельные запросы не обойдут лимит попыток.
-- Возвращает номер попытки или NULL, когда лимит исчерпан.
CREATE OR REPLACE FUNCTION public.admin_otp_take_attempt(p_code_id uuid, p_max_attempts integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  taken integer;
BEGIN
  UPDATE public.admin_one_time_codes
     SET attempts = attempts + 1
   WHERE id = p_code_id AND attempts < p_max_attempts
   RETURNING attempts INTO taken;
  RETURN taken;
END;
$$;

-- Тратит код одним действием. С отпечатком токена сеанса превращает ту же строку в сеанс.
CREATE OR REPLACE FUNCTION public.admin_otp_consume(p_code_id uuid, p_session_hash text, p_session_seconds integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  changed integer;
BEGIN
  UPDATE public.admin_one_time_codes
     SET consumed_at = now(),
         session_hash = p_session_hash,
         session_expires_at = CASE WHEN p_session_hash IS NULL THEN NULL
                                  ELSE now() + make_interval(secs => p_session_seconds) END
   WHERE id = p_code_id AND consumed_at IS NULL AND expires_at > now();
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_otp_take_attempt(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_otp_consume(uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_otp_take_attempt(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_otp_consume(uuid, text, integer) TO service_role;
