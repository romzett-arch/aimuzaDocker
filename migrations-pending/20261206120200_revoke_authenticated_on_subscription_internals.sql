-- Внутренние функции подписок не должны быть доступны роли authenticated.
-- Шлюз не пропускает их имена (403 RPC_FORBIDDEN), но прямой EXECUTE в базе остался:
-- у subscribe_to_plan_unlocked — от гранта до переименования, у renew_expired_subscriptions —
-- после отзыва 20260302176000. subscribe_to_plan — SECURITY DEFINER и вызывает
-- внутреннюю функцию от владельца; продление вызывают API и радио владельцем базы.
REVOKE ALL ON FUNCTION public.subscribe_to_plan_unlocked(p_user_id uuid, p_plan_id uuid, p_period_type text) FROM authenticated;
REVOKE ALL ON FUNCTION public.renew_expired_subscriptions() FROM authenticated;
