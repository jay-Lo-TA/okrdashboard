-- Keep existing account IDs and their publication, revision and session references.
ALTER TABLE admins
  ADD COLUMN role text NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'member')),
  ADD COLUMN enabled boolean NOT NULL DEFAULT true;
ALTER TABLE admins ALTER COLUMN role SET DEFAULT 'member';
