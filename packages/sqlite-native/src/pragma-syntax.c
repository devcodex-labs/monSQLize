/* Include AFTER pinned amalgamation and sql-boundary.c. Not a general dry-run.
 * The private flag lives only in the local Parse/Vdbe and cannot enter through
 * sqlite3_prepare_v3's unchanged SQLITE_PREPARE_MASK. No db-wide mutable flag.
 */
#include "sql-boundary.h"
#ifndef SQLITE_PREPARE_MSQ_PRAGMA_SYNTAX
#error "pinned pragma syntax patch is required"
#endif
#if (SQLITE_PREPARE_MSQ_PRAGMA_SYNTAX & SQLITE_PREPARE_MASK) != 0
#error "private pragma flag must not be accepted by public prepare flags"
#endif
#if (SQLITE_PREPARE_MSQ_PRAGMA_SYNTAX & SQLITE_PREPARE_SAVESQL) != 0
#error "private pragma flag overlaps SAVESQL"
#endif

static int msqPragmaNext(const char *sql,sqlite3_uint64 bytes,
                         sqlite3_uint64 *at){
  while(*at<bytes){
    int token=0;
    sqlite3_int64 n=sqlite3GetToken((const unsigned char*)sql+*at,&token);
    if(n<=0 || (sqlite3_uint64)n>bytes-*at) return TK_ILLEGAL;
    *at+=(sqlite3_uint64)n;
    if(token!=TK_SPACE && token!=TK_COMMENT) return token;
  }
  return 0;
}

int monsqlize_sqlite_pragma_sql(const char *sql,sqlite3_uint64 bytes){
  sqlite3_uint64 at=0,offset=0;
  int token;
  if(msqSqlSpan(sql,bytes,&offset)!=MSQ_SQL_ONE_CANDIDATE) return 0;
  token=msqPragmaNext(sql,bytes,&at);
  if(token==TK_PRAGMA) return 1;
  if(token!=TK_EXPLAIN) return 0;
  token=msqPragmaNext(sql,bytes,&at);
  if(token==TK_PRAGMA) return 1;
  if(token!=TK_QUERY || msqPragmaNext(sql,bytes,&at)!=TK_PLAN) return 0;
  return msqPragmaNext(sql,bytes,&at)==TK_PRAGMA;
}

int monsqlize_sqlite_prepare_pragma_syntax(sqlite3 *db,const char *sql,
                                         sqlite3_uint64 bytes,
                                         sqlite3_stmt **stmt,const char **tail){
  sqlite3_uint64 offset=0;
  if(!stmt || !tail) return SQLITE_MISUSE;
  *stmt=0; *tail=0;
  if(monsqlize_sqlite_single_sql(sql,bytes,&offset)!=MSQ_SQL_ONE_CANDIDATE
     || !monsqlize_sqlite_pragma_sql(sql,bytes)) return SQLITE_MISUSE;
  return sqlite3LockAndPrepare(db,sql,-1,
     SQLITE_PREPARE_SAVESQL|SQLITE_PREPARE_MSQ_PRAGMA_SYNTAX,
     0,stmt,tail);
}
