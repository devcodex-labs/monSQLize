#ifndef MONSQLIZE_POSTGRESQL_GUARD_H
#define MONSQLIZE_POSTGRESQL_GUARD_H
#include "postgres.h"
#include "lib/stringinfo.h"
#include "utils/jsonb.h"
#define MSQ_GUARD_PROTOCOL "monsqlize-pg-guard/1"
#define MSQ_GUARD_VERSION "0.1.1-pg180007"
#define MSQ_GUARD_BUILD "metadata-5"
typedef struct MsqRows {
    int count;
    int columns;
    char **names;
    char ***values;
} MsqRows;
typedef struct MsqRequest {
    char *opcode;
    char *nonce;
    char *schema;
    char *table;
    char *key;
    Oid namespace_oid;
    bool write;
    uint64 max_rows;
    uint64 max_bytes;
    uint64 rows;
    uint64 bytes;
} MsqRequest;
extern char *msq_string(Jsonb *json, const char *name, bool nullable);
extern void msq_charge(MsqRequest *request, uint64 rows, uint64 bytes);
extern MsqRows *msq_select(MsqRequest *request, const char *sql, int count,
                          Oid *types, Datum *values, const char *nulls);
extern void msq_json_init(MsqRequest *request, StringInfo out);
extern void msq_json_reserve(MsqRequest *request, StringInfo out, Size additional);
extern void msq_json_append(MsqRequest *request, StringInfo out, const char *text);
extern void msq_json_char(MsqRequest *request, StringInfo out, char value);
extern void msq_json_string(MsqRequest *request, StringInfo out, const char *text);
extern void msq_json_rows(MsqRequest *request, StringInfo out, MsqRows *rows);
extern MsqRows *msq_metadata(MsqRequest *request, const char *table, bool validate);
extern MsqRows *msq_dispatch(MsqRequest *request);
extern void msq_authorize(MsqRequest *request);
extern void msq_namespace(MsqRequest *request);
extern void msq_ddl_guard(MsqRequest *request);
#endif
