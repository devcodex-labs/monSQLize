-- Explicit trusted-administrator upgrade after draining backends that loaded
-- the old Windows DLL and installing the newly qualified server library.
-- Existing role-specific grants are preserved; no business role is added.
BEGIN;
CREATE OR REPLACE FUNCTION monsqlize_guard.authorize_installed() RETURNS pg_catalog.bool
  AS '$libdir/monsqlize_guard', 'msq_guard_authorize_installed'
  LANGUAGE C VOLATILE PARALLEL UNSAFE SECURITY INVOKER;
REVOKE ALL ON FUNCTION monsqlize_guard.authorize_installed() FROM PUBLIC;
COMMIT;
