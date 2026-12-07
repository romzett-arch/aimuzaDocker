-- Restore the reserved author after database restores that retained migration
-- history but omitted the original non-login identity.
DO $$
DECLARE
  service_author constant uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = service_author) THEN
    -- A service identity must not receive the registration credit.
    ALTER TABLE auth.users DISABLE TRIGGER on_auth_user_created;
    INSERT INTO auth.users(id, raw_user_meta_data)
    VALUES (service_author, '{"username":"АИМУЗА","service_identity":true}')
    ON CONFLICT (id) DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER on_auth_user_created;
  END IF;

  INSERT INTO public.profiles(user_id, username, balance)
  VALUES (service_author, 'АИМУЗА', 0)
  ON CONFLICT (user_id) DO NOTHING;
END;
$$;
