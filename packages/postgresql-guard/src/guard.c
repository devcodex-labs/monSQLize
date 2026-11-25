#include "postgres.h"
#include "fmgr.h"
#include "access/xact.h"
#include "executor/spi.h"
#include "miscadmin.h"
#include "storage/lock.h"
#include "storage/proc.h"
#include "utils/builtins.h"
#include "utils/guc.h"
#include "utils/json.h"
#include "utils/snapmgr.h"
#include "guard.h"
#if PG_VERSION_NUM != 180007
#error This build requires the qualified PostgreSQL 18.7 headers and server.
#endif
PG_MODULE_MAGIC_EXT(.name = "monsqlize_guard", .version = MSQ_GUARD_VERSION);
PG_FUNCTION_INFO_V1(msq_guard_authorize);
PG_FUNCTION_INFO_V1(msq_guard_authorize_installed);
static char *request_value;
static char *reply_value;
typedef struct RequestFrame {
    unsigned int state;
    VirtualTransactionId transaction;
    SubTransactionId subtransaction;
    CommandId command;
} RequestFrame;
static RequestFrame *active_frame;

static void finish_frame(void)
{
    if (active_frame != NULL && active_frame->state == 1) active_frame->state = 2;
}
static void transaction_event(XactEvent event, void *argument) { finish_frame(); }
static void subtransaction_event(SubXactEvent event, SubTransactionId child, SubTransactionId parent, void *argument) { finish_frame(); }

static bool check_request(char **value, void **extra, GucSource source)
{
    RequestFrame *frame;
    if (*value == NULL || !(*value)[0]) return true;
    if (source != PGC_S_SESSION || !IsTransactionState() || IsInParallelMode()) {
        GUC_check_errcode(ERRCODE_INVALID_PARAMETER_VALUE);
        GUC_check_errmsg("A guard request requires a current nonparallel transaction");
        return false;
    }
    if (strlen(*value) > 16384) {
        GUC_check_errcode(ERRCODE_PROGRAM_LIMIT_EXCEEDED);
        GUC_check_errmsg("PostgreSQL guard request is too large");
        return false;
    }
    frame = guc_malloc(ERROR, sizeof(RequestFrame));
    frame->state = 0;
    GET_VXID_FROM_PGPROC(frame->transaction, *MyProc);
    frame->subtransaction = GetCurrentSubTransactionId();
    frame->command = GetCurrentCommandId(true);
    *extra = frame;
    return true;
}
static void assign_request(const char *value, void *extra) { active_frame = extra; }

static uint64 positive_integer(Jsonb *json, const char *name, uint64 maximum)
{
    char *text = msq_string(json, name, false), *end;
    uint64 value;
    if (!text[0] || strspn(text, "0123456789") != strlen(text))
        ereport(ERROR, (errcode(ERRCODE_INVALID_PARAMETER_VALUE), errmsg("Invalid guard integer")));
    errno = 0;
    value = strtoull(text, &end, 10);
    if (errno != 0 || *end || value > maximum)
        ereport(ERROR, (errcode(ERRCODE_INVALID_PARAMETER_VALUE), errmsg("Guard integer is out of range")));
    return value;
}

static const char *show_reply(void)
{
    VirtualTransactionId current;
    Jsonb *json;
    MsqRequest request = {0};
    MsqRows *rows;
    Snapshot snapshot;
    StringInfoData output;
    char *result;
    if (active_frame == NULL || active_frame->state == 2)
        return "{\"protocol\":\"" MSQ_GUARD_PROTOCOL "\",\"passive\":true}";
    if (active_frame->state != 0 || !IsTransactionState() || IsInParallelMode())
        ereport(ERROR, (errcode(ERRCODE_OBJECT_NOT_IN_PREREQUISITE_STATE), errmsg("Guard request is not executable")));
    GET_VXID_FROM_PGPROC(current, *MyProc);
    if (!VirtualTransactionIdEquals(active_frame->transaction, current) ||
        active_frame->subtransaction != GetCurrentSubTransactionId() || active_frame->command != GetCurrentCommandId(false)) {
        active_frame->state = 2;
        ereport(ERROR, (errcode(ERRCODE_OBJECT_NOT_IN_PREREQUISITE_STATE), errmsg("Guard request belongs to an earlier command")));
    }
    active_frame->state = 1;
    json = DatumGetJsonbP(DirectFunctionCall1(jsonb_in, CStringGetDatum(request_value)));
    if (!JB_ROOT_IS_OBJECT(json) || JB_ROOT_COUNT(json) != 11 ||
        strcmp(msq_string(json, "protocol", false), MSQ_GUARD_PROTOCOL) != 0)
        ereport(ERROR, (errcode(ERRCODE_INVALID_PARAMETER_VALUE), errmsg("Invalid guard protocol")));
    request.opcode = msq_string(json, "opcode", false);
    request.nonce = msq_string(json, "nonce", false);
    request.schema = msq_string(json, "schema", false);
    request.table = msq_string(json, "table", true);
    request.key = msq_string(json, "key", true);
    request.namespace_oid = (Oid) positive_integer(json, "schemaOid", PG_UINT32_MAX);
    request.max_rows = positive_integer(json, "maxRows", 100000);
    request.max_bytes = positive_integer(json, "maxBytes", 67108864);
    {
        char *access=msq_string(json, "access", false);
        if(strcmp(access,"write") && strcmp(access,"read"))
            ereport(ERROR,(errcode(ERRCODE_INVALID_PARAMETER_VALUE),errmsg("Invalid guard access mode")));
        request.write = strcmp(access, "write") == 0;
    }
    if (strcmp(msq_string(json, "build", false), MSQ_GUARD_BUILD) != 0)
        ereport(ERROR, (errcode(ERRCODE_FEATURE_NOT_SUPPORTED), errmsg("PG_METADATA_GUARD_VERSION_MISMATCH")));
    if (!request.nonce[0] || strlen(request.nonce) > 128)
        ereport(ERROR, (errcode(ERRCODE_INVALID_PARAMETER_VALUE), errmsg("Invalid guard nonce")));
    if (SPI_connect() != SPI_OK_CONNECT) elog(ERROR, "Could not enter guard SPI context");
    snapshot = RegisterSnapshot(GetLatestSnapshot());
    PushActiveSnapshot(snapshot);
    /* Do not intercept PostgreSQL longjmp with a different Windows C runtime.
     * ERROR unwinds SPI and owned snapshots through backend (sub)transaction
     * cleanup. Callbacks only consume the frame; they perform no database work. */
    {
        msq_authorize(&request);
        msq_namespace(&request);
        rows = msq_dispatch(&request);
        char header[1024];int length;
        msq_json_init(&request,&output);
        msq_json_append(&request,&output,"{\"protocol\":\"" MSQ_GUARD_PROTOCOL "\",\"opcode\":");
        msq_json_string(&request,&output,request.opcode);
        msq_json_append(&request,&output,",\"nonce\":");msq_json_string(&request,&output,request.nonce);
        length=snprintf(header,sizeof(header),",\"module\":{\"version\":\"%s\",\"build\":\"%s\",\"postgresVersion\":%d},"
            "\"scope\":{\"backendPid\":%d,\"databaseOid\":\"%u\",\"schemaOid\":\"%u\",\"roleOid\":\"%u\",\"virtualTransaction\":\"%d/%u\"},"
            "\"columns\":[",
            MSQ_GUARD_VERSION, MSQ_GUARD_BUILD, PG_VERSION_NUM, MyProcPid, MyDatabaseId, request.namespace_oid,
            GetUserId(), current.procNumber, current.localTransactionId);
        if(length<0||(Size)length>=sizeof(header))elog(ERROR,"Guard fixed header exceeds its native buffer");
        msq_json_append(&request,&output,header);
        for (int column = 0; column < rows->columns; column++) {
            if (column) msq_json_char(&request,&output,',');
            msq_json_string(&request,&output,rows->names[column]);
        }
        msq_json_append(&request,&output,"],\"rows\":");msq_json_rows(&request,&output,rows);
        /* Reserve the complete tail and the cross-SPI result copy before
         * formatting usage. Neither operation can underreport later growth. */
        msq_json_reserve(&request,&output,128);
        msq_charge(&request,0,(uint64)output.len+128);
        length=snprintf(header,sizeof(header),",\"usage\":{\"rows\":\"%llu\",\"bytes\":\"%llu\"}}",(unsigned long long)request.rows,(unsigned long long)request.bytes);
        if(length<0||length>=128)elog(ERROR,"Guard fixed usage tail exceeds its reservation");
        msq_json_append(&request,&output,header);
        result = SPI_palloc(output.len + 1);
        memcpy(result, output.data, output.len + 1);
        PopActiveSnapshot();
        UnregisterSnapshot(snapshot);
    }
    if (SPI_finish() != SPI_OK_FINISH) elog(ERROR, "Could not leave guard SPI context");
    active_frame->state = 2;
    return result;
}

void _PG_init(void)
{
    RegisterXactCallback(transaction_event, NULL);
    RegisterSubXactCallback(subtransaction_event, NULL);
    DefineCustomStringVariable("monsqlize_guard.request", "Private guard request", NULL,
        &request_value, "", PGC_USERSET, GUC_NO_SHOW_ALL | GUC_NOT_IN_SAMPLE, check_request, assign_request, NULL);
    DefineCustomStringVariable("monsqlize_guard.reply", "Private guard response", NULL,
        &reply_value, "", PGC_INTERNAL, GUC_NO_SHOW_ALL | GUC_NOT_IN_SAMPLE, NULL, NULL, show_reply);
    MarkGUCPrefixReserved("monsqlize_guard");
}
/* This SQL-visible function is only an EXECUTE authorization marker. The GUC
 * checks its current native identity and ACL without ever invoking its body. */
Datum msq_guard_authorize(PG_FUNCTION_ARGS) { PG_RETURN_BOOL(true); }
Datum msq_guard_authorize_installed(PG_FUNCTION_ARGS) { PG_RETURN_BOOL(true); }
