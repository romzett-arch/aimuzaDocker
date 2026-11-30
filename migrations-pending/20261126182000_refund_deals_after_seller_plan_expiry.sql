CREATE OR REPLACE FUNCTION public.admin_reject_purchase(p_purchase_id uuid, p_admin_notes text DEFAULT '')
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_purchase record;
  v_buyer_balance_before integer;
  v_buyer_balance integer;
  v_listing_notice text := '';
BEGIN
  IF NOT public.is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Forbidden: admin only';
  END IF;

  SELECT ip.*, si.title AS item_title INTO v_purchase
  FROM public.item_purchases ip
  JOIN public.store_items si ON si.id = ip.store_item_id
  WHERE ip.id = p_purchase_id
  FOR UPDATE OF ip;

  IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF v_purchase.admin_status <> 'pending_review' THEN
    RAISE EXCEPTION 'Purchase not pending review: %', v_purchase.admin_status;
  END IF;

  SELECT balance INTO v_buyer_balance_before
  FROM public.profiles WHERE user_id = v_purchase.buyer_id FOR UPDATE;
  UPDATE public.profiles SET balance = balance + v_purchase.price
  WHERE user_id = v_purchase.buyer_id RETURNING balance INTO v_buyer_balance;
  INSERT INTO public.balance_transactions (
    user_id, amount, balance_before, balance_after, type, description, reference_id, reference_type
  ) VALUES (
    v_purchase.buyer_id, v_purchase.price, v_buyer_balance_before, v_buyer_balance,
    'refund', 'Возврат по отклонённой сделке: ' || v_purchase.item_title, v_purchase.store_item_id, 'store_item'
  );

  UPDATE public.item_purchases SET admin_status = 'rejected', guarantee_status = 'refunded',
    reviewed_by = auth.uid(), reviewed_at = now(), admin_notes = p_admin_notes WHERE id = p_purchase_id;
  UPDATE public.seller_earnings SET status = 'rejected' WHERE source_id = p_purchase_id;

  -- A tariff denial from the listing trigger rolls back only reactivation.
  BEGIN
    UPDATE public.store_items si SET is_active = true
    WHERE si.id = v_purchase.store_item_id
      AND si.seller_id = v_purchase.seller_id
      AND si.is_active IS DISTINCT FROM true
      AND NOT EXISTS (
        SELECT 1 FROM public.item_purchases ip
        WHERE ip.store_item_id = si.id AND ip.id <> p_purchase_id
          AND COALESCE(ip.admin_status, 'approved') <> 'rejected'
      );
    IF FOUND THEN
      v_listing_notice := ' Лот снова доступен.';
    END IF;
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'marketplace_not_available_for_tier' THEN RAISE; END IF;
    v_listing_notice := ' Для повторной публикации нужен действующий тариф с доступом к маркетплейсу.';
  END;

  INSERT INTO public.notifications (user_id, type, title, message, actor_id, target_type, target_id)
  VALUES (v_purchase.buyer_id, 'deal_rejected', 'Сделка отклонена — деньги возвращены',
    '«' || v_purchase.item_title || '»: ' || v_purchase.price || ' ₽ возвращено. Лицензия не предоставлена.',
    auth.uid(), 'item_purchase', p_purchase_id);
  INSERT INTO public.notifications (user_id, type, title, message, actor_id, target_type, target_id)
  VALUES (v_purchase.seller_id, 'deal_rejected', 'Сделка отклонена',
    '«' || v_purchase.item_title || '»: ' || COALESCE(NULLIF(p_admin_notes, ''), 'администрация отклонила сделку')
      || '.' || v_listing_notice,
    auth.uid(), 'item_purchase', p_purchase_id);
END;
$$;
