-- Получатели рассылки — постранично, с именем и признаком отписки в одном ответе.
--
-- Прежний get_user_emails отдаёт всех пользователей одной порцией и после 1000 строк
-- обрезается лимитом PostgREST: при росте базы часть получателей молча выпадала бы
-- из рассылки. Старая функция остаётся для совместимости; экран рассылки
-- читает получателей порциями через admin_list_mailing_recipients.

CREATE OR REPLACE FUNCTION public.admin_list_mailing_recipients(
  p_page integer DEFAULT 0,
  p_per_page integer DEFAULT 500
)
RETURNS TABLE(user_id uuid, email text, username text, unsubscribed boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'auth'
AS $$
DECLARE
  v_page_size integer := greatest(1, least(coalesce(p_per_page, 500), 1000));
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Недостаточно прав';
  END IF;

  RETURN QUERY
  SELECT u.id, u.email::text, p.username, coalesce(p.email_unsubscribed, false)
  FROM auth.users u
  LEFT JOIN public.profiles p ON p.user_id = u.id
  ORDER BY u.email
  LIMIT v_page_size
  OFFSET greatest(0, coalesce(p_page, 0)) * v_page_size;
END;
$$;
