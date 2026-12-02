CREATE SCHEMA site_ai;
REVOKE ALL ON SCHEMA site_ai FROM PUBLIC, anon, authenticated;

CREATE TABLE site_ai.text_model (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  config jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION public.security_site_text_model(p_config jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE result jsonb;
BEGIN
  IF p_config IS NOT NULL THEN
    INSERT INTO site_ai.text_model (config) VALUES (p_config)
    ON CONFLICT (singleton) DO UPDATE SET config = EXCLUDED.config, updated_at = clock_timestamp();
  END IF;
  SELECT config || jsonb_build_object('updatedAt', updated_at) INTO result FROM site_ai.text_model;
  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.security_site_text_model(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.security_site_text_model(jsonb) TO service_role;
