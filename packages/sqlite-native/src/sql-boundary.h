#ifndef MONSQLIZE_SQL_BOUNDARY_H
#define MONSQLIZE_SQL_BOUNDARY_H
#include "sqlite3.h"
#ifdef __cplusplus
extern "C" {
#endif

/* Private bridge only. These are boundary verdicts, not SQLite result codes. */
enum MsqSqlBoundary {
  MSQ_SQL_ONE_CANDIDATE = 0,
  MSQ_SQL_EMPTY = 1,
  MSQ_SQL_MULTIPLE = 2,
  MSQ_SQL_EXTRA_TERMINATOR = 3,
  MSQ_SQL_EMBEDDED_NUL = 4,
  MSQ_SQL_INVALID_TOKEN = 5,
  MSQ_SQL_MISUSE = 6
};

/* sql must be an accessible, immutable, NUL-terminated UTF-8 string of exactly
 * bytes bytes, excluding the terminator. The caller still validates Unicode,
 * applies cancellation/limits, prepares the original text, and checks its tail.
 * ONE_CANDIDATE deliberately does not assert valid syntax, permissions or AST.
 * offset is the first offending byte, or bytes on success/empty input.
 */
int monsqlize_sqlite_single_sql(const char *sql, sqlite3_uint64 bytes,
                             sqlite3_uint64 *offset);

/* Same span contract; returns 1 only for actual SQLite SPACE/COMMENT tokens.
 * Semicolons are not trivia. Used after successful prepare on the actual tail.
 */
int monsqlize_sqlite_trivia_sql(const char *sql, sqlite3_uint64 bytes,
                             sqlite3_uint64 *offset);

/* Native token prefix only: PRAGMA, EXPLAIN PRAGMA, EXPLAIN QUERY PLAN PRAGMA.
 * It does not assert complete grammar. Use only after the full single scan.
 */
int monsqlize_sqlite_pragma_sql(const char *sql, sqlite3_uint64 bytes);

/* Private real-parser preflight for the above prefix only. The implementation
 * directly uses sqlite3LockAndPrepare with a non-public per-Parse flag. The
 * caller must verify non-null statement, native tail and binding count, NEVER
 * step or cache this no-op statement, and finalize before actual prepare.
 * All parser/connection errors retain SQLite result codes. Original input is
 * reused unchanged for actual prepare after preflight succeeds.
 */
int monsqlize_sqlite_prepare_pragma_syntax(sqlite3 *db, const char *sql,
                                        sqlite3_uint64 bytes,
                                        sqlite3_stmt **stmt,const char **tail);
#ifdef __cplusplus
}
#endif
#endif
