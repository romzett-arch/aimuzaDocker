REVOKE EXECUTE ON FUNCTION
  public.feed_home_enabled(),
  public.feed_home_revision(),
  public.feed_read_stream(text,text,uuid,text,integer),
  public.feed_read_posts(text,uuid,timestamptz,uuid),
  public.feed_read_replies(uuid,timestamptz,uuid),
  public.feed_read_reply(uuid,uuid),
  public.feed_read_image(uuid),
  public.feed_record_event(text,uuid,uuid,text,text,integer)
FROM PUBLIC, anon;

CREATE FUNCTION public.get_site_maintenance_status()
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  WITH status AS (
    SELECT public.is_maintenance_active() AS enabled,
      (SELECT value FROM public.settings WHERE key = 'maintenance_eta') AS eta,
      (SELECT value FROM public.settings WHERE key = 'maintenance_message') AS message,
      (SELECT updated_at FROM public.settings WHERE key = 'maintenance_mode') AS updated_at
  )
  SELECT to_jsonb(status) || jsonb_build_object(
    'whitelisted', status.enabled AND auth.uid() IS NOT NULL AND public.is_maintenance_whitelisted(auth.uid())
  )
  FROM status;
$$;

REVOKE ALL ON FUNCTION public.get_site_maintenance_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_site_maintenance_status() TO anon, authenticated;
