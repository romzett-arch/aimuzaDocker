-- Привязка MAX к аккаунту сайта переживает обычный выход с сайта и сбрасывается только при
-- смене пароля. Прежде привязка сверялась со счётчиком сессий (session_version), а его двигают
-- и «Выйти», и смена пароля — выход с сайта отвязывал MAX. Теперь ведётся отдельный счётчик
-- password_version: его двигает триггер при каждом изменении пароля, каким бы маршрутом пароль
-- ни менялся, а привязка хранит его значение в credential_version.

-- Счётчик смен пароля аккаунта. Отсутствующее значение считается нулём.
CREATE OR REPLACE FUNCTION public.bump_password_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.encrypted_password IS DISTINCT FROM OLD.encrypted_password THEN
    NEW.raw_user_meta_data := jsonb_set(
      COALESCE(NEW.raw_user_meta_data, '{}'::jsonb),
      '{password_version}',
      to_jsonb(COALESCE(
        CASE WHEN COALESCE(OLD.raw_user_meta_data->>'password_version', '') ~ '^[0-9]+$'
             THEN (OLD.raw_user_meta_data->>'password_version')::bigint END,
        0) + 1),
      true);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_bump_password_version
  BEFORE UPDATE OF encrypted_password ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.bump_password_version();

-- Привязка помнит счётчик пароля на момент привязки.
ALTER TABLE public.max_chat_accounts ADD COLUMN IF NOT EXISTS credential_version integer;

-- Действующие привязки переносятся действующими, устаревшие остаются устаревшими:
-- -1 не совпадёт ни с одним значением счётчика.
UPDATE public.max_chat_accounts AS link
   SET credential_version = CASE
         WHEN link.session_version = COALESCE(CASE
                WHEN account.raw_user_meta_data->>'session_version' ~ '^[0-9]+$'
                THEN (account.raw_user_meta_data->>'session_version')::bigint END, 0)
           THEN 0 ELSE -1 END
  FROM auth.users AS account
 WHERE account.id = link.user_id AND link.credential_version IS NULL;

ALTER TABLE public.max_chat_accounts
  ALTER COLUMN credential_version SET DEFAULT 0,
  ALTER COLUMN credential_version SET NOT NULL;

COMMENT ON COLUMN public.max_chat_accounts.credential_version IS
  'password_version аккаунта на момент привязки; расхождение означает смену пароля после привязки.';
COMMENT ON COLUMN public.max_chat_accounts.session_version IS
  'Устаревшее поле прежнего правила (привязка сверялась со счётчиком сессий). Заполняется для отката к прежней версии шлюза и шлюзом не читается.';
