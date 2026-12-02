-- Administrator-only explicit installation after placing the qualified DLL
-- in this server's plugin_dir. Inspect any existing registration first.
-- A name collision fails; this script never drops or replaces a function.
CREATE FUNCTION __msq_mysql_guard_v1 RETURNS INTEGER SONAME 'monsqlize_mysql_guard_v1.dll';
CREATE FUNCTION __msq_mysql_catalog_v1 RETURNS INTEGER SONAME 'monsqlize_mysql_guard_v1.dll';
CREATE FUNCTION __msq_mysql_document_v1 RETURNS INTEGER SONAME 'monsqlize_mysql_guard_v1.dll';
