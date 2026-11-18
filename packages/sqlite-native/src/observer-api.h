#ifndef MSQ_OBSERVER_API_H
#define MSQ_OBSERVER_API_H
#include <stdint.h>
#include "sqlite3.h"
#define MSQ_DBCONFIG_OBSERVER 0x4d535101
#define MSQ_CTL_ACTIVATE 1
#define MSQ_CTL_REVOKE 2
#define MSQ_CTL_ORIGIN 3
#define MSQ_OBSERVER_ABI 1
#define MSQ_PROOF_DDL "CREATE TABLE __msq_observer_catalog(triggerName TEXT PRIMARY KEY NOT NULL,tableName TEXT NOT NULL,operation INTEGER NOT NULL,objectUUID TEXT NOT NULL,captureFingerprint TEXT NOT NULL,engineHash TEXT NOT NULL,programSql TEXT NOT NULL)"
typedef struct MsqProgramSpecV1 {
  uint32_t op;
  const char *schema, *table, *trigger, *sql;
  uint32_t sqlBytes;
  const char *objectUUID, *captureFingerprint;
} MsqProgramSpecV1;
typedef struct MsqActivateV1 {
  uint32_t size, abi;
  const char *engineHash;
  uint32_t programCount;
  const MsqProgramSpecV1 *programs;
} MsqActivateV1;
typedef struct MsqOriginV1 {
  uint32_t size, abi;
  sqlite3_context *context;
  uint64_t programId, epoch;
  uint32_t op;
  uint32_t parentIsRoot;
  char *mask;
  uint32_t maskCapacity, maskBytes;
} MsqOriginV1;
#endif

