-- Execute explicitly as a trusted server administrator after installing the
-- exact qualified DLL in the PostgreSQL lib directory. This file grants no
-- business role automatically and does not alter any existing role setting.
CREATE SCHEMA monsqlize_guard;
REVOKE ALL ON SCHEMA monsqlize_guard FROM PUBLIC;
CREATE FUNCTION monsqlize_guard.authorize() RETURNS pg_catalog.bool
  AS '$libdir/monsqlize_guard', 'msq_guard_authorize'
  LANGUAGE C VOLATILE PARALLEL UNSAFE;
REVOKE ALL ON FUNCTION monsqlize_guard.authorize() FROM PUBLIC;
CREATE FUNCTION monsqlize_guard.authorize_installed() RETURNS pg_catalog.bool
  AS '$libdir/monsqlize_guard', 'msq_guard_authorize_installed'
  LANGUAGE C VOLATILE PARALLEL UNSAFE;
REVOKE ALL ON FUNCTION monsqlize_guard.authorize_installed() FROM PUBLIC;
-- authorize_installed is separate: grant it only for an explicitly approved
-- installation scope. Ordinary metadata grants must not include it.
-- The administrator separately grants USAGE on this schema and EXECUTE on
-- authorize() to each selected business role. Configure that role's explicit
-- session_preload_libraries, preserving its existing libraries. Existing
-- borrowed connections must be replaced or qualified by their actual owner.
