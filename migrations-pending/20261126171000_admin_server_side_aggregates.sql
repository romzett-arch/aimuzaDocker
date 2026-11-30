-- Серверные агрегаты для статистики админ-панели.
--
-- Экраны админки считали показатели в браузере из сырых строк таблиц: показы рекламы
-- за период, логи генераций, все обращения поддержки, все релизы. Такие выборки не
-- ограничены по строкам и при росте таблиц молча обрезаются лимитом PostgREST —
-- цифры занижаются без всякой ошибки. Теперь база сама считает суммы и счётчики,
-- а клиент получает готовый небольшой набор.
--
-- Права прежние: агрегат выполняется с правами вызвавшего (SECURITY INVOKER), правила
-- на уровне строк применяются так же, как к прежним выборкам строк.
-- Дни считаются по Москве.

-- 1. Реклама за период: показы и клики — всего, по дням, устройствам и местам показа.
--    «Видимым» считается показ дольше 1000 мс.
CREATE OR REPLACE FUNCTION public.admin_get_ad_analytics(p_from timestamptz)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  WITH period AS (
    SELECT i.clicked_at, i.view_duration_ms, i.device_type, i.slot_id, i.viewed_at
    FROM public.ad_impressions i
    WHERE i.viewed_at >= p_from
  )
  SELECT jsonb_build_object(
    'impressions', (SELECT count(*) FROM period),
    'clicks', (SELECT count(*) FROM period WHERE clicked_at IS NOT NULL),
    'viewable', (SELECT count(*) FROM period WHERE coalesce(view_duration_ms, 0) > 1000),
    'by_day', coalesce((
      SELECT jsonb_agg(jsonb_build_object('day', day, 'impressions', impressions, 'clicks', clicks) ORDER BY day)
      FROM (
        SELECT (viewed_at AT TIME ZONE 'Europe/Moscow')::date AS day,
               count(*) AS impressions,
               count(*) FILTER (WHERE clicked_at IS NOT NULL) AS clicks
        FROM period GROUP BY 1
      ) d
    ), '[]'::jsonb),
    'by_device', coalesce((
      SELECT jsonb_agg(jsonb_build_object('device', device, 'impressions', impressions, 'clicks', clicks) ORDER BY impressions DESC)
      FROM (
        SELECT coalesce(nullif(device_type, ''), 'unknown') AS device,
               count(*) AS impressions,
               count(*) FILTER (WHERE clicked_at IS NOT NULL) AS clicks
        FROM period GROUP BY 1
      ) d
    ), '[]'::jsonb),
    'by_slot', coalesce((
      SELECT jsonb_agg(jsonb_build_object('slot_id', slot_id, 'impressions', impressions, 'clicks', clicks) ORDER BY impressions DESC)
      FROM (
        SELECT coalesce(slot_id::text, 'unknown') AS slot_id,
               count(*) AS impressions,
               count(*) FILTER (WHERE clicked_at IS NOT NULL) AS clicks
        FROM period GROUP BY 1
      ) s
    ), '[]'::jsonb)
  );
$$;

-- 2. Генерации: выручка, возвраты и затраты в кредитах по дням (завершённые генерации).
CREATE OR REPLACE FUNCTION public.admin_get_generation_finance_daily(p_from timestamptz)
RETURNS TABLE(day date, revenue numeric, refund numeric, base_cost_credits numeric)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT (g.created_at AT TIME ZONE 'Europe/Moscow')::date AS day,
         coalesce(sum(coalesce(nullif(g.sale_price_rub, 0), nullif(g.cost_rub, 0), 0)), 0),
         coalesce(sum(coalesce(g.refund_rub, 0)), 0),
         coalesce(sum(coalesce(g.base_cost_credits, 0)), 0)
  FROM public.generation_logs g
  WHERE g.created_at >= p_from AND g.status = 'completed'
  GROUP BY 1
  ORDER BY 1;
$$;

-- 3. Генерации по часам: сколько всего, завершено и с ошибкой.
CREATE OR REPLACE FUNCTION public.admin_get_generation_hourly(p_from timestamptz)
RETURNS TABLE(hour_start timestamptz, total bigint, completed bigint, failed bigint)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT date_trunc('hour', g.created_at),
         count(*),
         count(*) FILTER (WHERE g.status = 'completed'),
         count(*) FILTER (WHERE g.status = 'failed')
  FROM public.generation_logs g
  WHERE g.created_at >= p_from
  GROUP BY 1
  ORDER BY 1;
$$;

-- 4. Дополнительные услуги: сколько заказов по каждой услуге (завершённые, с ошибкой, в работе, в ожидании).
CREATE OR REPLACE FUNCTION public.admin_get_addon_breakdown()
RETURNS TABLE(service_name text, total bigint)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT coalesce(nullif(s.name_ru, ''), 'Другое'),
         count(*)
  FROM public.track_addons a
  LEFT JOIN public.addon_services s ON s.id = a.addon_service_id
  WHERE a.status IN ('completed', 'failed', 'processing', 'pending')
  GROUP BY 1
  ORDER BY 2 DESC, 1;
$$;

-- 5. Обращения поддержки: количество по статусам.
CREATE OR REPLACE FUNCTION public.admin_get_support_ticket_counts()
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT jsonb_build_object(
    'total', count(*),
    'open', count(*) FILTER (WHERE t.status = 'open'),
    'in_progress', count(*) FILTER (WHERE t.status = 'in_progress'),
    'waiting_response', count(*) FILTER (WHERE t.status = 'waiting_response'),
    'resolved', count(*) FILTER (WHERE t.status = 'resolved'),
    'closed', count(*) FILTER (WHERE t.status = 'closed')
  )
  FROM public.support_tickets t;
$$;

-- 6. Релизы: количество по статусам, число открытых запросов и размер очереди на решение.
--    Очередь на решение — релизы в работе у лейбла плюс релизы с открытым запросом автора.
CREATE OR REPLACE FUNCTION public.admin_get_silk_release_counts()
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  WITH by_status AS (
    SELECT r.status, count(*) AS n
    FROM public.silk_releases r
    GROUP BY 1
  ),
  actionable AS (
    SELECT r.id
    FROM public.silk_releases r
    WHERE r.status IN ('submitted', 'approved', 'sending', 'sent_to_silk')
    UNION
    SELECT q.release_id
    FROM public.silk_release_requests q
    WHERE q.status = 'open'
  )
  SELECT coalesce((SELECT jsonb_object_agg(status, n) FROM by_status), '{}'::jsonb)
         || jsonb_build_object(
              'total', (SELECT coalesce(sum(n), 0) FROM by_status),
              'open_requests', (SELECT count(*) FROM public.silk_release_requests WHERE status = 'open'),
              'pending', (SELECT count(*) FROM actionable)
            );
$$;
