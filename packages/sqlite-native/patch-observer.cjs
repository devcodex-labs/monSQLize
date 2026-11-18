'use strict';
const fs=require('node:fs');
const {createHash}=require('node:crypto');
const stockHash='0c657666d819f261cc4007526ad57e1669de9949df7a8ea847aa284a2bf0ee52';
function once(source,marker,replacement){
  const n=source.split(marker).length-1;
  if(n!==1)throw new Error(`Expected exactly one anchor (${n}): ${marker}`);
  return source.replace(marker,replacement);
}
function section(source,start,end,edit){
  const a=source.indexOf(start),b=source.indexOf(end,a+start.length);
  if(a<0||b<0)throw new Error(`Missing section ${start}`);
  return source.slice(0,a)+edit(source.slice(a,b))+source.slice(b);
}
function patch(input){
  if(createHash('sha256').update(input).digest('hex')!==stockHash)throw new Error('Unrecognized locked SQLite input');
  let s=input.toString('utf8');
  s=once(s,'  int schema_cookie;   /* Database schema version number for this file */',
    '  u64 msqMutation;     /* Process-unique, non-reusable schema mutation serial */\n  u8 msqExhausted;      /* Permanent refusal after serial space exhaustion */\n  int schema_cookie;   /* Database schema version number for this file */');
  s=once(s,'  void *token;                  /* id that may be used to recursive triggers */',
    '  u64 msqId, msqEpoch;           /* Per-connection authenticated program scalars */\n  void *token;                  /* id that may be used to recursive triggers */');
  s=once(s,'  DbClientData *pDbData;        /* sqlite3_set_clientdata() content */',
    '  struct MsqRegistry *pMsq;     /* Per-connection observer proof; never shared */\n  DbClientData *pDbData;        /* sqlite3_set_clientdata() content */');
  s=once(s,'  u8 bReturning;          /* This trigger implements a RETURNING clause */',
    '  u8 bMsqCandidate;       /* Untrusted classification; never authenticates */\n  u8 bReturning;          /* This trigger implements a RETURNING clause */');
  s=once(s,'  void *token;            /* Copy of SubProgram.token */',
    '  u64 msqId, msqEpoch;     /* Scalars refreshed at every entry, including reuse */\n  void *token;            /* Copy of SubProgram.token */');
  const prototypes=`
static Trigger *msqObserver(Parse*,Table*,int);
static int msqOwned(Parse*,Trigger*);
static int msqFrame(Parse*,Table*,int,ExprList*,IdList*);
static void msqOld(Parse*,Table*,int,int);
static void msqCode(Parse*,Table*,int,int,int,int);
static void msqMarkCandidate(Trigger*);
static int msqProgramCheck(sqlite3*,SubProgram*);
static int msqControl(sqlite3*,int,void*);
static void msqRegistryDestroy(sqlite3*);
static void msqSchemaChanged(Schema*);
`;
  s=once(s,'SQLITE_PRIVATE void sqlite3Insert(Parse*, SrcList*, Select*, IdList*, int, Upsert*);',
    prototypes+'\nSQLITE_PRIVATE void sqlite3Insert(Parse*, SrcList*, Select*, IdList*, int, Upsert*);');
  s=once(s,'  pProgram = pOp->p4.pProgram;\n  pRt = &aMem[pOp->p3];',
    `  pProgram = pOp->p4.pProgram;
  if( msqProgramCheck(db,pProgram)!=SQLITE_OK ){
    rc=SQLITE_AUTH; p->errorAction=OE_Abort;
    sqlite3VdbeError(p,"MSQ_OBSERVER_STALE"); goto abort_due_to_error;
  }
  pRt = &aMem[pOp->p3];`);
  s=once(s,'  p->nFrame++;\n  pFrame->pParent = p->pFrame;',
    '  pFrame->msqId=pProgram->msqId; pFrame->msqEpoch=pProgram->msqEpoch;\n  p->nFrame++;\n  pFrame->pParent = p->pFrame;');
  s=once(s,'  if( db->init.busy ){\n    Trigger *pLink = pTrig;',
    '  if( db->init.busy ){\n    msqMarkCandidate(pTrig);\n    Trigger *pLink = pTrig;');
  s=once(s,'      if( !p->bReturning ){\n        sqlite3CodeRowTriggerDirect(pParse, p, pTab, reg, orconf, ignoreJump);',
    '      if( !p->bReturning ){\n        if( msqOwned(pParse,p) ) continue;\n        sqlite3CodeRowTriggerDirect(pParse, p, pTab, reg, orconf, ignoreJump);');
  s=once(s,'    case SQLITE_DBCONFIG_MAINDBNAME: {',
    '    case 0x4d535101: {\n      int command=va_arg(ap,int);\n      void *payload=va_arg(ap,void*);\n      rc=msqControl(db,command,payload);\n      break;\n    }\n    case SQLITE_DBCONFIG_MAINDBNAME: {');
  s=once(s,'  sqlite3CloseExtensions(db);','  msqRegistryDestroy(db);\n  sqlite3CloseExtensions(db);');
  s=once(s,'    /* When the schema cookie changes, record the new cookie internally */',
    '    msqSchemaChanged(pDb->pSchema); /* Even an equal SQL schema cookie invalidates proof. */\n    /* When the schema cookie changes, record the new cookie internally */');
  s=once(s,'  memset(&xdb, 0, sizeof(xdb));\n  temp1 = pSchema->tblHash;',
    '  msqSchemaChanged(pSchema); /* Before freeing any weak table/trigger pointer. */\n  memset(&xdb, 0, sizeof(xdb));\n  temp1 = pSchema->tblHash;');
  s=once(s,'    sqlite3HashInit(&p->tblHash);\n    sqlite3HashInit(&p->idxHash);',
    '    if(!p->msqMutation && !p->msqExhausted) msqSchemaChanged(p);\n    sqlite3HashInit(&p->tblHash);\n    sqlite3HashInit(&p->idxHash);');
  s=once(s,'  pDb->pSchema->schema_cookie = meta[BTREE_SCHEMA_VERSION-1];',
    '  msqSchemaChanged(pDb->pSchema); /* Schema reload has a fresh internal identity. */\n  pDb->pSchema->schema_cookie = meta[BTREE_SCHEMA_VERSION-1];');
  s=once(s,'    pTrig = sqlite3HashInsert(pHash, zName, pTrig);',
    '    msqSchemaChanged(db->aDb[iDb].pSchema);\n    pTrig = sqlite3HashInsert(pHash, zName, pTrig);');
  s=once(s,'  pTrigger = sqlite3HashInsert(pHash, zName, 0);',
    '  msqSchemaChanged(db->aDb[iDb].pSchema);\n  pTrigger = sqlite3HashInsert(pHash, zName, 0);');
  s=section(s,'SQLITE_PRIVATE void sqlite3DeleteFrom(\n','SQLITE_PRIVATE void sqlite3GenerateRowDelete(\n',x=>
    once(x,'  bComplex = pTrigger || sqlite3FkRequired(pParse, pTab, 0, 0);',
      '  bComplex = pTrigger || sqlite3FkRequired(pParse, pTab, 0, 0) || msqObserver(pParse,pTab,TK_DELETE);'));
  s=section(s,'SQLITE_PRIVATE void sqlite3GenerateRowDelete(\n  Parse *pParse,','SQLITE_PRIVATE void sqlite3GenerateRowIndexDelete(\n',x=>{
    x=once(x,'  int iOld = 0;', '  int msqBase=0;\n  int iOld = 0;');
    x=once(x,'  /* If there are any triggers to fire, allocate a range of registers to',
      '  msqBase=msqFrame(pParse,pTab,TK_DELETE,0,0);\n\n  /* If there are any triggers to fire, allocate a range of registers to');
    x=once(x,'  /* Delete the index and table entries. Skip this step if pTab is really',
      '  msqOld(pParse,pTab,iDataCur,msqBase);\n\n  /* Delete the index and table entries. Skip this step if pTab is really');
    return once(x,'  /* Do any ON CASCADE, SET NULL or SET DEFAULT operations required to',
      '  msqCode(pParse,pTab,TK_DELETE,msqBase,0,iLabel);\n\n  /* Do any ON CASCADE, SET NULL or SET DEFAULT operations required to');
  });
  s=section(s,'SQLITE_PRIVATE void sqlite3Insert(\n','/* Make sure "isView" and other macros',x=>{
    x=once(x,'  pTab = sqlite3SrcListLookup(pParse, pTabList);',
      '  int msqBase=0,msqObserved=0;\n  pTab = sqlite3SrcListLookup(pParse, pTabList);');
    x=once(x,'  withoutRowid = !HasRowid(pTab);','  withoutRowid = !HasRowid(pTab);\n  msqObserved=msqObserver(pParse,pTab,TK_INSERT)!=0;');
    x=once(x,'sqlite3BeginWriteOperation(pParse, pSelect || pTrigger, iDb);','sqlite3BeginWriteOperation(pParse, pSelect || pTrigger || msqObserved, iDb);');
    x=once(x,'   && pTrigger==0\n','   && pTrigger==0 && !msqObserved\n');
    x=once(x,'  regData = regRowid+1;','  regData = regRowid+1;\n  msqBase=msqFrame(pParse,pTab,TK_INSERT,0,pColumn);');
    x=once(x,'    if( pTrigger || readsTable(pParse, iDb, pTab) ){','    if( pTrigger || msqObserved || readsTable(pParse, iDb, pTab) ){');
    return once(x,'#ifdef SQLITE_ALLOW_ROWID_IN_VIEW\n  }else if( pParse->bReturning )',
      '    msqCode(pParse,pTab,TK_INSERT,msqBase,regRowid,endOfLoop);\n#ifdef SQLITE_ALLOW_ROWID_IN_VIEW\n  }else if( pParse->bReturning )');
  });
  s=section(s,'SQLITE_PRIVATE void sqlite3Update(\n','/* Make sure "isView"',x=>{
    x=once(x,'  int bFinishSeek = 1;', '  int msqBase=0,msqObserved=0;\n  int bFinishSeek = 1;');
    x=once(x,'  iDb = sqlite3SchemaToIndex(pParse->db, pTab->pSchema);',
      '  iDb = sqlite3SchemaToIndex(pParse->db, pTab->pSchema);\n  msqObserved=msqObserver(pParse,pTab,TK_UPDATE)!=0;');
    x=once(x,'sqlite3BeginWriteOperation(pParse, pTrigger || hasFK, iDb);','sqlite3BeginWriteOperation(pParse, pTrigger || hasFK || msqObserved, iDb);');
    x=once(x,'  /* Start the view context. */','  msqBase=msqFrame(pParse,pTab,TK_UPDATE,pChanges,0);\n\n  /* Start the view context. */');
    x=once(x,'       && !pTrigger\n','       && !pTrigger && !msqObserved\n');
    x=once(x,'    /* Do FK constraint checks. */','    msqOld(pParse,pTab,iDataCur,msqBase);\n\n    /* Do FK constraint checks. */');
    return once(x,'    /* Do any ON CASCADE, SET NULL or SET DEFAULT operations required to',
      '    msqCode(pParse,pTab,TK_UPDATE,msqBase,regNewRowid,labelContinue);\n\n    /* Do any ON CASCADE, SET NULL or SET DEFAULT operations required to');
  });
  const replace=`        if( regTrigCnt ){
          sqlite3MultiWrite(pParse);
          sqlite3GenerateRowDelete(pParse, pTab, pTrigger, iDataCur, iIdxCur,
                                   regNewData, 1, 0, OE_Replace, 1, -1);
          sqlite3VdbeAddOp2(v, OP_AddImm, regTrigCnt, 1); /* incr trigger cnt */
          nReplaceTrig++;`;
  s=once(s,replace,`        if( regTrigCnt || msqObserver(pParse,pTab,TK_DELETE) ){
          sqlite3MultiWrite(pParse);
          sqlite3GenerateRowDelete(pParse, pTab, pTrigger, iDataCur, iIdxCur,
                                   regNewData, 1, 0, OE_Replace, 1, -1);
          if(regTrigCnt){
            sqlite3VdbeAddOp2(v,OP_AddImm,regTrigCnt,1);
            nReplaceTrig++;
          }`);
  return s;
}
module.exports={patch,stockHash};
if(require.main===module){const [input,output]=process.argv.slice(2);fs.writeFileSync(output,patch(fs.readFileSync(input)));}

