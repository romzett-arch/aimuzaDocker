CREATE TABLE public.robokassa_test_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inv_id text NOT NULL UNIQUE CHECK (inv_id ~ '^3[0-9]{9}$'),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  amount numeric NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

ALTER TABLE public.robokassa_test_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.robokassa_test_payments FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.robokassa_test_payments TO service_role;

ALTER TABLE public.settings ADD CONSTRAINT settings_robokassa_mode
  CHECK (key <> 'robokassa_mode' OR value IN ('live', 'test', 'off'));
