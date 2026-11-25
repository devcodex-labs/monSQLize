#include "postgres.h"
#include "access/detoast.h"
#include "catalog/pg_type_d.h"
#include "executor/spi.h"
#include "miscadmin.h"
#include "utils/builtins.h"
#include "utils/array.h"
#include "utils/json.h"
#include "utils/snapmgr.h"
#include "guard.h"

void msq_charge(MsqRequest *request, uint64 rows, uint64 bytes)
{
    CHECK_FOR_INTERRUPTS();
    if (rows > request->max_rows - request->rows || bytes > request->max_bytes - request->bytes)
        ereport(ERROR, (errcode(ERRCODE_PROGRAM_LIMIT_EXCEEDED),
                       errmsg("PostgreSQL guard metadata budget exceeded")));
    request->rows += rows;
    request->bytes += bytes;
}

/* Charge every owned allocation before growing it. Charging the complete new
 * capacity also covers realloc's old/new overlap; it is never a free reset. */
void msq_json_init(MsqRequest *request, StringInfo out)
{
    msq_charge(request,0,1);
    out->data=palloc(1);out->data[0]='\0';out->len=0;out->maxlen=1;out->cursor=0;
}

void msq_json_reserve(MsqRequest *request, StringInfo out, Size additional)
{
    uint64 needed=(uint64)out->len+(uint64)additional+1;
    uint64 capacity,remaining=request->max_bytes-request->bytes;
    CHECK_FOR_INTERRUPTS();
    if(needed>INT_MAX)
        ereport(ERROR,(errcode(ERRCODE_PROGRAM_LIMIT_EXCEEDED),errmsg("Guard JSON size exceeds its native limit")));
    if(needed<=(uint64)out->maxlen)return;
    capacity=Max(needed,(uint64)out->maxlen*2);
    if(capacity>remaining)capacity=needed;
    msq_charge(request,0,capacity);
    out->data=repalloc(out->data,(Size)capacity);out->maxlen=(int)capacity;
}

static void json_bytes(MsqRequest *request,StringInfo out,const char *text,Size length)
{
    msq_json_reserve(request,out,length);
    memcpy(out->data+out->len,text,length);out->len+=(int)length;out->data[out->len]='\0';
}

void msq_json_append(MsqRequest *request,StringInfo out,const char *text)
{
    json_bytes(request,out,text,strlen(text));
}

void msq_json_char(MsqRequest *request,StringInfo out,char value)
{
    json_bytes(request,out,&value,1);
}

void msq_json_string(MsqRequest *request,StringInfo out,const char *text)
{
    const unsigned char *cursor=(const unsigned char *)text,*start=cursor;
    static const char hex[]="0123456789abcdef";
    msq_json_char(request,out,'"');
    while(*cursor){
        unsigned char value=*cursor;
        if(((Size)(cursor-(const unsigned char *)text)&1023)==0)CHECK_FOR_INTERRUPTS();
        if(value=='"'||value=='\\'||value<0x20){
            char escape[6]={'\\','u','0','0',hex[value>>4],hex[value&15]};
            json_bytes(request,out,(const char *)start,(Size)(cursor-start));
            if(value=='"'||value=='\\'){escape[1]=(char)value;json_bytes(request,out,escape,2);}
            else json_bytes(request,out,escape,6);
            start=cursor+1;
        }
        cursor++;
    }
    json_bytes(request,out,(const char *)start,(Size)(cursor-start));msq_json_char(request,out,'"');
}

char *msq_string(Jsonb *json, const char *name, bool nullable)
{
    JsonbValue key, *value;
    key.type = jbvString;
    key.val.string.val = (char *) name;
    key.val.string.len = strlen(name);
    value = findJsonbValueFromContainer(&json->root, JB_FOBJECT, &key);
    if (nullable && (value == NULL || value->type == jbvNull)) return NULL;
    if (value == NULL || value->type != jbvString ||
        memchr(value->val.string.val, '\0', value->val.string.len) != NULL)
        ereport(ERROR, (errcode(ERRCODE_INVALID_PARAMETER_VALUE), errmsg("Invalid PostgreSQL guard string field")));
    return pnstrdup(value->val.string.val, value->val.string.len);
}

/* Fixed catalog queries return only these builtin representations. Determine
 * conversion/detoast cost before invoking any allocating output routine. */
static char *catalog_value(MsqRequest *request,Form_pg_attribute attribute,Datum value)
{
    char fixed[64];Size length;
    if(attribute->atttypid==TEXTARRAYOID){
        Size raw=toast_raw_datum_size(value);const char *output="NON_NULL_SETTINGS";
        /* The source probe permits one exact builtin setting only. Large or
         * otherwise different arrays never need detoasting or array output. */
        if(raw<=128){
            ArrayType *array;msq_charge(request,0,raw);array=DatumGetArrayTypeP(value);
            if(ARR_ELEMTYPE(array)==TEXTOID&&ARR_NDIM(array)==1&&ARR_DIMS(array)[0]==1&&ARR_LBOUND(array)[0]==1&&!ARR_HASNULL(array)){
                text *setting=(text*)ARR_DATA_PTR(array);
                const char expected[]="search_path=pg_catalog";
                if(VARSIZE_ANY_EXHDR(setting)==sizeof(expected)-1&&memcmp(VARDATA_ANY(setting),expected,sizeof(expected)-1)==0)output="{search_path=pg_catalog}";
            }
        }
        msq_charge(request,0,strlen(output)+1);return pstrdup(output);
    }
    if(attribute->atttypid==TEXTOID||attribute->atttypid==BYTEAOID){
        Size raw=toast_raw_datum_size(value);uint64 payload,cost;
        if(raw<VARHDRSZ)ereport(ERROR,(errcode(ERRCODE_DATA_CORRUPTED),errmsg("Guard catalog datum length is invalid")));
        payload=(uint64)raw-VARHDRSZ;
        if(attribute->atttypid==BYTEAOID){
            bytea *binary;char *hex;
            if(payload>(request->max_bytes-request->bytes)/3)
                ereport(ERROR,(errcode(ERRCODE_PROGRAM_LIMIT_EXCEEDED),errmsg("Guard bytea conversion exceeds its byte budget")));
            cost=payload*3+7;msq_charge(request,0,cost);
            binary=DatumGetByteaPP(value);length=VARSIZE_ANY_EXHDR(binary);
            if((uint64)length!=payload)ereport(ERROR,(errcode(ERRCODE_DATA_CORRUPTED),errmsg("Guard bytea size changed while detoasting")));
            hex=palloc(length*2+3);memcpy(hex,"\\x",2);hex_encode(VARDATA_ANY(binary),length,hex+2);hex[length*2+2]='\0';return hex;
        }
        if(payload>(request->max_bytes-request->bytes)/2)
            ereport(ERROR,(errcode(ERRCODE_PROGRAM_LIMIT_EXCEEDED),errmsg("Guard text conversion exceeds its byte budget")));
        msq_charge(request,0,payload*2+5);return text_to_cstring(DatumGetTextPP(value));
    }
    switch(attribute->atttypid){
        case BOOLOID:fixed[0]=DatumGetBool(value)?'t':'f';fixed[1]='\0';break;
        case CHAROID:fixed[0]=DatumGetChar(value);fixed[1]='\0';break;
        case INT2OID:snprintf(fixed,sizeof(fixed),"%d",(int)DatumGetInt16(value));break;
        case INT4OID:snprintf(fixed,sizeof(fixed),"%d",(int)DatumGetInt32(value));break;
        case INT8OID:snprintf(fixed,sizeof(fixed),"%lld",(long long)DatumGetInt64(value));break;
        case OIDOID:snprintf(fixed,sizeof(fixed),"%u",(unsigned int)DatumGetObjectId(value));break;
        case NAMEOID:{const char *name=NameStr(*DatumGetName(value));for(length=0;length<NAMEDATALEN&&name[length];length++){}
            if(length>=NAMEDATALEN)ereport(ERROR,(errcode(ERRCODE_DATA_CORRUPTED),errmsg("Guard name has no native terminator")));
            msq_charge(request,0,length+1);return pnstrdup(name,length);}
        default:ereport(ERROR,(errcode(MAKE_SQLSTATE('M','S','Q','0','1')),errmsg("Guard catalog output type is not qualified")));return NULL;
    }
    length=strlen(fixed);msq_charge(request,0,length+1);return pstrdup(fixed);
}

/* A current active snapshot is supplied by the caller. Fetch one tuple at a
 * time; reject large toasted values before invoking their output function. */
static MsqRows *select_rows(MsqRequest *request, const char *sql, int count,
                    Oid *types, Datum *values, const char *nulls)
{
    MsqRows *rows;
    msq_charge(request,0,sizeof(MsqRows));rows=palloc0(sizeof(MsqRows));
    SPIPlanPtr plan = SPI_prepare(sql, count, types);
    Portal cursor;
    int capacity = 0;
    if (plan == NULL) elog(ERROR, "Could not prepare fixed guard query");
    cursor = SPI_cursor_open(NULL, plan, values, nulls, true);
    rows->columns = cursor->tupDesc->natts;
    msq_charge(request,0,sizeof(char*)*rows->columns);rows->names = palloc(sizeof(char *) * rows->columns);
    for (int column = 0; column < rows->columns; column++){
        msq_charge(request,0,strlen(NameStr(TupleDescAttr(cursor->tupDesc,column)->attname))+1);
        rows->names[column] = pstrdup(NameStr(TupleDescAttr(cursor->tupDesc, column)->attname));
    }
    for (;;) {
        uint64 index;
        SPI_cursor_fetch(cursor, true, 1);
        if (SPI_processed == 0) break;
        msq_charge(request, 1, 2);
        if (rows->count == capacity) {
            capacity = capacity == 0 ? 8 : capacity * 2;
            msq_charge(request,0,sizeof(char**)*capacity);
            rows->values = rows->values == NULL ? palloc(sizeof(char **) * capacity) :
                repalloc(rows->values, sizeof(char **) * capacity);
        }
        for (index = 0; index < SPI_processed; index++) {
            char **row;msq_charge(request,0,sizeof(char*)*rows->columns);row=palloc0(sizeof(char*)*rows->columns);
            for (int column = 0; column < rows->columns; column++) {
                Form_pg_attribute attribute = TupleDescAttr(SPI_tuptable->tupdesc, column);
                bool is_null;
                Datum value = SPI_getbinval(SPI_tuptable->vals[index], SPI_tuptable->tupdesc, column + 1, &is_null);
                if (is_null) { msq_charge(request, 0, 5); continue; }
                row[column]=catalog_value(request,attribute,value);
            }
            rows->values[rows->count++] = row;
        }
        SPI_freetuptable(SPI_tuptable);
    }
    if (SPI_tuptable != NULL) SPI_freetuptable(SPI_tuptable);
    SPI_cursor_close(cursor);
    SPI_freeplan(plan);
    return rows;
}

MsqRows *msq_select(MsqRequest *request, const char *sql, int count,
                    Oid *types, Datum *values, const char *nulls)
{
    MsqRows *rows;
    /* A lock may have waited after request admission. Refresh only this
     * private nested snapshot after the lock, never the business snapshot. */
    PushActiveSnapshot(GetLatestSnapshot());
    rows = select_rows(request, sql, count, types, values, nulls);
    PopActiveSnapshot();
    return rows;
}

void msq_json_rows(MsqRequest *request,StringInfo out, MsqRows *rows)
{
    msq_json_char(request,out,'[');
    for (int index = 0; index < rows->count; index++) {
        if (index) msq_json_char(request,out,',');
        msq_json_char(request,out,'[');
        for (int column = 0; column < rows->columns; column++) {
            if (column) msq_json_char(request,out,',');
            if (rows->values[index][column] == NULL) msq_json_append(request,out,"null");
            else msq_json_string(request,out,rows->values[index][column]);
        }
        msq_json_char(request,out,']');
    }
    msq_json_char(request,out,']');
}
