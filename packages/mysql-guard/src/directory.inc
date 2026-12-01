/* Private implementation included by guard.c to share its loaded-image fence.
 * Only four fixed TABLE/VIEW names are observed. No application SQL is parsed. */
#include "mysql-directory-layout.h"
typedef void *(__cdecl *directory_getter_fn)(void *);
typedef bool (__cdecl *directory_exists_fn)(void *,const char *,const char *,bool *);
typedef bool (__cdecl *directory_schema_fn)(void *,const char *,bool *);
typedef void (__cdecl *directory_initialize_fn)(void *,int,const char *,const char *,int,int,const char *,unsigned int);
typedef bool (__cdecl *directory_lock_fn)(void *,void *);
static directory_getter_fn directory_client,directory_database;
static directory_exists_fn directory_exists;
static directory_schema_fn directory_schema;
static directory_initialize_fn directory_initialize;
static directory_lock_fn directory_try_lock;
static const unsigned char *directory_lower_case;
static INIT_ONCE directory_once=INIT_ONCE_STATIC_INIT;
static int directory_valid;
static const char *directory_names[]={"__msq_scope_catalog","__msq_row_counters","__msq_source","__msq_catalog"};

static int directory_code(unsigned char *image,uint32_t rva,uint32_t bytes,const unsigned char expected[32]){
    unsigned char digest[32];
    return bytes&&bytes<=MSQ_VENDOR_TEXT_BYTES&&rva>=MSQ_VENDOR_TEXT_RVA&&rva<=MSQ_VENDOR_TEXT_RVA+MSQ_VENDOR_TEXT_BYTES-bytes&&readable(image+rva,bytes)&&sha256(image+rva,bytes,digest)&&!memcmp(digest,expected,32);
}
static void directory_bind(void *target,unsigned char *image,uint32_t rva){uintptr_t address=(uintptr_t)(image+rva);memcpy(target,&address,sizeof(address));}
static BOOL CALLBACK directory_verify(PINIT_ONCE once,PVOID parameter,PVOID *context){
    (void)once;(void)parameter;(void)context;InitOnceExecuteOnce(&image_once,verify_image,NULL,NULL);if(!image_valid)return TRUE;
    unsigned char *image=(unsigned char *)GetModuleHandleW(NULL);
    FARPROC lower_case=GetProcAddress((HMODULE)image,"?lower_case_table_names@@3IA");
    if((uintptr_t)lower_case!=(uintptr_t)(image+MSQ_DIRECTORY_LOWER_CASE_TABLE_NAMES_RVA)||!readable(image+MSQ_DIRECTORY_LOWER_CASE_TABLE_NAMES_RVA,4))return TRUE;
    directory_lower_case=image+MSQ_DIRECTORY_LOWER_CASE_TABLE_NAMES_RVA;
    if(!directory_code(image,MSQ_DIRECTORY_EXISTS_RVA,MSQ_DIRECTORY_EXISTS_BYTES,msq_directory_exists_sha256)
       ||!directory_code(image,MSQ_DIRECTORY_SCHEMA_RVA,MSQ_DIRECTORY_SCHEMA_BYTES,msq_directory_schema_sha256)
       ||!directory_code(image,MSQ_DIRECTORY_INITIALIZE_RVA,MSQ_DIRECTORY_INITIALIZE_BYTES,msq_directory_initialize_sha256)
       ||!directory_code(image,MSQ_DIRECTORY_TRY_LOCK_RVA,MSQ_DIRECTORY_TRY_LOCK_BYTES,msq_directory_try_lock_sha256)
       ||!directory_code(image,MSQ_DIRECTORY_CLIENT_RVA,MSQ_DIRECTORY_CLIENT_BYTES,msq_directory_client_sha256)
       ||!directory_code(image,MSQ_DIRECTORY_DATABASE_RVA,MSQ_DIRECTORY_DATABASE_BYTES,msq_directory_database_sha256))return TRUE;
    _Static_assert(sizeof(directory_exists)==sizeof(uintptr_t)&&sizeof(directory_initialize)==sizeof(uintptr_t)&&sizeof(directory_try_lock)==sizeof(uintptr_t)&&sizeof(directory_client)==sizeof(uintptr_t),"Exact Windows x64 function-pointer ABI");
    directory_bind(&directory_exists,image,MSQ_DIRECTORY_EXISTS_RVA);directory_bind(&directory_schema,image,MSQ_DIRECTORY_SCHEMA_RVA);directory_bind(&directory_initialize,image,MSQ_DIRECTORY_INITIALIZE_RVA);
    directory_bind(&directory_try_lock,image,MSQ_DIRECTORY_TRY_LOCK_RVA);directory_bind(&directory_client,image,MSQ_DIRECTORY_CLIENT_RVA);directory_bind(&directory_database,image,MSQ_DIRECTORY_DATABASE_RVA);directory_valid=1;return TRUE;
}
static int directory_lock(void *mdl,int space,const char *database,const char *name,int type){
    union {uint64_t alignment;unsigned char bytes[MSQ_DIRECTORY_MDL_REQUEST_SIZE];} request;memset(&request,0,sizeof(request));
    // No DLL-owned filename pointer is retained in Performance Schema tickets.
    directory_initialize(request.bytes,space,database,name,type,MSQ_DIRECTORY_DURATION_TRANSACTION,NULL,0);
    if(directory_try_lock(mdl,request.bytes))return 0;
    // A successful nonblocking attempt can still have no granted ticket.
    return pointer_at(request.bytes,MSQ_DIRECTORY_MDL_REQUEST_TICKET)!=NULL;
}
static int directory_temporary(void *thd,const char *database,size_t length){
    void *table=pointer_at(thd,MSQ_DIRECTORY_THD_TEMPORARY_TABLES),*seen[64];size_t count=0;
    while(table){if(count>=64||!readable(table,MSQ_TABLE_SIZE))return -1;for(size_t index=0;index<count;index++)if(seen[index]==table)return -1;seen[count++]=table;
        void *share=pointer_at(table,MSQ_TABLE_SHARE);if(!readable(share,MSQ_SHARE_SIZE))return -1;
        if(lex_equal((const unsigned char *)share+MSQ_SHARE_DB,database,length))for(size_t index=0;index<4;index++)if(lex_equal((const unsigned char *)share+MSQ_SHARE_TABLE,directory_names[index],strlen(directory_names[index])))return 1;
        table=pointer_at(table,MSQ_TABLE_NEXT);
    }return 0;
}
__declspec(dllexport) bool __cdecl __msq_mysql_catalog_v1_init(UDF_INIT *init,UDF_ARGS *args,char *message){
    InitOnceExecuteOnce(&directory_once,directory_verify,NULL,NULL);
    if(!directory_valid){strcpy(message,"Exact MySQL directory image/ABI proof unavailable");return true;}
    if(args->arg_count!=1||args->arg_type[0]!=STRING_RESULT){strcpy(message,"Directory observer requires the actual database string");return true;}
    init->maybe_null=false;init->const_item=false;init->decimals=0;init->max_length=20;init->ptr=NULL;return false;
}
__declspec(dllexport) long long __cdecl __msq_mysql_catalog_v1(UDF_INIT *init,UDF_ARGS *args,unsigned char *is_null,unsigned char *error){
    (void)init;*is_null=0;*error=0;
    // Only mode 1 has a qualified canonical-key path. Mode 2 needs schema
    // folding identical to dd::mdl_lock_schema before any dictionary call.
    if(!directory_valid||u32_at(directory_lower_case,0)!=1||!current_thread||args->arg_count!=1||!args->args[0]||!args->lengths[0]||args->lengths[0]>MSQ_DIRECTORY_MAX_DB_BYTES||memchr(args->args[0],0,args->lengths[0]))return -1;
    void *thd=current_thread();if(!readable(thd,MSQ_THD_SIZE)||u32_at(thd,MSQ_THD_IN_SUB_STMT)||u32_at(thd,MSQ_THD_LOCKED_TABLES)||u32_at(thd,MSQ_THD_OPEN_STATE_FLAGS)||!(u32_at(thd,MSQ_DIRECTORY_THD_SERVER_STATUS)&1))return -1;
    const char *database=args->args[0];size_t length=args->lengths[0];
    if(!lex_equal(directory_database(thd),database,length)||directory_temporary(thd,database,length)!=0)return -1;
    char terminated[MSQ_DIRECTORY_MAX_DB_BYTES+1];memcpy(terminated,database,length);terminated[length]=0;
    void *mdl=(unsigned char *)thd+MSQ_DIRECTORY_THD_MDL_CONTEXT;if(!readable(mdl,MSQ_DIRECTORY_MDL_CONTEXT_SIZE))return -1;
    // The dictionary helper also takes schema protection. Establish it first
    // without waiting, then pin all four names, including currently absent ones.
    if(!directory_lock(mdl,MSQ_DIRECTORY_NAMESPACE_SCHEMA,terminated,"",MSQ_DIRECTORY_TYPE_IX))return -2;
    bool schema_present=false;if(directory_schema(thd,terminated,&schema_present))return -1;if(!schema_present)return -3;
    for(size_t index=0;index<4;index++)if(!directory_lock(mdl,MSQ_DIRECTORY_NAMESPACE_TABLE,terminated,directory_names[index],MSQ_DIRECTORY_TYPE_SHARED))return -2;
    void *client=directory_client(thd);if(!readable(client,1))return -1;long long mask=0;
    for(size_t index=0;index<4;index++){bool exists=false;if(directory_exists(client,terminated,directory_names[index],&exists))return -1;if(exists)mask|=(long long)1<<index;}
    return mask;
}
__declspec(dllexport) void __cdecl __msq_mysql_catalog_v1_deinit(UDF_INIT *init){(void)init;}
