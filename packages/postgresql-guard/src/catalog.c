#include "postgres.h"
#include "access/xlog.h"
#include "catalog/namespace.h"
#include "catalog/pg_event_trigger_d.h"
#include "catalog/pg_proc_d.h"
#include "catalog/pg_type_d.h"
#include "miscadmin.h"
#include "storage/lmgr.h"
#include "utils/acl.h"
#include "utils/builtins.h"
#include "utils/lsyscache.h"
#include "guard.h"

static MsqRows *empty_rows(MsqRequest *request)
{
    msq_charge(request,0,sizeof(MsqRows));return palloc0(sizeof(MsqRows));
}

void msq_authorize(MsqRequest *request)
{
    bool installed=strcmp(request->opcode,"installed-attestation")==0;
    Oid type=TEXTOID;
    Datum name=CStringGetTextDatum(installed?"authorize_installed":"authorize");
    MsqRows *rows=msq_select(request,
        "SELECT p.oid,p.proowner,p.prolang,p.prorettype,p.prosecdef,p.prosrc,p.probin,n.nspowner,"
        "r.rolsuper,p.prokind,p.provolatile,p.proparallel,CASE WHEN p.proconfig IS NULL THEN NULL::pg_catalog.text ELSE 'NON_NULL_SETTINGS'::pg_catalog.text END "
        "FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace "
        "JOIN pg_catalog.pg_roles r ON r.oid OPERATOR(pg_catalog.=) p.proowner "
        "WHERE n.nspname OPERATOR(pg_catalog.=) 'monsqlize_guard' AND p.proname OPERATOR(pg_catalog.=) $1 "
        "AND p.pronargs OPERATOR(pg_catalog.=) 0",1,&type,&name,NULL);
    Oid oid;
    if(rows->count!=1)goto denied;
    char **p=rows->values[0];
    if(strcmp(p[1],p[7]) || strcmp(p[2],"13") || strcmp(p[3],"16") || strcmp(p[4],"f") ||
        strcmp(p[5],installed?"msq_guard_authorize_installed":"msq_guard_authorize") || !p[6] || strcmp(p[6],"$libdir/monsqlize_guard") ||
        strcmp(p[8],"t") || strcmp(p[9],"f") || strcmp(p[10],"v") || strcmp(p[11],"u") || p[12])goto denied;
    oid=(Oid)strtoul(p[0],NULL,10);
    /* The marker is never executed, including after CREATE OR REPLACE. Its
     * superuser-owned fixed C definition and current ACL are checked each RPC. */
    if(object_aclcheck(ProcedureRelationId,oid,GetUserId(),ACL_EXECUTE)==ACLCHECK_OK)return;
denied:
    ereport(ERROR,(errcode(ERRCODE_INSUFFICIENT_PRIVILEGE),errmsg("PG_METADATA_GUARD_PERMISSION_UNAVAILABLE")));
}

void msq_ddl_guard(MsqRequest *request)
{
    MsqRows *rows;
    /* Catalog writes for CREATE/ALTER/DROP EVENT TRIGGER require RowExclusive.
     * Hold SHARE before inspecting callbacks and before any managed DDL. */
    LockRelationOid(EventTriggerRelationId,ShareLock);
    rows=msq_select(request,"SELECT oid FROM pg_catalog.pg_event_trigger WHERE evtenabled OPERATOR(pg_catalog.<>) 'D'",0,NULL,NULL,NULL);
    if(rows->count)
        ereport(ERROR,(errcode(MAKE_SQLSTATE('M','S','Q','0','2')),errmsg("DDL callback dependencies are not qualified for atomic managed creation")));
}

MsqRows *msq_dispatch(MsqRequest *request)
{
    Oid types[2]={TEXTOID,TEXTOID};
    Datum values[2]={(Datum)0,(Datum)0};
    char nulls[2]={' ','n'};
    char *qualified;
    if(strcmp(request->opcode,"status")==0)return empty_rows(request);
    if(strcmp(request->opcode,"installed-attestation")==0){
        MsqRows *result;char system[32];Size directory_length=strlen(DataDir);
        snprintf(system,sizeof(system),"%llu",(unsigned long long)GetSystemIdentifier());
        msq_charge(request,1,sizeof(MsqRows)+sizeof(char*)*4+sizeof(char**)+strlen(system)+1+directory_length+1);
        result=palloc0(sizeof(MsqRows));
        result->columns=2;result->count=1;result->names=palloc(sizeof(char*)*2);result->values=palloc(sizeof(char**));result->values[0]=palloc(sizeof(char*)*2);
        result->names[0]="system_identifier";result->names[1]="data_directory";
        result->values[0][0]=pstrdup(system);result->values[0][1]=pstrdup(DataDir);
        return result;
    }
    if(strcmp(request->opcode,"ddl_guard")==0){msq_ddl_guard(request);return empty_rows(request);}
    if(strcmp(request->opcode,"relation_metadata")==0 || strcmp(request->opcode,"table-metadata")==0){
        if(request->table==NULL)goto invalid;
        return msq_metadata(request,request->table,false);
    }
    if(strcmp(request->opcode,"objects")==0){
        types[0]=OIDOID;values[0]=ObjectIdGetDatum(request->namespace_oid);
        return msq_select(request,"SELECT c.relname::pg_catalog.text,c.oid::pg_catalog.text FROM pg_catalog.pg_class c "
            "WHERE c.relnamespace OPERATOR(pg_catalog.=) $1 "
            "AND (c.relname OPERATOR(pg_catalog.=) '__msq_source' OR c.relname OPERATOR(pg_catalog.=) '__msq_scope_source' "
            "OR c.relname OPERATOR(pg_catalog.=) '__msq_catalog') ORDER BY c.relname",1,types,values,NULL);
    }
    if(strcmp(request->opcode,"object-exists")==0){
        if(request->table==NULL)goto invalid;
        types[0]=OIDOID;values[0]=ObjectIdGetDatum(request->namespace_oid);msq_charge(request,0,strlen(request->table)+VARHDRSZ);values[1]=CStringGetTextDatum(request->table);
        return msq_select(request,"SELECT c.oid::pg_catalog.text FROM pg_catalog.pg_class c WHERE c.relnamespace OPERATOR(pg_catalog.=) $1 AND c.relname OPERATOR(pg_catalog.=) $2",2,types,values,NULL);
    }
    if(strcmp(request->opcode,"function-meta")==0){
        types[0]=OIDOID;values[0]=ObjectIdGetDatum(request->namespace_oid);
        return msq_select(request,"SELECT p.oid::pg_catalog.text,p.proowner::pg_catalog.text,p.prosecdef::pg_catalog.text,p.prosrc,p.proconfig "
            "FROM pg_catalog.pg_proc p WHERE p.pronamespace OPERATOR(pg_catalog.=) $1 "
            "AND p.proname OPERATOR(pg_catalog.=) '__msq_source_probe' AND p.pronargs OPERATOR(pg_catalog.=) 0",1,types,values,NULL);
    }
    if(strcmp(request->opcode,"source-read")==0 || strcmp(request->opcode,"scope-source-read")==0){
        const char *table=strcmp(request->opcode,"source-read")==0?"__msq_source":"__msq_scope_source";
        MsqRows *metadata=msq_metadata(request,table,true);
        if(metadata->count!=1)goto invalid;
        qualified=quote_qualified_identifier(request->schema,table);
        return msq_select(request,strcmp(request->opcode,"source-read")==0 ?
            psprintf("SELECT format::pg_catalog.text,system_identifier,database_oid::pg_catalog.text,schema_oid::pg_catalog.text,installation_anchor,source_generation::pg_catalog.text FROM %s",qualified):
            psprintf("SELECT format::pg_catalog.text,database_oid::pg_catalog.text,schema_oid::pg_catalog.text,source_generation::pg_catalog.text FROM %s",qualified),0,NULL,NULL,NULL);
    }
    if(strcmp(request->opcode,"registry-owner")==0){
        const char *name=request->table, *oid=request->key;
        if(name==NULL || oid==NULL || !oid[0] || strlen(oid)>10 || strspn(oid,"0123456789")!=strlen(oid))goto invalid;
        if(msq_metadata(request,"__msq_catalog",true)->count!=1)goto invalid;
        qualified=quote_qualified_identifier(request->schema,"__msq_catalog");
        msq_charge(request,0,strlen(name)+strlen(oid)+VARHDRSZ*2);
        values[0]=CStringGetTextDatum(name);
        values[1]=CStringGetTextDatum(oid);
        return msq_select(request,psprintf("SELECT physical_name FROM %s WHERE physical_name OPERATOR(pg_catalog.=) $1 "
            "OR object_oid OPERATOR(pg_catalog.=) $2::pg_catalog.oid",qualified),2,types,values,NULL);
    }
    if(strcmp(request->opcode,"registry-find")==0 || strcmp(request->opcode,"registry-alias-page")==0){
        MsqRows *metadata=msq_metadata(request,"__msq_catalog",true);
        if(metadata->count!=1)goto invalid;
        qualified=quote_qualified_identifier(request->schema,"__msq_catalog");
        if(request->key!=NULL){msq_charge(request,0,strlen(request->key)+VARHDRSZ);values[0]=CStringGetTextDatum(request->key);nulls[0]=' ';}else nulls[0]='n';
        return msq_select(request,strcmp(request->opcode,"registry-find")==0 ?
            psprintf("SELECT object_generation::pg_catalog.text,object_oid::pg_catalog.text,aliases,next_row::pg_catalog.text,codec_version::pg_catalog.text FROM %s WHERE physical_name OPERATOR(pg_catalog.=) $1",qualified):
            psprintf("SELECT physical_name,aliases FROM %s WHERE ($1::pg_catalog.text IS NULL OR physical_name OPERATOR(pg_catalog.>) $1::pg_catalog.text COLLATE pg_catalog.\"C\") ORDER BY physical_name COLLATE pg_catalog.\"C\" LIMIT 1",qualified),1,types,values,nulls);
    }
invalid:
    ereport(ERROR,(errcode(ERRCODE_INVALID_PARAMETER_VALUE),errmsg("Unknown or incomplete fixed PostgreSQL guard operation")));
    return NULL;
}
