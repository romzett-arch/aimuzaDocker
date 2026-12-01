CREATE FUNCTION public.security_charge_deepseek_lyrics(
  p_operation_id uuid,
  p_user_id uuid,
  p_service_name text,
  p_description text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_price integer;
  v_balance integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('deepseek_lyrics:' || p_operation_id::text, 0));
  SELECT price_rub INTO v_price FROM public.addon_services WHERE name = p_service_name;
  v_price := coalesce(v_price, 5);
  IF v_price < 0 THEN
    RAISE EXCEPTION 'Invalid DeepSeek service price';
  END IF;

  UPDATE public.profiles
  SET balance = coalesce(balance, 0) - v_price
  WHERE user_id = p_user_id AND coalesce(balance, 0) >= v_price
  RETURNING balance INTO v_balance;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  INSERT INTO public.balance_transactions (
    id, user_id, amount, type, description, reference_type, reference_id, balance_before, balance_after
  ) VALUES (
    p_operation_id, p_user_id, -v_price, 'lyrics_gen', p_description,
    'deepseek_lyrics', p_operation_id, v_balance + v_price, v_balance
  );
  RETURN true;
END;
$$;

CREATE UNIQUE INDEX balance_transactions_deepseek_refund_uidx
  ON public.balance_transactions (reference_id)
  WHERE reference_type = 'deepseek_lyrics' AND type = 'refund';

CREATE FUNCTION public.security_refund_deepseek_lyrics(p_operation_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_amount integer;
  v_balance integer;
BEGIN
  -- Wait for any in-flight debit and serialize repeat refunds for this ID.
  PERFORM pg_advisory_xact_lock(hashtextextended('deepseek_lyrics:' || p_operation_id::text, 0));
  SELECT -amount INTO v_amount
  FROM public.balance_transactions
  WHERE id = p_operation_id AND user_id = p_user_id
    AND type = 'lyrics_gen' AND reference_type = 'deepseek_lyrics' AND amount < 0;
  IF NOT FOUND OR EXISTS (
    SELECT 1 FROM public.balance_transactions
    WHERE reference_id = p_operation_id AND reference_type = 'deepseek_lyrics' AND type = 'refund'
  ) THEN
    RETURN false;
  END IF;

  UPDATE public.profiles
  SET balance = coalesce(balance, 0) + v_amount
  WHERE user_id = p_user_id
  RETURNING balance INTO STRICT v_balance;

  INSERT INTO public.balance_transactions (
    user_id, amount, type, description, reference_type, reference_id, balance_before, balance_after
  ) VALUES (
    p_user_id, v_amount, 'refund', 'Возврат за DeepSeek',
    'deepseek_lyrics', p_operation_id, v_balance - v_amount, v_balance
  );
  RETURN true;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.security_charge_deepseek_lyrics(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.security_refund_deepseek_lyrics(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.security_charge_deepseek_lyrics(uuid, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.security_refund_deepseek_lyrics(uuid, uuid) TO service_role;
