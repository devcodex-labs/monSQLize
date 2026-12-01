#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dbghelp.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Single-threaded offline symbol inspection. Never loads or calls mysqld code. */
static void json_string(const char *text) {
    putchar('"');
    for (const unsigned char *p=(const unsigned char *)text;*p;p++) {
        if (*p=='"'||*p=='\\') {putchar('\\');putchar(*p);}
        else if (*p<32) printf("\\u%04x",*p);
        else putchar(*p);
    }
    putchar('"');
}
static char *type_name(HANDLE process,DWORD64 base,ULONG id) {
    WCHAR *wide=NULL;
    if (!SymGetTypeInfo(process,base,id,TI_GET_SYMNAME,&wide)||!wide) return NULL;
    int count=WideCharToMultiByte(CP_UTF8,0,wide,-1,NULL,0,NULL,NULL);
    if (count<1||count>65536) {LocalFree(wide);return NULL;}
    char *result=(char *)malloc((size_t)count);
    if (result) WideCharToMultiByte(CP_UTF8,0,wide,-1,result,count,NULL,NULL);
    LocalFree(wide);return result;
}
static ULONG udt_type(HANDLE process,DWORD64 base,ULONG result) {
    for(int depth=0;result&&depth<8;depth++){
        ULONG tag=0,next=0;if(!SymGetTypeInfo(process,base,result,TI_GET_SYMTAG,&tag))return 0;
        fprintf(stderr,"follow type=%lu tag=%lu\n",(unsigned long)result,(unsigned long)tag);
        if(tag==11)return result;
        if(tag!=14&&tag!=17)return 0;
        if(!SymGetTypeInfo(process,base,result,TI_GET_TYPEID,&next)||next==result){
            if(!SymGetTypeInfo(process,base,result,TI_GET_TYPE,&next)||next==result){fprintf(stderr,"pointee unavailable: %lu\n",(unsigned long)GetLastError());return 0;}
        }
        result=next;
    }
    return 0;
}
static ULONG member_type(HANDLE process,DWORD64 base,const char *owner,const char *member) {
    SYMBOL_INFO *info=(SYMBOL_INFO *)calloc(1,sizeof(SYMBOL_INFO)+2048);if(!info)return 0;
    info->SizeOfStruct=sizeof(SYMBOL_INFO);info->MaxNameLen=2048;
    if(!SymGetTypeFromName(process,base,owner,info)){free(info);return 0;}
    ULONG count=0,result=0;
    if(!SymGetTypeInfo(process,base,info->TypeIndex,TI_GET_CHILDRENCOUNT,&count)||count>6000){free(info);return 0;}
    TI_FINDCHILDREN_PARAMS *children=(TI_FINDCHILDREN_PARAMS *)calloc(1,sizeof(TI_FINDCHILDREN_PARAMS)+(size_t)count*sizeof(ULONG));
    if(!children){free(info);return 0;}children->Count=count;
    if(SymGetTypeInfo(process,base,info->TypeIndex,TI_FINDCHILDREN,children))for(ULONG index=0;index<count;index++){
        char *name=type_name(process,base,children->ChildId[index]);
        if(name&&strcmp(name,member)==0){
            (void)SymGetTypeInfo(process,base,children->ChildId[index],TI_GET_TYPEID,&result);
            fprintf(stderr,"member %s.%s id=%lu type=%lu\n",owner,member,(unsigned long)children->ChildId[index],(unsigned long)result);
        }
        free(name);if(result)break;
    }
    free(children);free(info);
    return udt_type(process,base,result);
}
static int dump_type(HANDLE process,DWORD64 base,const char *name) {
    SYMBOL_INFO *info=(SYMBOL_INFO *)calloc(1,sizeof(SYMBOL_INFO)+2048);
    if (!info) return 0;
    info->SizeOfStruct=sizeof(SYMBOL_INFO);info->MaxNameLen=2048;
    printf("{\"name\":");json_string(name);
    if (!SymGetTypeFromName(process,base,name,info)) {
        ULONG fallback=0;
        if(strcmp(name,"TABLE")==0)fallback=member_type(process,base,"Open_tables_state","open_tables");
        if(strcmp(name,"LEX_CSTRING")==0)fallback=member_type(process,base,"TABLE_SHARE","db");
        if(!fallback){printf(",\"error\":%lu}",(unsigned long)GetLastError());free(info);return 0;}
        info->TypeIndex=fallback;
    }
    ULONG id=udt_type(process,base,info->TypeIndex),count=0;ULONG64 length=0;
    if(!id&&strcmp(name,"TABLE")==0)id=member_type(process,base,"Open_tables_state","open_tables");
    if(!id&&strcmp(name,"LEX_CSTRING")==0)id=member_type(process,base,"TABLE_SHARE","db");
    if (!SymGetTypeInfo(process,base,id,TI_GET_CHILDRENCOUNT,&count)||count>6000||!SymGetTypeInfo(process,base,id,TI_GET_LENGTH,&length)) {
        printf(",\"error\":%lu}",(unsigned long)GetLastError());free(info);return 0;
    }
    TI_FINDCHILDREN_PARAMS *children=(TI_FINDCHILDREN_PARAMS *)calloc(1,sizeof(TI_FINDCHILDREN_PARAMS)+(size_t)count*sizeof(ULONG));
    if (!children) {printf(",\"error\":\"allocation\"}");free(info);return 0;}
    children->Count=count;children->Start=0;
    if (count&&!SymGetTypeInfo(process,base,id,TI_FINDCHILDREN,children)) {printf(",\"error\":%lu}",(unsigned long)GetLastError());free(children);free(info);return 0;}
    printf(",\"typeIndex\":%lu,\"bytes\":%" PRIu64 ",\"members\":[",(unsigned long)id,(uint64_t)length);
    for (ULONG index=0;index<count;index++) {
        ULONG child=children->ChildId[index],offset=0,tag=0,type=0,bit=0;ULONG64 field_bytes=0;
        BOOL has_offset=SymGetTypeInfo(process,base,child,TI_GET_OFFSET,&offset);
        (void)SymGetTypeInfo(process,base,child,TI_GET_SYMTAG,&tag);
        (void)SymGetTypeInfo(process,base,child,TI_GET_TYPEID,&type);
        BOOL has_bytes=SymGetTypeInfo(process,base,type,TI_GET_LENGTH,&field_bytes),has_bit=SymGetTypeInfo(process,base,child,TI_GET_BITPOSITION,&bit);
        char *member=type_name(process,base,child),*underlying=type_name(process,base,type);
        if (index) putchar(',');
        printf("{\"id\":%lu,\"tag\":%lu,\"typeId\":%lu,\"name\":",(unsigned long)child,(unsigned long)tag,(unsigned long)type);
        if (member) json_string(member);else printf("null");
        printf(",\"underlyingName\":");if (underlying) json_string(underlying);else printf("null");
        printf(",\"offset\":");if (has_offset) printf("%lu",(unsigned long)offset);else printf("null");
        printf(",\"bytes\":");if(has_bytes)printf("%" PRIu64,(uint64_t)field_bytes);else printf("null");
        printf(",\"bitPosition\":");if(has_bit)printf("%lu",(unsigned long)bit);else printf("null");putchar('}');
        free(member);free(underlying);
    }
    printf("]}");free(children);free(info);return 1;
}
int main(int argc,char **argv) {
    if (argc!=3) {fprintf(stderr,"Expected exact server image and local PDB directory\n");return 2;}
    HANDLE process=GetCurrentProcess();
    SymSetOptions(SYMOPT_UNDNAME|SYMOPT_EXACT_SYMBOLS|SYMOPT_FAIL_CRITICAL_ERRORS|SYMOPT_NO_PROMPTS);
    if (!SymInitialize(process,argv[2],FALSE)) {fprintf(stderr,"SymInitialize: %lu\n",(unsigned long)GetLastError());return 3;}
    DWORD64 base=SymLoadModuleEx(process,NULL,argv[1],NULL,0,0,NULL,0);
    if (!base) {fprintf(stderr,"SymLoadModuleEx: %lu\n",(unsigned long)GetLastError());SymCleanup(process);return 4;}
    IMAGEHLP_MODULE64 module;memset(&module,0,sizeof(module));module.SizeOfStruct=sizeof(module);
    if (!SymGetModuleInfo64(process,base,&module)||module.PdbUnmatched||module.DbgUnmatched||!module.TypeInfo) {
        fprintf(stderr,"Exact PDB with type information unavailable: %lu\n",(unsigned long)GetLastError());SymCleanup(process);return 5;
    }
    printf("{\"scope\":\"Offline exact PDB type inventory; no runtime ABI qualification\",\"loadedPdb\":");json_string(module.LoadedPdbName);
    printf(",\"pdbAge\":%lu,\"pdbGuid\":\"%08lx-%04x-%04x-",(unsigned long)module.PdbAge,(unsigned long)module.PdbSig70.Data1,module.PdbSig70.Data2,module.PdbSig70.Data3);
    for (int index=0;index<8;index++) {if(index==2)putchar('-');printf("%02x",module.PdbSig70.Data4[index]);}
    printf("\",\"types\":[");
    const char *names[]={"THD","Open_tables_state","TABLE","TABLE_SHARE","Table_trigger_dispatcher","LEX_CSTRING","MDL_context","MDL_request","MDL_key"};int okay=1;
    for (size_t index=0;index<sizeof(names)/sizeof(names[0]);index++) {if(index)putchar(',');if(!dump_type(process,base,names[index]))okay=0;}
    printf("]}\n");SymUnloadModule64(process,base);SymCleanup(process);return okay?0:6;
}
