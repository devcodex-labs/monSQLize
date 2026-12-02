#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "mysql-udf-types.h"
#include "mysql-observer-layout.h"

/* Exact-build effects observers. The original entry retains its fixed domain.
 * The separate document entry accepts only nonreserved BASE names. It reads no
 * trigger body, invokes no C++ method, and never caches a TABLE across calls. */
typedef void *(__cdecl *current_thread_fn)(void);
static INIT_ONCE image_once=INIT_ONCE_STATIC_INIT;
static current_thread_fn current_thread;
static int image_valid;

static int readable(const void *pointer,size_t bytes) {
    MEMORY_BASIC_INFORMATION region;uintptr_t start=(uintptr_t)pointer;
    if(!pointer||bytes>UINTPTR_MAX-start||!VirtualQuery(pointer,&region,sizeof(region))||region.State!=MEM_COMMIT||(region.Protect&(PAGE_GUARD|PAGE_NOACCESS)))return 0;
    DWORD access=region.Protect&0xff;
    if(access!=PAGE_READONLY&&access!=PAGE_READWRITE&&access!=PAGE_WRITECOPY&&access!=PAGE_EXECUTE_READ&&access!=PAGE_EXECUTE_READWRITE&&access!=PAGE_EXECUTE_WRITECOPY)return 0;
    uintptr_t base=(uintptr_t)region.BaseAddress;if(region.RegionSize>UINTPTR_MAX-base)return 0;
    return start>=base&&start+bytes<=base+region.RegionSize;
}
static int sha256(const unsigned char *bytes,ULONG count,unsigned char digest[32]) {
    BCRYPT_ALG_HANDLE algorithm=NULL;BCRYPT_HASH_HANDLE hash=NULL;unsigned char *object=NULL;DWORD size=0,copied=0;int okay=0;
    if(BCryptOpenAlgorithmProvider(&algorithm,BCRYPT_SHA256_ALGORITHM,NULL,0)<0)goto done;
    if(BCryptGetProperty(algorithm,BCRYPT_OBJECT_LENGTH,(PUCHAR)&size,sizeof(size),&copied,0)<0||!size||size>1048576)goto done;
    object=(unsigned char *)calloc(1,size);if(!object)goto done;
    if(BCryptCreateHash(algorithm,&hash,object,size,NULL,0,0)<0||BCryptHashData(hash,(PUCHAR)bytes,count,0)<0||BCryptFinishHash(hash,digest,32,0)<0)goto done;
    okay=1;
done:
    if(hash)BCryptDestroyHash(hash);if(algorithm)BCryptCloseAlgorithmProvider(algorithm,0);free(object);return okay;
}
static BOOL CALLBACK verify_image(PINIT_ONCE once,PVOID parameter,PVOID *context) {
    (void)once;(void)parameter;(void)context;
    unsigned char *image=(unsigned char *)GetModuleHandleW(NULL),digest[32];
    if(!readable(image,sizeof(IMAGE_DOS_HEADER)))return TRUE;
    IMAGE_DOS_HEADER dos;memcpy(&dos,image,sizeof(dos));if(dos.e_magic!=IMAGE_DOS_SIGNATURE||dos.e_lfanew<0||dos.e_lfanew>1048576||!readable(image+dos.e_lfanew,sizeof(IMAGE_NT_HEADERS64)))return TRUE;
    IMAGE_NT_HEADERS64 pe;memcpy(&pe,image+dos.e_lfanew,sizeof(pe));
    if(pe.Signature!=IMAGE_NT_SIGNATURE||pe.FileHeader.Machine!=IMAGE_FILE_MACHINE_AMD64||pe.OptionalHeader.Magic!=IMAGE_NT_OPTIONAL_HDR64_MAGIC||pe.FileHeader.TimeDateStamp!=MSQ_VENDOR_TIMESTAMP||pe.OptionalHeader.SizeOfImage!=MSQ_VENDOR_IMAGE_SIZE)return TRUE;
    if(MSQ_VENDOR_CODEVIEW_RVA>MSQ_VENDOR_IMAGE_SIZE-24||!readable(image+MSQ_VENDOR_CODEVIEW_RVA,24)||memcmp(image+MSQ_VENDOR_CODEVIEW_RVA,"RSDS",4)||memcmp(image+MSQ_VENDOR_CODEVIEW_RVA+4,msq_vendor_guid,16))return TRUE;
    uint32_t age=0;memcpy(&age,image+MSQ_VENDOR_CODEVIEW_RVA+20,4);if(age!=MSQ_VENDOR_PDB_AGE)return TRUE;
    if(MSQ_VENDOR_TEXT_RVA>MSQ_VENDOR_IMAGE_SIZE-MSQ_VENDOR_TEXT_BYTES||!readable(image+MSQ_VENDOR_TEXT_RVA,MSQ_VENDOR_TEXT_BYTES)||!sha256(image+MSQ_VENDOR_TEXT_RVA,MSQ_VENDOR_TEXT_BYTES,digest)||memcmp(digest,msq_vendor_text_sha256,32))return TRUE;
    FARPROC address=GetProcAddress((HMODULE)image,"_current_thd_noinline");if(!address)return TRUE;
    uintptr_t actual_address=0;memcpy(&actual_address,&address,sizeof(actual_address));
    if(actual_address!=(uintptr_t)(image+MSQ_VENDOR_CURRENT_THD_RVA))return TRUE;
    _Static_assert(sizeof(address)==sizeof(current_thread),"Windows function pointer ABI");memcpy(&current_thread,&address,sizeof(address));image_valid=1;return TRUE;
}
static void *pointer_at(const void *object,size_t offset) {void *value=NULL;memcpy(&value,(const unsigned char *)object+offset,8);return value;}
static uint32_t u32_at(const void *object,size_t offset) {uint32_t value=0;memcpy(&value,(const unsigned char *)object+offset,4);return value;}
static int lex_equal(const void *lex,const char *expected,size_t count) {
    if(!readable(lex,MSQ_LEX_SIZE))return 0;void *text=pointer_at(lex,MSQ_LEX_STRING);uint64_t length=0;memcpy(&length,(const unsigned char *)lex+MSQ_LEX_LENGTH,8);
    return count>0&&count<=256&&length==count&&readable(text,count)&&memcmp(text,expected,count)==0;
}
__declspec(dllexport) bool __cdecl __msq_mysql_guard_v1_init(UDF_INIT *init,UDF_ARGS *args,char *message) {
    InitOnceExecuteOnce(&image_once,verify_image,NULL,NULL);
    if(!image_valid){strcpy(message,"Exact MySQL observer image/build proof unavailable");return true;}
    if(args->arg_count!=2||args->arg_type[0]!=STRING_RESULT||args->arg_type[1]!=STRING_RESULT){strcpy(message,"Observer requires database and fixed-table strings");return true;}
    init->maybe_null=false;init->const_item=false;init->decimals=0;init->max_length=20;init->ptr=NULL;return false;
}
static long long observe_open_table(UDF_ARGS *args,int document) {
    if(!image_valid||!current_thread||args->arg_count!=2||!args->args[0]||!args->args[1]||!args->lengths[0]||args->lengths[0]>256||!args->lengths[1]||args->lengths[1]>(document?256:64))return -1;
    const char *database=args->args[0],*name=args->args[1];size_t db_length=args->lengths[0],name_length=args->lengths[1];
    const char *catalog="__msq_scope_catalog",*counter="__msq_row_counters";
    if(document){if(name_length>=6&&_strnicmp(name,"__msq_",6)==0)return -1;}
    else if(!((name_length==strlen(catalog)&&memcmp(name,catalog,name_length)==0)||(name_length==strlen(counter)&&memcmp(name,counter,name_length)==0)))return -1;
    void *thd=current_thread();if(!readable(thd,MSQ_THD_SIZE)||u32_at(thd,MSQ_THD_IN_SUB_STMT)||u32_at(thd,MSQ_THD_LOCKED_TABLES)||u32_at(thd,MSQ_THD_OPEN_STATE_FLAGS))return -1;
    void *table=pointer_at(thd,MSQ_THD_OPEN_TABLES),*seen[64];size_t visited=0,matches=0;long long result=-1;
    while(table){
        if(visited>=64||!readable(table,MSQ_TABLE_SIZE))return -1;
        for(size_t index=0;index<visited;index++)if(seen[index]==table)return -1;seen[visited++]=table;
        void *share=pointer_at(table,MSQ_TABLE_SHARE);if(!readable(share,MSQ_SHARE_SIZE))return -1;
        if(lex_equal((const unsigned char *)share+MSQ_SHARE_DB,database,db_length)&&lex_equal((const unsigned char *)share+MSQ_SHARE_TABLE,name,name_length)){
            if(++matches!=1||pointer_at(table,MSQ_TABLE_THREAD)!=thd||!u32_at(table,MSQ_TABLE_DB_STAT)||*((const unsigned char *)table+MSQ_TABLE_INVALID)||u32_at(share,MSQ_SHARE_TEMP)||*((const unsigned char *)share+MSQ_SHARE_VIEW))return -1;
            result=pointer_at(table,MSQ_TABLE_TRIGGERS)?0:1;
        }
        table=pointer_at(table,MSQ_TABLE_NEXT);
    }
    return matches==1?result:-1;
}
__declspec(dllexport) long long __cdecl __msq_mysql_guard_v1(UDF_INIT *init,UDF_ARGS *args,unsigned char *is_null,unsigned char *error) {
    (void)init;*is_null=0;*error=0;return observe_open_table(args,0);
}
__declspec(dllexport) void __cdecl __msq_mysql_guard_v1_deinit(UDF_INIT *init) {(void)init;}

#include "directory.inc"

/* A separate entry point preserves the fixed-table observer's closed domain.
 * This fact alone does not authorize a document, mapping or SQL statement. */
__declspec(dllexport) bool __cdecl __msq_mysql_document_v1_init(UDF_INIT *init,UDF_ARGS *args,char *message) {
    return __msq_mysql_guard_v1_init(init,args,message);
}
__declspec(dllexport) long long __cdecl __msq_mysql_document_v1(UDF_INIT *init,UDF_ARGS *args,unsigned char *is_null,unsigned char *error) {
    (void)init;*is_null=0;*error=0;
    void *thd=current_thread?current_thread():NULL;
    if(!readable(thd,MSQ_THD_SIZE)||!(u32_at(thd,MSQ_DIRECTORY_THD_SERVER_STATUS)&1))return -1;
    return observe_open_table(args,1);
}
__declspec(dllexport) void __cdecl __msq_mysql_document_v1_deinit(UDF_INIT *init) {(void)init;}
