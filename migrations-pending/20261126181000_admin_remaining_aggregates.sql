-- Keep counts and sums in PostgreSQL so PostgREST cannot truncate their inputs.
CREATE OR REPLACE FUNCTION public.admin_get_store_stats()
RETURNS TABLE(active_listings bigint, platform_fees numeric)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
AS $$
  SELECT (SELECT count(*) FROM public.store_items WHERE item_type = 'lyrics' AND is_active),
         (SELECT coalesce(sum(platform_fee), 0) FROM public.seller_earnings);
$$;

CREATE OR REPLACE FUNCTION public.admin_get_forum_overview(p_week_start timestamptz)
RETURNS TABLE(total_topics bigint, total_posts bigint, total_users bigint, total_views bigint, week_topics bigint, week_posts bigint)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
AS $$
  SELECT t.total, p.total, (SELECT count(*) FROM public.forum_user_stats), t.views, t.week_total, p.week_total
  FROM (
    SELECT count(*) AS total, coalesce(sum(views_count), 0)::bigint AS views,
           count(*) FILTER (WHERE created_at >= p_week_start) AS week_total
    FROM public.forum_topics
  ) t
  CROSS JOIN (
    SELECT count(*) AS total, count(*) FILTER (WHERE created_at >= p_week_start) AS week_total
    FROM public.forum_posts
  ) p;
$$;

CREATE OR REPLACE FUNCTION public.admin_get_forum_activity(p_end_date date)
RETURNS TABLE(day date, topics bigint, posts bigint)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
AS $$
  WITH per_day AS (
    SELECT (created_at AT TIME ZONE 'UTC')::date AS day, count(*) AS topics, 0::bigint AS posts
    FROM public.forum_topics
    WHERE created_at >= ((p_end_date - 29)::timestamp AT TIME ZONE 'UTC')
      AND created_at < ((p_end_date + 1)::timestamp AT TIME ZONE 'UTC')
    GROUP BY 1
    UNION ALL
    SELECT (created_at AT TIME ZONE 'UTC')::date, 0::bigint, count(*)
    FROM public.forum_posts
    WHERE created_at >= ((p_end_date - 29)::timestamp AT TIME ZONE 'UTC')
      AND created_at < ((p_end_date + 1)::timestamp AT TIME ZONE 'UTC')
    GROUP BY 1
  )
  SELECT p_end_date - d.days, coalesce(sum(per_day.topics), 0)::bigint, coalesce(sum(per_day.posts), 0)::bigint
  FROM generate_series(0, 29) AS d(days)
  LEFT JOIN per_day ON per_day.day = p_end_date - d.days
  GROUP BY d.days
  ORDER BY d.days DESC;
$$;

CREATE OR REPLACE FUNCTION public.admin_get_log_summary(p_day_start timestamptz)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
AS $$
  WITH errors AS (
    SELECT coalesce(to_jsonb(e)->>'error_type', to_jsonb(e)->>'level', 'unknown') AS name, count(*) AS total,
           count(*) FILTER (WHERE e.created_at >= p_day_start) AS recent,
           count(*) FILTER (WHERE coalesce(to_jsonb(e)->>'severity', to_jsonb(e)->>'level') = 'critical') AS critical
    FROM public.error_logs e GROUP BY 1
  ), alerts AS (
    SELECT coalesce(to_jsonb(a)->>'category', to_jsonb(a)->>'metric', 'unknown') AS name, count(*) AS total,
           count(*) FILTER (WHERE a.created_at >= p_day_start) AS recent,
           count(*) FILTER (
             WHERE to_jsonb(a)->>'resolved_at' IS NULL AND NOT coalesce((to_jsonb(a)->>'resolved')::boolean, false)
           ) AS unresolved
    FROM public.performance_alerts a GROUP BY 1
  )
  SELECT jsonb_build_object(
    'totalErrors', (SELECT coalesce(sum(total), 0) FROM errors),
    'errorsLast24h', (SELECT coalesce(sum(recent), 0) FROM errors),
    'criticalErrors', (SELECT coalesce(sum(critical), 0) FROM errors),
    'totalAlerts', (SELECT coalesce(sum(total), 0) FROM alerts),
    'alertsLast24h', (SELECT coalesce(sum(recent), 0) FROM alerts),
    'unresolvedAlerts', (SELECT coalesce(sum(unresolved), 0) FROM alerts),
    'byErrorType', (SELECT coalesce(jsonb_object_agg(name, total), '{}'::jsonb) FROM errors),
    'byAlertCategory', (SELECT coalesce(jsonb_object_agg(name, total), '{}'::jsonb) FROM alerts)
  );
$$;

CREATE OR REPLACE FUNCTION public.admin_get_generation_summary(p_timezone text, p_today date)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
AS $$
  WITH generation_data AS (
    SELECT id, request_id, status, cost_rub, refund_rub,
           coalesce(nullif(sale_price_rub, 0), cost_rub, 0) AS revenue,
           base_cost_credits AS api_credits,
           created_at AT TIME ZONE p_timezone AS local_time
    FROM public.generation_logs
  ), daily AS (
    SELECT local_time::date AS day, count(DISTINCT coalesce(nullif(request_id::text, ''), id::text)) AS generations,
           coalesce(sum(revenue) FILTER (WHERE status = 'completed'), 0) AS revenue,
           coalesce(sum(api_credits) FILTER (WHERE status = 'completed'), 0) AS api_credits,
           coalesce(sum(refund_rub), 0) AS refunded,
           count(*) FILTER (WHERE status = 'failed') AS failed
    FROM generation_data GROUP BY 1 ORDER BY 1 DESC LIMIT 14
  ), hourly AS (
    SELECT extract(hour FROM local_time)::integer AS hour, count(*) AS generations
    FROM generation_data GROUP BY 1
  )
  SELECT jsonb_build_object(
    'total', count(*),
    'completed', count(*) FILTER (WHERE status = 'completed'),
    'failed', count(*) FILTER (WHERE status = 'failed'),
    'pending', count(*) FILTER (WHERE status = 'pending'),
    'totalSpent', coalesce(sum(revenue) FILTER (WHERE status = 'completed'), 0),
    'totalApiCredits', coalesce(sum(api_credits) FILTER (WHERE status = 'completed'), 0),
    'totalRefunded', coalesce(sum(refund_rub), 0),
    'todayGenerations', count(*) FILTER (WHERE local_time::date = p_today),
    'todayCost', coalesce(sum(cost_rub) FILTER (WHERE local_time::date = p_today), 0),
    'daily', (SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY day), '[]'::jsonb) FROM daily d),
    'hourly', (SELECT coalesce(jsonb_object_agg(hour, generations), '{}'::jsonb) FROM hourly)
  )
  FROM generation_data;
$$;

REVOKE ALL ON FUNCTION public.admin_get_store_stats(), public.admin_get_forum_overview(timestamptz),
  public.admin_get_forum_activity(date), public.admin_get_log_summary(timestamptz),
  public.admin_get_generation_summary(text, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_store_stats(), public.admin_get_forum_overview(timestamptz),
  public.admin_get_forum_activity(date), public.admin_get_log_summary(timestamptz),
  public.admin_get_generation_summary(text, date) TO authenticated;
