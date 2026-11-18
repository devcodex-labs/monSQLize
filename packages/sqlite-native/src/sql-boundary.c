/* Include once AFTER the pinned SQLite amalgamation in its C translation unit.
 * sqlite3GetToken and TK_* stay private; no copied tokenizer or public token ABI.
 * The state table is the pinned SQLite sqlite3_incomplete trigger-completeness
 * table. Unlike sqlite3_complete, its input here is REAL SQLite tokens, so Tcl
 * variable suffixes, quote escaping, comments and BOM cannot expose false SEMI.
 * No prepare, database call, allocation, SQL rewrite, or AST claim occurs here.
 */
#include "sql-boundary.h"
#include <stddef.h>
#include <stdint.h>
#include <string.h>

static int msqSqlSpan(const char *sql, sqlite3_uint64 bytes,
                      sqlite3_uint64 *offset){
  const char *nul;
  if(offset) *offset=bytes;
  if(!sql || !offset || bytes>(sqlite3_uint64)SIZE_MAX || sql[bytes]!=0){
    if(offset) *offset=0;
    return MSQ_SQL_MISUSE;
  }
  nul=(const char*)memchr(sql,0,(size_t)bytes);
  if(nul){ *offset=(sqlite3_uint64)(nul-sql); return MSQ_SQL_EMBEDDED_NUL; }
  return MSQ_SQL_ONE_CANDIDATE;
}

static int msqSqlBoundaryClass(int token){
  switch(token){
    case TK_SEMI: return 0;
    case TK_EXPLAIN: return 3;
    case TK_CREATE: return 4;
    case TK_TEMP: return 5; /* TEMP and TEMPORARY share TK_TEMP. */
    case TK_TRIGGER: return 6;
    case TK_END: return 7;
    default: return 2;
  }
}

int monsqlize_sqlite_single_sql(const char *sql, sqlite3_uint64 bytes,
                               sqlite3_uint64 *offset){
  /* Columns: SEMI, WS, OTHER, EXPLAIN, CREATE, TEMP, TRIGGER, END. */
  static const unsigned char transitions[8][8]={
    {1,0,2,3,4,2,2,2}, /* NOTHING */
    {1,1,2,3,4,2,2,2}, /* START */
    {1,2,2,2,2,2,2,2}, /* NORMAL */
    {1,3,3,2,4,2,2,2}, /* EXPLAIN */
    {1,4,2,2,2,4,5,2}, /* CREATE */
    {6,5,5,5,5,5,5,5}, /* TRIGGER */
    {6,6,5,5,5,5,5,7}, /* internal SEMI */
    {1,7,5,5,5,5,5,5}  /* trigger END */
  };
  sqlite3_uint64 at=0;
  unsigned state=0;
  int sawToken=0, terminated=0;
  int span=msqSqlSpan(sql,bytes,offset);
  if(span!=MSQ_SQL_ONE_CANDIDATE) return span;
  while(at<bytes){
    int token=0;
    sqlite3_int64 n=sqlite3GetToken((const unsigned char*)sql+at,&token);
    if(n<=0 || (sqlite3_uint64)n>bytes-at || token==TK_ILLEGAL){
      *offset=at; return MSQ_SQL_INVALID_TOKEN;
    }
    if(token!=TK_SPACE && token!=TK_COMMENT){
      if(terminated){
        *offset=at;
        return token==TK_SEMI ? MSQ_SQL_EXTRA_TERMINATOR : MSQ_SQL_MULTIPLE;
      }
      if(!sawToken && token==TK_SEMI){
        *offset=at; return MSQ_SQL_EXTRA_TERMINATOR;
      }
      sawToken=1;
      state=transitions[state][msqSqlBoundaryClass(token)];
      if(token==TK_SEMI && state==1) terminated=1;
    }
    at+=(sqlite3_uint64)n;
  }
  /* Incomplete syntax, including incomplete trigger bodies, remains the real
   * prepare's responsibility. Only actual boundary evidence is claimed here.
   */
  return sawToken ? MSQ_SQL_ONE_CANDIDATE : MSQ_SQL_EMPTY;
}

int monsqlize_sqlite_trivia_sql(const char *sql, sqlite3_uint64 bytes,
                               sqlite3_uint64 *offset){
  sqlite3_uint64 at=0;
  if(msqSqlSpan(sql,bytes,offset)!=MSQ_SQL_ONE_CANDIDATE) return 0;
  while(at<bytes){
    int token=0;
    sqlite3_int64 n=sqlite3GetToken((const unsigned char*)sql+at,&token);
    if(n<=0 || (sqlite3_uint64)n>bytes-at
       || (token!=TK_SPACE && token!=TK_COMMENT)){
      *offset=at; return 0;
    }
    at+=(sqlite3_uint64)n;
  }
  return 1;
}
