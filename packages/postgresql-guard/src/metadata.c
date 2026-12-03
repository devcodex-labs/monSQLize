#include "postgres.h"
#include "catalog/namespace.h"
#include "catalog/pg_class_d.h"
#include "catalog/pg_namespace_d.h"
#include "catalog/pg_type_d.h"
#include "mb/pg_wchar.h"
#include "miscadmin.h"
#include "nodes/makefuncs.h"
#include "nodes/primnodes.h"
#include "nodes/readfuncs.h"
#include "storage/lmgr.h"
#include "utils/acl.h"
#include "utils/builtins.h"
#include "utils/json.h"
#include "utils/memutils.h"
#include "utils/numeric.h"
#include "guard.h"

static void stale(void)
{
    ereport(ERROR, (errcode(MAKE_SQLSTATE('M','S','Q','0','1')),
                   errmsg("PostgreSQL relation identity or protected profile changed")));
}
static void check_select(const RangeVar *relation, Oid oid, Oid old_oid, void *argument)
{
    AclResult result;
    if (!OidIsValid(oid)) return;
    result = pg_class_aclcheck(oid, GetUserId(), ACL_SELECT);
    if (result != ACLCHECK_OK) aclcheck_error(result, OBJECT_TABLE, relation->relname);
}
void msq_namespace(MsqRequest *request)
{
    Oid current;
    if (!request->schema[0] || strlen(request->schema) >= NAMEDATALEN) stale();
    current = get_namespace_oid(request->schema, false);
    if (object_aclcheck(NamespaceRelationId, current, GetUserId(), ACL_USAGE) != ACLCHECK_OK)
        aclcheck_error(ACLCHECK_NO_PRIV, OBJECT_SCHEMA, request->schema);
    LockDatabaseObject(NamespaceRelationId, current, 0, AccessShareLock);
    if (current != request->namespace_oid || get_namespace_oid(request->schema, false) != current) stale();
    if (object_aclcheck(NamespaceRelationId, current, GetUserId(), ACL_USAGE) != ACLCHECK_OK)
        aclcheck_error(ACLCHECK_NO_PRIV, OBJECT_SCHEMA, request->schema);
}
static bool same_text(const char *left, const char *right) { return left && strcmp(left, right) == 0; }
static int compare_row(const void *left, const void *right)
{
    return atoi((*(char ** const *) left)[0]) - atoi((*(char ** const *) right)[0]);
}
static int compare_constraint(const void *left, const void *right)
{
    const char *a=(*(char ** const *) left)[1], *b=(*(char ** const *) right)[1];
    return strcmp(a?a:"",b?b:"");
}
static bool format_check(const char *raw)
{
    Node *node;
    OpExpr *operation;
    Var *variable;
    Const *constant;
    int operations=0,variables=0,constants=0;
    if(raw==NULL)return false;
    /* ExtensibleNode readers can invoke extension callbacks. Reject every
     * node tag outside this finite tree before entering the native reader. */
    for(const char *cursor=raw;*cursor;cursor++)if(*cursor=='{'){
        if(strncmp(cursor,"{OPEXPR ",8)==0)operations++;
        else if(strncmp(cursor,"{VAR ",5)==0)variables++;
        else if(strncmp(cursor,"{CONST ",7)==0)constants++;
        else return false;
    }
    if(operations!=1 || variables!=1 || constants!=1)return false;
    node=stringToNode(raw);
    if(!IsA(node,OpExpr))return false;
    operation=(OpExpr*)node;
    if(operation->opno!=96 || operation->opfuncid!=65 || operation->opresulttype!=BOOLOID || operation->opretset ||
        operation->opcollid!=InvalidOid || operation->inputcollid!=InvalidOid || list_length(operation->args)!=2 ||
        !IsA(linitial(operation->args),Var) || !IsA(lsecond(operation->args),Const))return false;
    variable=linitial_node(Var,operation->args);constant=lsecond_node(Const,operation->args);
    return variable->varno==1 && variable->varattno==1 && variable->vartype==INT4OID && variable->vartypmod==-1 &&
        variable->varcollid==InvalidOid && variable->varlevelsup==0 && constant->consttype==INT4OID &&
        constant->consttypmod==-1 && constant->constcollid==InvalidOid && constant->constlen==4 &&
        constant->constbyval && !constant->constisnull && DatumGetInt32(constant->constvalue)==1;
}
static const char *literal_default(MsqRequest *request,char **row)
{
    const char *raw=row[4];
    Node *node;
    Const *value;
    Oid type;
    Size length;
    MemoryContext scratch,previous;
    const char *literal="f";
    /* Read only one finite core node. A stored expression may contain
     * ExtensibleNode readers, so never parse the unqualified tree. */
    if(!same_text(row[5],"") || !same_text(row[6],""))return literal;
    if(!raw || strncmp(raw,"{CONST ",7)!=0 || strchr(raw+1,'{')!=NULL)return literal;
    length=strlen(raw);
    if(strchr(raw,'}')!=raw+length-1)return literal;
    type=(Oid)strtoul(row[2],NULL,10);
    if(type!=BOOLOID && type!=BYTEAOID && type!=INT8OID && type!=INT2OID && type!=INT4OID &&
        type!=TEXTOID && type!=VARCHAROID && type!=NUMERICOID)return literal;
    /* Charge scratch blocks, the node and its possible by-reference Datum
     * before entering the native parser. Release this context per row. */
    msq_charge(request,0,ALLOCSET_SMALL_MAXSIZE+sizeof(Const)+4*length);
    scratch=AllocSetContextCreate(CurrentMemoryContext,"MonSQLize literal default",ALLOCSET_SMALL_SIZES);
    previous=MemoryContextSwitchTo(scratch);
    node=stringToNode(raw);
    if(IsA(node,Const)){
        value=(Const*)node;
        if(value->consttype==type && !(value->constisnull && same_text(row[3],"t"))){
            literal="t";
            if(!value->constisnull && type==INT8OID){
                int64 integer=DatumGetInt64(value->constvalue);
                if(integer < -INT64CONST(9007199254740991) || integer > INT64CONST(9007199254740991))literal="wide";
            }
            if(!value->constisnull && type==NUMERICOID){
                Numeric numeric=DatumGetNumeric(value->constvalue);
                if(numeric_is_nan(numeric) || numeric_is_inf(numeric))literal="f";
            }
        }
    }
    MemoryContextSwitchTo(previous);
    MemoryContextDelete(scratch);
    return literal;
}
static char *fixed_definition(const char *table,char **row)
{
    bool source=same_text(table,"__msq_source") || same_text(table,"__msq_scope_source");
    if(source && same_text(row[0],"c") && same_text(row[1],"{1}") && format_check(row[8]))return "CHECK ((format = 1))";
    if(same_text(row[0],"p") && same_text(row[1],"{1}"))return source?"PRIMARY KEY (format)":
        same_text(table,"__msq_catalog")?"PRIMARY KEY (object_generation)":"PRIMARY KEY (row_key)";
    if(same_text(table,"__msq_catalog") && same_text(row[0],"u")){
        if(same_text(row[1],"{2}"))return "UNIQUE (physical_name)";
        if(same_text(row[1],"{3}"))return "UNIQUE (object_oid)";
    }
    return "UNQUALIFIED CONSTRAINT";
}

/* Only the fixed managed storage profiles are certified here. Dynamic native
 * dependency qualification is separate; unknown application code is never run. */
MsqRows *msq_metadata(MsqRequest *request, const char *table, bool validate)
{
    static const char *source_names[] = {"format","system_identifier","database_oid","schema_oid","installation_anchor","source_generation"};
    static const char *source_types[] = {"23","25","26","26","25","2950"};
    static const char *scope_names[] = {"format","database_oid","schema_oid","source_generation"};
    static const char *scope_types[] = {"23","26","26","2950"};
    static const char *catalog_names[] = {"object_generation","physical_name","object_oid","aliases","next_row","codec_version"};
    static const char *catalog_types[] = {"2950","25","26","17","20","23"};
    static const char *document_names[] = {"row_key","key_digest","canonical_key","document_payload","codec_version","schema_generation"};
    static const char *document_types[] = {"20","17","17","17","23","2950"};
    const char **names = document_names, **types = document_types;
    int expected_columns = 6, expected_constraints = 1;
    bool control = strncmp(table, "__msq_", 6) == 0;
    bool table_profile = same_text(request->opcode, "table-metadata");
    Oid oid, parameter_type = OIDOID;
    Datum parameter;
    MsqRows *base, *attributes, *constraints, *indexes, *keys, *result;
    StringInfoData columns, definitions, details;
    if (!table[0] || strlen(table) >= NAMEDATALEN) stale();
    oid = RangeVarGetRelidExtended(makeRangeVar(request->schema, pstrdup(table), -1),
        request->write ? AccessExclusiveLock : control ? ShareRowExclusiveLock : ShareUpdateExclusiveLock,
        RVR_MISSING_OK, check_select, NULL);
    if (!OidIsValid(oid)) {
        msq_charge(request,0,sizeof(MsqRows)+sizeof(char*)*9+9*7);
        result=palloc0(sizeof(MsqRows));result->columns=9;result->names=palloc(sizeof(char*)*9);
        for(int index=0;index<9;index++){char name[7];snprintf(name,sizeof(name),"meta_%d",index);result->names[index]=pstrdup(name);}
        return result;
    }
    if (pg_class_aclcheck(oid, GetUserId(), ACL_SELECT) != ACLCHECK_OK)
        aclcheck_error(ACLCHECK_NO_PRIV, OBJECT_TABLE, table);
    parameter = ObjectIdGetDatum(oid);
    base = msq_select(request,
        "SELECT c.oid,c.relkind,c.relpersistence,c.relrowsecurity,c.relhasrules,c.relforcerowsecurity,c.relam,c.relispartition,"
        "EXISTS(SELECT 1 FROM pg_catalog.pg_inherits h WHERE h.inhrelid OPERATOR(pg_catalog.=) c.oid OR h.inhparent OPERATOR(pg_catalog.=) c.oid),"
        "(SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger t WHERE t.tgrelid OPERATOR(pg_catalog.=) c.oid) "
        "FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) $1", 1, &parameter_type, &parameter, NULL);
    if (base->count != 1) stale();
    attributes = msq_select(request,
        "SELECT a.attnum,a.attname,a.atttypid,a.attnotnull,a.atthasdef,a.attgenerated,a.attisdropped,"
        "a.attidentity,a.atttypmod,a.attcollation,a.attinhcount,a.atthasmissing,a.attislocal "
        "FROM pg_catalog.pg_attribute a WHERE a.attrelid OPERATOR(pg_catalog.=) $1 AND a.attnum OPERATOR(pg_catalog.>) 0",
        1, &parameter_type, &parameter, NULL);
    Oid constraint_types[2] = {OIDOID, BOOLOID};
    Datum constraint_parameters[2] = {parameter, BoolGetDatum(table_profile)};
    constraints = msq_select(request,
        "SELECT k.contype,k.conkey::pg_catalog.text,k.convalidated,k.condeferrable,k.condeferred,k.conenforced,k.conislocal,k.coninhcount,"
        "CASE WHEN pg_catalog.octet_length(k.conbin::pg_catalog.text) OPERATOR(pg_catalog.>) 8192 THEN NULL ELSE k.conbin::pg_catalog.text END,k.conkey::pg_catalog.text "
        "FROM pg_catalog.pg_constraint k WHERE k.conrelid OPERATOR(pg_catalog.=) $1 AND ($2 OR k.contype OPERATOR(pg_catalog.<>) 'n')",
        2, constraint_types, constraint_parameters, NULL);
    indexes = msq_select(request,
        "SELECT i.indexrelid,c.relam,i.indisvalid,i.indisready,i.indislive,i.indisunique,i.indisprimary,"
        "i.indexprs IS NULL,i.indpred IS NULL,i.indisexclusion,i.indimmediate,i.indnatts,i.indnkeyatts,i.indkey::pg_catalog.text,"
        "i.indclass::pg_catalog.text,i.indcollation::pg_catalog.text,i.indoption::pg_catalog.text "
        "FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) i.indexrelid "
        "WHERE i.indrelid OPERATOR(pg_catalog.=) $1", 1, &parameter_type, &parameter, NULL);
    keys = msq_select(request,
        "SELECT i.indexrelid,o.oid,o.opcnamespace,o.opcintype "
        "FROM pg_catalog.pg_index i CROSS JOIN LATERAL pg_catalog.unnest(i.indclass) u(oid) "
        "LEFT JOIN pg_catalog.pg_opclass o ON o.oid OPERATOR(pg_catalog.=) u.oid "
        "WHERE i.indrelid OPERATOR(pg_catalog.=) $1", 1, &parameter_type, &parameter, NULL);
    for(int index=0;index<constraints->count;index++)constraints->values[index][1]=fixed_definition(table,constraints->values[index]);
    qsort(attributes->values, attributes->count, sizeof(char **), compare_row);
    qsort(constraints->values, constraints->count, sizeof(char **), compare_constraint);
    if (same_text(table,"__msq_source")) { names=source_names;types=source_types;expected_constraints=2; }
    else if (same_text(table,"__msq_scope_source")) { names=scope_names;types=scope_types;expected_columns=4;expected_constraints=2; }
    else if (same_text(table,"__msq_catalog")) { names=catalog_names;types=catalog_types;expected_constraints=3; }
    if (validate) {
        char **row = base->values[0];
        if (!same_text(row[1],"r") || !same_text(row[2],"p") || !same_text(row[3],"f") || !same_text(row[4],"f") ||
            !same_text(row[5],"f") || !same_text(row[6],"2") || !same_text(row[7],"f") || !same_text(row[8],"f") || !same_text(row[9],"0")) stale();
        if (attributes->count != expected_columns || constraints->count != expected_constraints || indexes->count == 0) stale();
        for (int index=0;index<attributes->count;index++) {
            char **a=attributes->values[index];
            if (atoi(a[0]) != index+1 || !same_text(a[1],names[index]) || !same_text(a[2],types[index]) ||
                !same_text(a[3],"t") || !same_text(a[4],"f") || !same_text(a[5],"") || !same_text(a[6],"f") ||
                !same_text(a[7],"") || !same_text(a[8],"-1") || !same_text(a[10],"0") || !same_text(a[11],"f") || !same_text(a[12],"t")) stale();
            if (!same_text(a[9],"0") && !same_text(a[9],"100") && !same_text(a[9],"950") && !same_text(a[9],"951")) stale();
            if (same_text(table,"__msq_catalog") && index==1 && !same_text(a[9],"950")) stale();
        }
        for (int index=0;index<constraints->count;index++) {
            char **k=constraints->values[index];
            const char *expected = expected_constraints==2 ? index==0?"CHECK ((format = 1))":"PRIMARY KEY (format)" :
                expected_constraints==3 ? index==0?"PRIMARY KEY (object_generation)":index==1?"UNIQUE (object_oid)":"UNIQUE (physical_name)" : "PRIMARY KEY (row_key)";
            if (!same_text(k[1],expected) || !same_text(k[2],"t") || !same_text(k[3],"f") || !same_text(k[4],"f") ||
                !same_text(k[5],"t") || !same_text(k[6],"t") || !same_text(k[7],"0")) stale();
        }
        for (int index=0;index<indexes->count;index++) {
            char **i=indexes->values[index];
            if (!same_text(i[1],"403") || !same_text(i[2],"t") || !same_text(i[3],"t") || !same_text(i[4],"t") ||
                !same_text(i[7],"t") || !same_text(i[8],"t") || !same_text(i[9],"f") || !same_text(i[10],"t")) stale();
            /* All fixed-profile indexes must use real positive attribute keys. */
            const char *key=i[13];
            while (*key) { char *end; long value=strtol(key,&end,10); if(end==key || value<1 || value>expected_columns)stale();key=end;while(*key==' ')key++; }
            const char *collation=i[15];
            while(*collation){char *end;long value=strtol(collation,&end,10);if(end==collation || (value!=0&&value!=100&&value!=950&&value!=951))stale();collation=end;while(*collation==' ')collation++;}
        }
        for (int index=0;index<keys->count;index++) {
            char **k=keys->values[index];
            if (!k[1] || strtoul(k[1],NULL,10)>=FirstNormalObjectId || !same_text(k[2],"11")) stale();
        }
    }
    msq_json_init(request,&columns);msq_json_char(request,&columns,'[');
    for (int index=0;index<attributes->count;index++) {
        char **a=attributes->values[index];
        if(index)msq_json_char(request,&columns,',');msq_json_char(request,&columns,'[');msq_json_string(request,&columns,a[1]);
        msq_json_char(request,&columns,',');msq_json_string(request,&columns,a[2]);
        msq_json_append(request,&columns,same_text(a[3],"t")?",true,":",false,");msq_json_append(request,&columns,same_text(a[4],"t")?"true,":"false,");
        msq_json_string(request,&columns,a[5]);msq_json_char(request,&columns,']');
    }
    msq_json_char(request,&columns,']');
    msq_json_init(request,&definitions);msq_json_char(request,&definitions,'[');
    for(int index=0;index<constraints->count;index++){if(index)msq_json_char(request,&definitions,',');if(!constraints->values[index][1])stale();msq_json_string(request,&definitions,constraints->values[index][1]);}
    msq_json_char(request,&definitions,']');
    msq_json_init(request,&details);msq_json_append(request,&details,"{\"base\":");msq_json_rows(request,&details,base);
    msq_json_append(request,&details,",\"attributes\":");msq_json_rows(request,&details,attributes);
    msq_json_append(request,&details,",\"constraints\":");msq_json_rows(request,&details,constraints);
    msq_json_append(request,&details,",\"indexes\":");msq_json_rows(request,&details,indexes);
    msq_json_append(request,&details,",\"opclasses\":");msq_json_rows(request,&details,keys);
    if (table_profile) {
        MsqRows *defaults = msq_select(request,
            "SELECT d.adnum,d.oid,a.atttypid,a.attnotnull,"
            "CASE WHEN pg_catalog.octet_length(d.adbin::pg_catalog.text) OPERATOR(pg_catalog.>) 8192 THEN NULL ELSE d.adbin::pg_catalog.text END,"
            "a.attgenerated,a.attidentity "
            "FROM pg_catalog.pg_attrdef d JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) d.adrelid "
            "AND a.attnum OPERATOR(pg_catalog.=) d.adnum WHERE d.adrelid OPERATOR(pg_catalog.=) $1 "
            "ORDER BY d.adnum USING OPERATOR(pg_catalog.<)",1,&parameter_type,&parameter,NULL);
        for(int index=0;index<defaults->count;index++){
            char **row=defaults->values[index];
            row[2]=(char *)literal_default(request,row);
        }
        msq_json_append(request,&details,",\"defaults\":");msq_json_rows(request,&details,defaults);
        bool insert = pg_class_aclcheck(oid, GetUserId(), ACL_INSERT) == ACLCHECK_OK;
        msq_json_append(request,&details,insert ? ",\"insertAllowed\":true" : ",\"insertAllowed\":false");
        msq_json_append(request,&details,GetDatabaseEncoding() == PG_UTF8 && pg_get_client_encoding() == PG_UTF8
            ? ",\"utf8\":true" : ",\"utf8\":false");
    }
    msq_json_char(request,&details,'}');
    msq_charge(request,0,sizeof(MsqRows)+sizeof(char*)*18+sizeof(char**)+9*7);
    result=palloc0(sizeof(MsqRows));result->count=1;result->columns=9;result->names=palloc(sizeof(char*)*9);result->values=palloc(sizeof(char**));result->values[0]=palloc(sizeof(char*)*9);
    for(int index=0;index<9;index++){char name[7];snprintf(name,sizeof(name),"meta_%d",index);result->names[index]=pstrdup(name);}
    result->values[0][0]=base->values[0][0];result->values[0][1]=base->values[0][1];result->values[0][2]=base->values[0][2];
    result->values[0][3]=same_text(base->values[0][3],"t")?"true":"false";result->values[0][4]=same_text(base->values[0][4],"t")?"true":"false";
    result->values[0][5]=columns.data;result->values[0][6]=definitions.data;result->values[0][7]=base->values[0][9];result->values[0][8]=details.data;
    return result;
}
