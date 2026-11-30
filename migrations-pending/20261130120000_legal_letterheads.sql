CREATE TABLE legal.letterheads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES legal.organizations(id),
  revision integer NOT NULL DEFAULT 1,
  kind text NOT NULL CHECK (kind IN ('company', 'entrepreneur')),
  name text NOT NULL,
  requisites jsonb NOT NULL DEFAULT '{}',
  signers jsonb NOT NULL DEFAULT '[]',
  default_signer_id uuid,
  seal text,
  is_default boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX legal_default_letterhead ON legal.letterheads (organization_id) WHERE is_default;

INSERT INTO legal.letterheads (organization_id, kind, name, requisites, is_default)
SELECT id, 'company', 'ООО «МУЗЫКАЛЬНЫЙ ЛЕЙБЛ НОТА-ФЕЯ»',
  jsonb_build_object('extra', details), true
FROM legal.organizations WHERE id = 'a1000000-0000-4000-8000-000000000001';

ALTER TABLE legal.documents ADD COLUMN letterhead_id uuid REFERENCES legal.letterheads(id);
ALTER TABLE legal.documents ADD COLUMN signer_id uuid;
ALTER TABLE legal.documents ADD CONSTRAINT legal_signer_requires_letterhead
  CHECK (signer_id IS NULL OR letterhead_id IS NOT NULL);

ALTER TABLE legal.letterheads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON legal.letterheads FROM PUBLIC, anon, authenticated;
