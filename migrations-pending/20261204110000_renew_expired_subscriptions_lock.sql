-- Автопродление подписок запускается сервисом шлюза (subscription-renewal.js).
-- Функция переписана без изменений в логике; добавлена только блокировка на транзакцию,
-- чтобы повторные и ручные запуски не списали один период дважды.
CREATE OR REPLACE FUNCTION public.renew_expired_subscriptions()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_rec RECORD;
  v_plan RECORD;
  v_price INTEGER;
  v_balance INTEGER;
  v_new_balance INTEGER;
  v_period_end TIMESTAMPTZ;
  v_renewed INTEGER := 0;
  v_past_due INTEGER := 0;
  v_expired INTEGER := 0;
BEGIN
  -- Одно продление в один момент времени: параллельный запуск списал бы тот же период дважды.
  PERFORM pg_advisory_xact_lock(hashtext('renew_expired_subscriptions'));
  -- 1. Автопродление: active + auto_renew + период истёк
  FOR v_rec IN
    SELECT us.*, sp.price_monthly, sp.price_yearly, sp.tier_key, sp.ad_free, sp.name_ru
    FROM public.user_subscriptions us
    JOIN public.subscription_plans sp ON sp.id = us.plan_id
    WHERE us.status = 'active'
      AND us.auto_renew = true
      AND us.current_period_end <= now()
  LOOP
    v_price := CASE WHEN v_rec.period_type = 'yearly' THEN v_rec.price_yearly ELSE v_rec.price_monthly END;

    SELECT balance INTO v_balance FROM public.profiles WHERE user_id = v_rec.user_id FOR UPDATE;

    IF v_balance >= v_price THEN
      -- Списать и продлить
      UPDATE public.profiles SET balance = balance - v_price WHERE user_id = v_rec.user_id
        RETURNING balance INTO v_new_balance;

      v_period_end := CASE WHEN v_rec.period_type = 'yearly'
        THEN v_rec.current_period_end + INTERVAL '1 year'
        ELSE v_rec.current_period_end + INTERVAL '1 month'
      END;

      UPDATE public.user_subscriptions
        SET current_period_start = v_rec.current_period_end,
            current_period_end = v_period_end
        WHERE id = v_rec.id;

      INSERT INTO public.balance_transactions
        (user_id, amount, type, description, balance_before, balance_after)
      VALUES
        (v_rec.user_id, -v_price, 'purchase',
         'Автопродление подписки ' || v_rec.name_ru,
         v_new_balance + v_price, v_new_balance);

      INSERT INTO public.subscription_events
        (user_id, subscription_id, event_type, plan_id, amount)
      VALUES (v_rec.user_id, v_rec.id, 'renewed', v_rec.plan_id, v_price);

      -- Обновить ad_free_until
      IF v_rec.ad_free THEN
        UPDATE public.profiles
          SET ad_free_until = GREATEST(COALESCE(ad_free_until, now()), v_period_end)
          WHERE user_id = v_rec.user_id;
      END IF;

      v_renewed := v_renewed + 1;
    ELSE
      -- Недостаточно средств — past_due
      UPDATE public.user_subscriptions SET status = 'past_due' WHERE id = v_rec.id;

      INSERT INTO public.subscription_events
        (user_id, subscription_id, event_type, plan_id, metadata)
      VALUES (v_rec.user_id, v_rec.id, 'past_due', v_rec.plan_id,
        jsonb_build_object('balance', v_balance, 'required', v_price));

      v_past_due := v_past_due + 1;
    END IF;
  END LOOP;

  -- 2. Экспирация: past_due > 3 дней
  FOR v_rec IN
    SELECT us.*
    FROM public.user_subscriptions us
    WHERE us.status = 'past_due'
      AND us.current_period_end <= now() - INTERVAL '3 days'
  LOOP
    UPDATE public.user_subscriptions SET status = 'expired' WHERE id = v_rec.id;

    INSERT INTO public.subscription_events
      (user_id, subscription_id, event_type, plan_id)
    VALUES (v_rec.user_id, v_rec.id, 'expired', v_rec.plan_id);

    v_expired := v_expired + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'renewed', v_renewed,
    'past_due', v_past_due,
    'expired', v_expired
  );
END;
$function$;
