-- Продолжение 20261206120200: у renew_expired_subscriptions право EXECUTE осталось
-- у PUBLIC, поэтому отзыв только у authenticated не закрывал прямой вызов из базы.
REVOKE ALL ON FUNCTION public.renew_expired_subscriptions() FROM PUBLIC;
