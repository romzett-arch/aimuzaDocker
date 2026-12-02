CREATE VIEW public.admin_gateway_topups AS
SELECT p.id, p.user_id, p.amount, p.status, p.payment_system,
       COALESCE(
         p.provider_paid_at,
         CASE WHEN p.status = 'refunded' THEN (
           SELECT min(t.created_at) FROM public.balance_transactions t
           WHERE t.reference_id = p.id AND t.user_id = p.user_id
             AND t.reference_type = 'payment' AND t.type = 'topup'
         ) ELSE p.updated_at END,
         p.created_at
       ) AS paid_at,
       CASE WHEN p.status = 'refunded' THEN COALESCE(p.updated_at, p.created_at) END AS refunded_at
FROM public.payments p
WHERE p.payment_system IN ('robokassa', 'yookassa')
  AND p.status IN ('completed', 'succeeded', 'refunded')
  AND p.amount > 0;

REVOKE ALL ON public.admin_gateway_topups FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.admin_list_cash_topups(p_from timestamptz, p_offset integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'access_denied';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(to_jsonb(row) ORDER BY row.paid_at DESC NULLS LAST, row.id DESC)
    FROM (
      SELECT t.id, t.user_id, t.amount, t.status, t.payment_system, t.paid_at,
             p.username
      FROM public.admin_gateway_topups t
      LEFT JOIN public.profiles p ON p.user_id = t.user_id
      WHERE p_from IS NULL OR t.paid_at >= p_from
      ORDER BY t.paid_at DESC NULLS LAST, t.id DESC
      LIMIT 51 OFFSET GREATEST(p_offset, 0)
    ) row
  ), '[]'::jsonb);
END;
$$;

CREATE FUNCTION public.admin_reset_monetization_dashboard()
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_reset_at timestamptz := clock_timestamp();
BEGIN
  IF v_actor IS NULL OR NOT public.is_admin(v_actor) THEN
    RAISE EXCEPTION 'access_denied';
  END IF;

  INSERT INTO public.system_settings (key, value, description, updated_at)
  VALUES (
    'monetization_dashboard_reset',
    jsonb_build_object('reset_at', v_reset_at, 'reset_by', v_actor),
    'Точка отсечения финансовой статистики административного дашборда',
    v_reset_at
  )
  ON CONFLICT (key) DO UPDATE
  SET value = jsonb_build_object('reset_at', clock_timestamp(), 'reset_by', v_actor),
      updated_at = clock_timestamp()
  RETURNING (value->>'reset_at')::timestamptz INTO v_reset_at;

  RETURN v_reset_at;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_cash_topups(timestamptz, integer),
  public.admin_reset_monetization_dashboard() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_list_cash_topups(timestamptz, integer),
  public.admin_reset_monetization_dashboard() TO authenticated;

CREATE OR REPLACE FUNCTION public.get_admin_monetization_dashboard(p_days integer DEFAULT 30)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_caller UUID := auth.uid();
  v_days INTEGER := GREATEST(1, LEAST(COALESCE(p_days,30),3650));
  v_from TIMESTAMPTZ := date_trunc('day', timezone('Europe/Moscow',now()) - (v_days-1)*interval '1 day') AT TIME ZONE 'Europe/Moscow';
  v_reset_at TIMESTAMPTZ;
BEGIN
  IF v_caller IS NULL OR NOT public.is_admin(v_caller) THEN RAISE EXCEPTION 'access_denied'; END IF;

  SELECT NULLIF(value->>'reset_at','')::timestamptz
  INTO v_reset_at
  FROM public.system_settings
  WHERE key='monetization_dashboard_reset';

  v_from := GREATEST(v_from, COALESCE(v_reset_at, v_from));

  RETURN (
    WITH cash AS (
      SELECT COALESCE(SUM(amount) FILTER (WHERE paid_at>=v_from),0) cash_inflow,
             COALESCE(SUM(amount) FILTER (WHERE refunded_at>=v_from),0) cash_refunds,
             COUNT(*) FILTER (WHERE paid_at>=v_from) topup_count
      FROM public.admin_gateway_topups WHERE paid_at>=v_from OR refunded_at>=v_from
    ), wallet_rows AS (
      SELECT * FROM public.balance_transactions
      WHERE created_at>=v_from AND amount<0 AND type NOT IN ('refund','payout_hold')
    ), wallet AS (
      SELECT COALESCE(SUM(ABS(amount)),0)::BIGINT internal_consumption, COUNT(*)::BIGINT paid_operations,
             COALESCE(SUM(ABS(amount)) FILTER (WHERE type NOT IN (
               'debit','generation','forum_ai','addon_service','lyrics_gen','purchase',
               'track_deposit','lyrics_deposit','video','contest_entry_fee','item_purchase'
             )),0)::BIGINT unclassified_amount,
             COUNT(*) FILTER (WHERE type NOT IN (
               'debit','generation','forum_ai','addon_service','lyrics_gen','purchase',
               'track_deposit','lyrics_deposit','video','contest_entry_fee','item_purchase'
             ))::BIGINT unclassified_count
      FROM wallet_rows
    ), marketplace AS (
      SELECT COALESCE(SUM(platform_fee) FILTER (WHERE status<>'refunded' AND created_at>=v_from),0)::BIGINT fee,
             COALESCE(SUM(net_amount) FILTER (WHERE status IN ('pending','available') AND created_at>=v_from),0)::BIGINT seller_liability
      FROM public.seller_earnings
    ), costs AS (
      SELECT COALESCE(SUM(cost_rub) FILTER (WHERE status='completed'),0)::NUMERIC generation_cost,
             COUNT(*) FILTER (WHERE status='completed') completed_generations,
             COUNT(*) FILTER (WHERE status='failed') failed_generations
      FROM public.generation_logs WHERE created_at>=v_from
    ), service_charges AS (
      SELECT metadata->>'service_name' name,COUNT(*)::BIGINT charged,SUM(ABS(amount))::BIGINT revenue_rub
      FROM wallet_rows WHERE NULLIF(metadata->>'service_name','') IS NOT NULL GROUP BY metadata->>'service_name'
    ), track_ops AS (
      SELECT s.name,COUNT(ta.id)::BIGINT total,
             COUNT(ta.id) FILTER (WHERE ta.status='completed')::BIGINT completed,
             COUNT(ta.id) FILTER (WHERE ta.status='failed')::BIGINT failed
      FROM public.addon_services s LEFT JOIN public.track_addons ta ON ta.addon_service_id=s.id AND ta.created_at>=v_from
      GROUP BY s.name
    ), addon_stats AS (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'name',s.name,'name_ru',s.name_ru,'price_rub',s.price_rub,
        'total',GREATEST(COALESCE(o.total,0),COALESCE(sc.charged,0)),
        'charged',COALESCE(sc.charged,0),'completed',COALESCE(o.completed,0),
        'failed',COALESCE(o.failed,0),'revenue_rub',COALESCE(sc.revenue_rub,0)
      ) ORDER BY s.sort_order,s.name),'[]'::jsonb) data
      FROM public.addon_services s LEFT JOIN service_charges sc ON sc.name=s.name LEFT JOIN track_ops o ON o.name=s.name
    )
    SELECT jsonb_build_object(
      'periodDays',v_days,'periodFrom',v_from,'resetAt',v_reset_at,
      'cashInflow',c.cash_inflow,'cashRefunds',c.cash_refunds,'netCashRevenue',c.cash_inflow-c.cash_refunds,
      'topupRevenue',c.cash_inflow,'topupCount',c.topup_count,
      'internalConsumption',w.internal_consumption,'platformRevenue',w.internal_consumption+m.fee,
      'unclassifiedAmount',w.unclassified_amount,'unclassifiedCount',w.unclassified_count,
      'marketplaceFeeRevenue',m.fee,'sellerLiability',m.seller_liability,
      'completedGenerations',co.completed_generations,'failedGenerations',co.failed_generations,
      'paidOperations',w.paid_operations,'actualGenerationCost',co.generation_cost,'addonStats',a.data
    ) FROM cash c CROSS JOIN wallet w CROSS JOIN marketplace m CROSS JOIN costs co CROSS JOIN addon_stats a
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_issue_promo_codes(p_campaign_id uuid, p_config jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := promotions.require_admin();
  campaign promotions.campaigns%ROWTYPE;
  mode text := p_config->>'mode';
  code_count integer := CASE WHEN mode = 'single' THEN (p_config->>'count')::integer ELSE 1 END;
  code_limit integer := CASE WHEN mode = 'public' THEN (p_config->>'limit')::integer ELSE 1 END;
  target uuid := CASE WHEN mode = 'personal' THEN NULLIF(p_config->>'target','')::uuid END;
  custom_code text := NULLIF(upper(btrim(p_config->>'code')),'');
  new_code text;
  issued jsonb := '[]';
BEGIN
  SELECT * INTO campaign FROM promotions.campaigns WHERE id = p_campaign_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND OR campaign.redeem_until <= now() THEN RAISE EXCEPTION 'Кампания недоступна'; END IF;
  IF mode IS NULL OR mode NOT IN ('public','single','personal')
    OR code_count IS NULL OR code_count NOT BETWEEN 1 AND LEAST(500,campaign.activation_limit)
    OR code_limit IS NULL OR code_limit NOT BETWEEN 1 AND campaign.activation_limit THEN
    RAISE EXCEPTION 'Проверьте параметры выпуска кодов';
  END IF;
  IF mode = 'personal' AND (target IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id=target)) THEN
    RAISE EXCEPTION 'Аккаунт не найден';
  END IF;
  IF custom_code IS NOT NULL AND code_count <> 1 THEN
    RAISE EXCEPTION 'Для ручного ввода можно выпустить только один код';
  END IF;
  IF custom_code IS NOT NULL AND custom_code !~ '^[A-Z0-9][A-Z0-9-]{3,39}$' THEN
    RAISE EXCEPTION 'Код должен содержать от 4 до 40 латинских букв, цифр или дефисов';
  END IF;

  FOR i IN 1..code_count LOOP
    new_code := COALESCE(custom_code,'AIMUZA-' || upper(encode(public.gen_random_bytes(10),'hex')));
    -- The short and full brand spellings share the same suffix for issued codes.
    IF new_code ~ '^AIM(UZA)?-[A-F0-9]{20}$' THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('promo-suffix:' || right(new_code,20), 0));
      IF EXISTS (SELECT 1 FROM promotions.codes WHERE digest IN (
        encode(public.digest('AIM-' || right(new_code,20),'sha256'),'hex'),
        encode(public.digest('AIMUZA-' || right(new_code,20),'sha256'),'hex')
      )) THEN
        RAISE EXCEPTION 'Код уже существует. Введите другой код или повторите генерацию';
      END IF;
    END IF;
    INSERT INTO promotions.codes(campaign_id,digest,hint,mode,target_user_id,activation_limit)
    VALUES (campaign.id,encode(public.digest(new_code,'sha256'),'hex'),
            '…' || right(new_code,4),mode,target,code_limit)
    ON CONFLICT (digest) DO NOTHING;
    IF NOT FOUND THEN RAISE EXCEPTION 'Код уже существует. Введите другой код или повторите генерацию'; END IF;
    issued := issued || jsonb_build_array(new_code);
  END LOOP;
  INSERT INTO promotions.admin_events(campaign_id,actor,action,detail)
  VALUES (campaign.id,actor,'codes_issued',jsonb_build_object('mode',mode,'count',code_count));
  RETURN issued;
END $$;
