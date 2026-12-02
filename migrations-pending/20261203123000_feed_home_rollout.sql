INSERT INTO public.feed_config (key, value, label, description)
VALUES ('social_home_enabled', 'true'::jsonb, 'Социальная лента на главной',
  'Включает смешанную выдачу на главной и в разделе ленты.')
ON CONFLICT (key) DO NOTHING;

CREATE FUNCTION public.feed_home_enabled()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT coalesce(
    (SELECT value = 'true'::jsonb FROM public.feed_config WHERE key = 'social_home_enabled'),
    false
  );
$$;

REVOKE ALL ON FUNCTION public.feed_home_enabled() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.feed_home_enabled() TO anon, authenticated;
