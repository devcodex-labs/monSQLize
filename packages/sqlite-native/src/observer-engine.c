/* Pinned-engine observer. Authentication is private to each connection. */
#include "observer-api.h"
#include "engine-hash.h"
#include <stdatomic.h>

typedef struct MsqOwnedProgram {
  char *schemaName, *tableName, *triggerName, *sql, *objectUUID, *captureHash;
  int iDb, cookie, generation, op, nCol;
  u64 mutation;
  Schema *schema;                 /* Weak; check current aDb before use. */
  Trigger *trigger;               /* Weak; never dereference after invalidation. */
} MsqOwnedProgram;
struct MsqRegistry {
  u64 epoch;
  unsigned count;
  MsqOwnedProgram *programs;
  int ready;
};

/* Mint across all Schema lifetimes, including separate shared-cache groups.
   The existing schema mutex protects each assigned field; this relaxed atomic
   only supplies globally unique tickets and introduces no lock-order edge. */
static _Atomic(u64) msqSchemaSequence;
static void msqSchemaChanged(Schema *s){
  u64 old=atomic_load_explicit(&msqSchemaSequence,memory_order_relaxed);
  for(;;){
    if(old==~(u64)0){s->msqExhausted=1;return;}
    if(atomic_compare_exchange_weak_explicit(&msqSchemaSequence,&old,old+1,
       memory_order_relaxed,memory_order_relaxed)){
      s->msqMutation=old+1;return;
    }
  }
}

static char *msqCopy(const char *z){ return z ? sqlite3_mprintf("%s",z) : 0; }
static void msqFreeRegistry(struct MsqRegistry *r){
  if(!r) return;
  for(unsigned i=0;r->programs && i<r->count;i++){
    MsqOwnedProgram *s=&r->programs[i];
    sqlite3_free(s->schemaName); sqlite3_free(s->tableName);
    sqlite3_free(s->triggerName); sqlite3_free(s->sql);
    sqlite3_free(s->objectUUID); sqlite3_free(s->captureHash);
  }
  sqlite3_free(r->programs); sqlite3_free(r);
}
static void msqRegistryDestroy(sqlite3 *db){
  msqFreeRegistry(db->pMsq); db->pMsq=0;
}
static int msqCurrent(sqlite3 *db,const MsqOwnedProgram *s){
  return s->iDb>=0 && s->iDb<db->nDb
      && db->aDb[s->iDb].pSchema==s->schema
      && !s->schema->msqExhausted && s->mutation!=0
      && s->schema->msqMutation==s->mutation
      && s->schema->schema_cookie==s->cookie
      && s->schema->iGeneration==s->generation
      && sqlite3StrICmp(db->aDb[s->iDb].zDbSName,s->schemaName)==0
      && sqlite3HashFind(&s->schema->trigHash,s->triggerName)==s->trigger;
}
static int msqTextEquals(sqlite3_stmt *q,int column,const char *expected,size_t n){
  if(sqlite3_column_type(q,column)!=SQLITE_TEXT) return 0;
  const void *actual=sqlite3_column_text(q,column);
  int bytes=sqlite3_column_bytes(q,column);
  return actual && n<=(size_t)INT_MAX && bytes==(int)n && memcmp(actual,expected,n)==0;
}
static int msqProofRow(sqlite3_stmt *q){
  int rc=sqlite3_step(q);
  return rc==SQLITE_ROW ? SQLITE_OK : rc==SQLITE_DONE ? SQLITE_MISMATCH : rc;
}
static int msqProofEnd(sqlite3_stmt *q){
  int rc=sqlite3_step(q);
  return rc==SQLITE_DONE ? SQLITE_OK : rc==SQLITE_ROW ? SQLITE_MISMATCH : rc;
}
static int msqProofFinalize(sqlite3_stmt *q,int rc){
  int ended=sqlite3_finalize(q);
  return rc==SQLITE_OK ? ended : rc;
}
static int msqInternalOp(unsigned op){
  return op==SQLITE_INSERT ? TK_INSERT : op==SQLITE_UPDATE ? TK_UPDATE : op==SQLITE_DELETE ? TK_DELETE : 0;
}
static unsigned msqPublicOp(int op){
  return op==TK_INSERT ? SQLITE_INSERT : op==TK_UPDATE ? SQLITE_UPDATE : SQLITE_DELETE;
}

/* Candidate classification only denies unproved writes. It never authenticates. */
static int msqCandidateExpr(Walker *w,Expr *e){
  if(e->op==TK_FUNCTION && sqlite3StrICmp(e->u.zToken,"monsqlize_observer_mask")==0) w->eCode=1;
  return WRC_Continue;
}
static void msqMarkCandidate(Trigger *t){
  Walker w; memset(&w,0,sizeof(w)); w.xExprCallback=msqCandidateExpr;
  w.xSelectCallback=sqlite3SelectWalkNoop;
  sqlite3WalkExpr(&w,t->pWhen);
  for(TriggerStep *s=t->step_list;s;s=s->pNext){
    /* A plain SELECT calling the private UDF is an origin-negative case,
       not a persistent row-writer declaration on that trigger's table. */
    if(s->op!=TK_INSERT)continue;
    sqlite3WalkSelect(&w,s->pSelect); sqlite3WalkExpr(&w,s->pWhere);
    sqlite3WalkExprList(&w,s->pExprList);
  }
  t->bMsqCandidate=(u8)(w.eCode!=0);
}

/* Lookup is private to this db. Shared Trigger bits are not proof. */
static Trigger *msqObserver(Parse *p,Table *t,int op){
  struct MsqRegistry *r=p->db->pMsq;
  int required=0;
  if(!IsOrdinaryTable(t)) return 0;
  if(r){
    for(unsigned i=0;i<r->count;i++){
      MsqOwnedProgram *s=&r->programs[i];
      if(sqlite3StrICmp(s->tableName,t->zName)==0
       && s->iDb==sqlite3SchemaToIndex(p->db,t->pSchema)){
        required=1;
        if(!r->ready || !msqCurrent(p->db,s)){
          sqlite3ErrorMsg(p,"MSQ_OBSERVER_STALE"); return 0;
        }
        if(s->op==op) return s->trigger;
      }
    }
  }
  for(Trigger *x=t->pTrigger;x;x=x->pNext){
    if(x->bMsqCandidate){ required=1; break; }
  }
  if(required) sqlite3ErrorMsg(p,"MSQ_OBSERVER_UNAUTHENTICATED");
  return 0;
}
static int msqOwned(Parse *p,Trigger *t){
  struct MsqRegistry *r=p->db->pMsq;
  if(!r || !r->ready) return 0;
  for(unsigned i=0;i<r->count;i++)
    if(r->programs[i].trigger==t && msqCurrent(p->db,&r->programs[i])) return 1;
  return 0;
}

static int msqFrame(Parse *p,Table *t,int op,ExprList *changes,IdList *cols){
  if(!msqObserver(p,t,op)) return 0;
  const int width=t->nCol,base=p->nMem+1;
  p->nMem+=2*(width+1)+1;
  sqlite3VdbeAddOp3(p->pVdbe,OP_Null,0,base,base+2*(width+1)-1);
  char *mask=sqlite3DbMallocRaw(p->db,(u64)width+1);
  if(!mask) return 0;
  memset(mask,'0',width); mask[width]=0;
  for(int i=0;i<width;i++){
    if(op==TK_INSERT){
      if(!cols && !(t->aCol[i].colFlags&COLFLAG_GENERATED)) mask[i]='1';
      if(cols) for(int j=0;j<cols->nId;j++){
        const char *name=cols->a[j].zName;
        int resolved=sqlite3ColumnIndex(t,name);
        if(resolved==i || (resolved<0 && HasRowid(t)
         && i==t->iPKey && sqlite3IsRowid(name))) mask[i]='1';
      }
    }else if(op==TK_UPDATE && changes){
      for(int j=0;j<changes->nExpr;j++){
        const char *name=changes->a[j].zEName;
        int resolved=sqlite3ColumnIndex(t,name);
        if(resolved==i || (resolved<0 && HasRowid(t)
         && i==t->iPKey && sqlite3IsRowid(name))) mask[i]='1';
      }
    }
  }
  sqlite3VdbeAddOp4(p->pVdbe,OP_String8,0,base+2*(width+1),0,mask,P4_DYNAMIC);
  sqlite3MultiWrite(p); sqlite3MayAbort(p);
  return base;
}
static void msqOld(Parse *p,Table *t,int cursor,int base){
  if(!base) return;
  if(HasRowid(t)) sqlite3VdbeAddOp2(p->pVdbe,OP_Rowid,cursor,base);
  else sqlite3VdbeAddOp2(p->pVdbe,OP_Null,0,base);
  for(int i=0;i<t->nCol;i++) sqlite3ExprCodeGetColumnOfTable(
      p->pVdbe,t,cursor,i,base+1+sqlite3TableColumnToStorage(t,i));
}
static void msqCode(Parse *p,Table *t,int op,int base,int newRowid,int jump){
  if(!base || p->nErr) return;
  Trigger *trigger=msqObserver(p,t,op);
  struct MsqRegistry *r=p->db->pMsq;
  if(!trigger || !r) return;
  unsigned i;
  for(i=0;i<r->count;i++) if(r->programs[i].trigger==trigger) break;
  if(i==r->count){ sqlite3ErrorMsg(p,"MSQ_OBSERVER_PROOF_MISSING"); return; }
  if(op!=TK_DELETE) sqlite3VdbeAddOp3(p->pVdbe,OP_Copy,newRowid,base+t->nCol+1,t->nCol);
  TriggerPrg *prg=getRowTrigger(p,trigger,t,OE_Abort);
  if(!prg || p->nErr) return;
  prg->pProgram->msqId=i+1; prg->pProgram->msqEpoch=r->epoch;
  sqlite3CodeRowTriggerDirect(p,trigger,t,base,OE_Abort,jump);
  sqlite3VdbeChangeP5(p->pVdbe,0); /* Internal programs ignore user recursive-trigger policy. */
}
static int msqProgramCheck(sqlite3 *db,SubProgram *p){
  struct MsqRegistry *r=db->pMsq;
  if(!p->msqId) return SQLITE_OK;
  if(!r || !r->ready || r->epoch!=p->msqEpoch || p->msqId>r->count) return SQLITE_AUTH;
  return msqCurrent(db,&r->programs[p->msqId-1]) ? SQLITE_OK : SQLITE_AUTH;
}

static int msqActivate(sqlite3 *db,const MsqActivateV1 *a){
  if(!a || a->size!=sizeof(*a) || a->abi!=MSQ_OBSERVER_ABI || !a->engineHash
   || strcmp(a->engineHash,MSQ_ENGINE_BUILD_HASH) || !a->programCount || !a->programs) return SQLITE_MISMATCH;
  if(db->nVdbeActive || db->pParse) return SQLITE_BUSY;
  struct MsqRegistry *next=sqlite3_malloc64(sizeof(*next));
  if(!next) return SQLITE_NOMEM;
  memset(next,0,sizeof(*next)); next->count=a->programCount;
  next->epoch=db->pMsq ? db->pMsq->epoch+1 : 1;
  if(!next->epoch){ msqFreeRegistry(next); return SQLITE_FULL; }
  next->programs=sqlite3_malloc64((sqlite3_uint64)next->count*sizeof(MsqOwnedProgram));
  if(!next->programs){ next->count=0; msqFreeRegistry(next); return SQLITE_NOMEM; }
  memset(next->programs,0,(size_t)next->count*sizeof(MsqOwnedProgram));
  int rc=SQLITE_OK;
  for(unsigned i=0;i<next->count && rc==SQLITE_OK;i++){
    const MsqProgramSpecV1 *s=&a->programs[i]; MsqOwnedProgram *d=&next->programs[i];
    if(!s->schema || !s->table || !s->trigger || !s->sql || strlen(s->sql)!=s->sqlBytes
     || !s->objectUUID || !*s->objectUUID || !s->captureFingerprint || strlen(s->captureFingerprint)!=64
     || !(d->op=msqInternalOp(s->op))){ rc=SQLITE_MISMATCH; break; }
    d->iDb=sqlite3FindDbName(db,s->schema);
    if(d->iDb<0){ rc=SQLITE_MISMATCH; break; }
    sqlite3_stmt *q=0;
    char *sql=sqlite3_mprintf("SELECT sql,tbl_name,name,type FROM \"%w\".sqlite_schema WHERE type='trigger' AND name=? COLLATE NOCASE",s->schema);
    if(!sql){ rc=SQLITE_NOMEM; break; }
    rc=sqlite3_prepare_v2(db,sql,-1,&q,0); sqlite3_free(sql);
    if(rc==SQLITE_OK) rc=sqlite3_bind_text(q,1,s->trigger,-1,SQLITE_TRANSIENT);
    if(rc==SQLITE_OK) rc=msqProofRow(q);
    if(rc==SQLITE_OK){
      if(!msqTextEquals(q,0,s->sql,s->sqlBytes)
       || !msqTextEquals(q,1,s->table,strlen(s->table))
       || !msqTextEquals(q,2,s->trigger,strlen(s->trigger))
       || !msqTextEquals(q,3,"trigger",7)) rc=SQLITE_MISMATCH;
      if(rc==SQLITE_OK) rc=msqProofEnd(q);
    }
    rc=msqProofFinalize(q,rc); if(rc!=SQLITE_OK) break;
    /* Persisted proof is necessary but cannot grant capability without this C call. */
    sql=sqlite3_mprintf("SELECT type,sql,name FROM \"%w\".sqlite_schema WHERE name='__msq_observer_catalog' COLLATE NOCASE LIMIT 2",s->schema);
    if(!sql){rc=SQLITE_NOMEM;break;}
    rc=sqlite3_prepare_v2(db,sql,-1,&q,0);sqlite3_free(sql);
    if(rc==SQLITE_OK) rc=msqProofRow(q);
    if(rc==SQLITE_OK && (!msqTextEquals(q,0,"table",5)
     || !msqTextEquals(q,1,MSQ_PROOF_DDL,strlen(MSQ_PROOF_DDL))
     || !msqTextEquals(q,2,"__msq_observer_catalog",strlen("__msq_observer_catalog"))))rc=SQLITE_MISMATCH;
    if(rc==SQLITE_OK) rc=msqProofEnd(q);
    rc=msqProofFinalize(q,rc);if(rc!=SQLITE_OK)break;
    sql=sqlite3_mprintf("SELECT operation,objectUUID,captureFingerprint,engineHash,programSql,triggerName,tableName FROM \"%w\".__msq_observer_catalog WHERE triggerName=? COLLATE NOCASE AND tableName=? COLLATE NOCASE LIMIT 2",s->schema);
    if(!sql){rc=SQLITE_NOMEM;break;}
    rc=sqlite3_prepare_v2(db,sql,-1,&q,0);sqlite3_free(sql);
    if(rc==SQLITE_OK)rc=sqlite3_bind_text(q,1,s->trigger,-1,SQLITE_TRANSIENT);
    if(rc==SQLITE_OK)rc=sqlite3_bind_text(q,2,s->table,-1,SQLITE_TRANSIENT);
    if(rc==SQLITE_OK) rc=msqProofRow(q);
    if(rc==SQLITE_OK){
      if(sqlite3_column_type(q,0)!=SQLITE_INTEGER || sqlite3_column_int64(q,0)!=(sqlite3_int64)s->op)rc=SQLITE_MISMATCH;
      for(int k=1;k<7 && rc==SQLITE_OK;k++){
        const char *expected=k==1?s->objectUUID:k==2?s->captureFingerprint:k==3?a->engineHash:k==4?s->sql:k==5?s->trigger:s->table;
        if(!msqTextEquals(q,k,expected,strlen(expected)))rc=SQLITE_MISMATCH;
      }
      if(rc==SQLITE_OK)rc=msqProofEnd(q);
    }
    rc=msqProofFinalize(q,rc);if(rc!=SQLITE_OK)break;
    d->schema=db->aDb[d->iDb].pSchema;
    Table *table=sqlite3HashFind(&d->schema->tblHash,s->table);
    d->trigger=sqlite3HashFind(&d->schema->trigHash,s->trigger);
    if(!table || !IsOrdinaryTable(table) || !d->trigger || d->trigger->pSchema!=d->trigger->pTabSchema
     || d->trigger->pSchema!=d->schema || d->trigger->op!=d->op || d->trigger->tr_tm!=TRIGGER_AFTER
     || d->trigger->pColumns || d->trigger->pWhen || !d->trigger->bMsqCandidate){ rc=SQLITE_MISMATCH; break; }
    d->schemaName=msqCopy(s->schema); d->tableName=msqCopy(table->zName);
    d->triggerName=msqCopy(s->trigger); d->sql=msqCopy(s->sql);
    d->objectUUID=msqCopy(s->objectUUID); d->captureHash=msqCopy(s->captureFingerprint);
    if(!d->schemaName || !d->tableName || !d->triggerName || !d->sql || !d->objectUUID || !d->captureHash){rc=SQLITE_NOMEM;break;}
    d->cookie=d->schema->schema_cookie; d->generation=d->schema->iGeneration; d->nCol=table->nCol;
    d->mutation=d->schema->msqMutation;
    for(unsigned j=0;j<i;j++) if(next->programs[j].trigger==d->trigger){rc=SQLITE_MISMATCH;break;}
  }
  /* One authenticated full-row program for each operation of each table. */
  for(unsigned i=0;i<next->count && rc==SQLITE_OK;i++){
    if(!msqCurrent(db,&next->programs[i])){rc=SQLITE_SCHEMA;break;}
    int mask=0;
    for(unsigned j=0;j<next->count;j++) if(next->programs[j].schema==next->programs[i].schema
     && sqlite3StrICmp(next->programs[j].tableName,next->programs[i].tableName)==0){
      int bit=next->programs[j].op==TK_INSERT?1:next->programs[j].op==TK_UPDATE?2:4;
      if(mask&bit){rc=SQLITE_MISMATCH;break;} mask|=bit;
    }
    if(mask!=7) rc=SQLITE_MISMATCH;
  }
  if(rc!=SQLITE_OK){msqFreeRegistry(next);return rc;}
  next->ready=1; struct MsqRegistry *old=db->pMsq; db->pMsq=next;
  sqlite3ExpirePreparedStatements(db,0); msqFreeRegistry(old); return SQLITE_OK;
}
static int msqOrigin(sqlite3 *db,MsqOriginV1 *o){
  if(!o || o->size!=sizeof(*o) || o->abi!=MSQ_OBSERVER_ABI || !o->context) return SQLITE_MISUSE;
  Vdbe *v=o->context->pVdbe;
  VdbeFrame *f=v ? v->pFrame : 0;
  struct MsqRegistry *r=db->pMsq;
  if(!v || v->db!=db || !f || !f->msqId || !r || !r->ready || f->msqEpoch!=r->epoch || f->msqId>r->count) return SQLITE_AUTH;
  MsqOwnedProgram *s=&r->programs[f->msqId-1];
  if(!msqCurrent(db,s) || f->token!=s->trigger) return SQLITE_AUTH;
  int index=f->aOp[f->pc].p1+2*(s->nCol+1);
  if(index<1 || index>f->nMem) return SQLITE_CORRUPT;
  Mem *mask=&f->aMem[index];
  if(!(mask->flags&MEM_Str) || mask->enc!=SQLITE_UTF8 || mask->n!=s->nCol) return SQLITE_CORRUPT;
  for(int i=0;i<mask->n;i++) if(mask->z[i]!='0' && mask->z[i]!='1') return SQLITE_CORRUPT;
  if(!o->mask || o->maskCapacity<(unsigned)mask->n+1) return SQLITE_TOOBIG;
  memcpy(o->mask,mask->z,(size_t)mask->n); o->mask[mask->n]=0;
  o->maskBytes=mask->n; o->programId=f->msqId; o->epoch=f->msqEpoch;
  o->op=msqPublicOp(s->op);o->parentIsRoot=f->pParent==0;return SQLITE_OK;
}
static int msqControl(sqlite3 *db,int command,void *payload){
  if(command==MSQ_CTL_ACTIVATE){
    sqlite3BtreeEnterAll(db);
    int rc=msqActivate(db,payload);
    sqlite3BtreeLeaveAll(db);
    return rc;
  }
  if(command==MSQ_CTL_ORIGIN) return msqOrigin(db,payload);
  if(command==MSQ_CTL_REVOKE){
    if(db->nVdbeActive || db->pParse) return SQLITE_BUSY;
    if(db->pMsq){db->pMsq->ready=0;db->pMsq->epoch++;sqlite3ExpirePreparedStatements(db,0);}return SQLITE_OK;
  }
  return SQLITE_MISUSE;
}

