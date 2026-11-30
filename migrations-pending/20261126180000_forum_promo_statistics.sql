-- Some installations have the original topic-placement table rather than the
-- paid application schema used by the existing purchase/moderation functions.
DO $$
BEGIN
  IF to_regtype('public.forum_promo_type') IS NULL THEN
    CREATE TYPE public.forum_promo_type AS ENUM ('text', 'banner', 'pinned');
  END IF;
  IF to_regtype('public.forum_promo_status') IS NULL THEN
    CREATE TYPE public.forum_promo_status AS ENUM (
      'pending_content', 'pending_moderation', 'approved', 'rejected', 'expired', 'cancelled'
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'forum_promo_slots' AND column_name = 'status'
  ) THEN
    -- Historical placements have no purchase, moderation or refund records.
    -- Keep their original fields and exclude them from the paid workflow.
    ALTER TABLE public.forum_promo_slots
      ADD COLUMN legacy_placement boolean NOT NULL DEFAULT true,
      ADD COLUMN status public.forum_promo_status NOT NULL DEFAULT 'cancelled';
    ALTER TABLE public.forum_promo_slots
      ALTER COLUMN legacy_placement SET DEFAULT false,
      ALTER COLUMN status SET DEFAULT 'pending_content';
  END IF;
END;
$$;

ALTER TABLE public.forum_promo_slots
  ADD COLUMN IF NOT EXISTS legacy_placement boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS promo_type public.forum_promo_type NOT NULL DEFAULT 'text',
  ADD COLUMN IF NOT EXISTS title text,
  ADD COLUMN IF NOT EXISTS content text,
  ADD COLUMN IF NOT EXISTS content_html text,
  ADD COLUMN IF NOT EXISTS banner_url text,
  ADD COLUMN IF NOT EXISTS target_url text,
  ADD COLUMN IF NOT EXISTS category_id uuid REFERENCES public.forum_categories(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS price_rub numeric(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS refunded boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS refund_amount numeric(10,2),
  ADD COLUMN IF NOT EXISTS duration_days integer NOT NULL DEFAULT 7,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS moderated_by uuid,
  ADD COLUMN IF NOT EXISTS moderated_at timestamptz,
  ADD COLUMN IF NOT EXISTS rejection_reason text,
  ADD COLUMN IF NOT EXISTS automod_flags text[],
  ADD COLUMN IF NOT EXISTS ai_check_result jsonb,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_forum_promo_moderation_order
  ON public.forum_promo_slots (status, created_at DESC, id DESC)
  WHERE NOT legacy_placement;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.forum_promo_slots'::regclass
      AND tgname = 'update_forum_promo_slots_updated_at'
  ) THEN
    CREATE TRIGGER update_forum_promo_slots_updated_at
      BEFORE UPDATE ON public.forum_promo_slots
      FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
  END IF;
END;
$$;

INSERT INTO public.forum_automod_settings (key, value, description)
VALUES (
  'promo_settings',
  '{"enabled":false,"prices":{"text":500,"banner":1000,"pinned":2000},"durations":{"text":7,"banner":14,"pinned":7},"max_active_per_user":3,"allowed_categories":[],"require_ai_check":true,"refund_on_rejection":true,"refund_percent":100}'::jsonb,
  'Настройки платной рекламы на форуме'
)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.admin_get_forum_promo_stats()
RETURNS TABLE (
  total bigint, approved bigint, rejected bigint, pending bigint,
  net_paid numeric, refunded numeric, text_count bigint, banner_count bigint,
  pinned_count bigint, legacy_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'super_admin')) THEN
    RAISE EXCEPTION 'Недостаточно прав' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT count(*) FILTER (WHERE NOT s.legacy_placement),
         count(*) FILTER (WHERE NOT s.legacy_placement AND s.status IN ('approved', 'expired')),
         count(*) FILTER (WHERE NOT s.legacy_placement AND s.status = 'rejected'),
         count(*) FILTER (WHERE NOT s.legacy_placement AND s.status = 'pending_moderation'),
         coalesce(sum(s.price_rub - CASE WHEN s.refunded THEN coalesce(s.refund_amount, 0) ELSE 0 END)
           FILTER (WHERE NOT s.legacy_placement), 0),
         coalesce(sum(s.refund_amount) FILTER (WHERE NOT s.legacy_placement AND s.refunded), 0),
         count(*) FILTER (WHERE NOT s.legacy_placement AND s.promo_type = 'text'),
         count(*) FILTER (WHERE NOT s.legacy_placement AND s.promo_type = 'banner'),
         count(*) FILTER (WHERE NOT s.legacy_placement AND s.promo_type = 'pinned'),
         count(*) FILTER (WHERE s.legacy_placement)
  FROM public.forum_promo_slots s;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_forum_promo_stats() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_forum_promo_stats() TO authenticated;
