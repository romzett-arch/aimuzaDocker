CREATE FUNCTION public.security_pay_site_text(p_user_id uuid, p_service_name text, p_price integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  service record;
  new_balance integer;
  allowed_names constant text[] := ARRAY[
    'forum_spell_check', 'forum_expand_reply', 'forum_suggest_arguments',
    'forum_summarize_thread', 'forum_expand_topic', 'forum_auto_tags', 'track_description', 'track_auto_tags'
  ];
BEGIN
  IF p_user_id IS NULL OR p_service_name IS NULL OR NOT (p_service_name = ANY(allowed_names))
     OR p_price IS NULL OR p_price < 0 THEN
    RETURN 'unavailable';
  END IF;

  SELECT price_rub, is_active INTO service
  FROM public.addon_services WHERE name = p_service_name FOR SHARE;
  IF FOUND AND service.is_active IS DISTINCT FROM true THEN RETURN 'unavailable'; END IF;
  IF FOUND AND service.price_rub IS DISTINCT FROM p_price THEN RETURN 'price_changed'; END IF;
  IF p_price = 0 THEN RETURN 'paid'; END IF;

  UPDATE public.profiles SET balance = COALESCE(balance, 0) - p_price
  WHERE user_id = p_user_id AND COALESCE(balance, 0) >= p_price
  RETURNING balance INTO new_balance;
  IF NOT FOUND THEN RETURN 'insufficient'; END IF;

  INSERT INTO public.balance_transactions
    (user_id, amount, balance_after, balance_before, type, description, metadata)
  VALUES (p_user_id, -p_price, new_balance, new_balance + p_price,
    CASE WHEN p_service_name LIKE 'forum_%' THEN 'forum_ai' ELSE 'addon_service' END,
    'Текстовая AI-услуга', jsonb_build_object('service_name', p_service_name));
  RETURN 'paid';
END;
$$;

REVOKE ALL ON FUNCTION public.security_pay_site_text(uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.security_pay_site_text(uuid, text, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.security_charge_deepseek_lyrics(
  p_operation_id uuid, p_user_id uuid, p_service_name text, p_description text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_price integer;
  v_active boolean;
  v_balance integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('deepseek_lyrics:' || p_operation_id::text, 0));
  IF EXISTS (SELECT 1 FROM public.balance_transactions WHERE id = p_operation_id
    AND user_id = p_user_id AND reference_type = 'deepseek_lyrics' AND type = 'lyrics_gen') THEN
    RETURN true;
  END IF;
  SELECT price_rub, is_active INTO v_price, v_active
  FROM public.addon_services WHERE name = p_service_name FOR SHARE;
  IF FOUND AND v_active IS DISTINCT FROM true THEN RAISE EXCEPTION 'service_disabled'; END IF;
  IF NOT FOUND AND p_service_name IN ('analyze_lyrics', 'improve_lyrics') THEN
    SELECT price_rub, is_active INTO v_price, v_active
    FROM public.addon_services WHERE name = 'generate_lyrics' FOR SHARE;
    IF FOUND AND v_active IS DISTINCT FROM true THEN RAISE EXCEPTION 'service_disabled'; END IF;
  END IF;
  v_price := COALESCE(v_price, 5);
  IF v_price < 0 THEN RAISE EXCEPTION 'Invalid DeepSeek service price'; END IF;

  UPDATE public.profiles SET balance = COALESCE(balance, 0) - v_price
  WHERE user_id = p_user_id AND COALESCE(balance, 0) >= v_price
  RETURNING balance INTO v_balance;
  IF NOT FOUND THEN RETURN false; END IF;

  INSERT INTO public.balance_transactions
    (id, user_id, amount, type, description, reference_type, reference_id, balance_before, balance_after, metadata)
  VALUES (p_operation_id, p_user_id, -v_price, 'lyrics_gen', p_description, 'deepseek_lyrics', p_operation_id,
    v_balance + v_price, v_balance, jsonb_build_object('service_name', p_service_name));
  RETURN true;
END;
$$;
