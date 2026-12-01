#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dbghelp.h>
#include <oleauto.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Exact-PDB ABI inventory only. This process never calls server functions. */
static void string(const char *text){putchar('"');for(const unsigned char *p=(const unsigned char *)text;*p;p++){if(*p=='"'||*p=='\\'){putchar('\\');putchar(*p);}else if(*p<32)printf("\\u%04x",*p);else putchar(*p);}putchar('"');}
static char *name(HANDLE process,DWORD64 base,ULONG id){
    WCHAR *wide=NULL;if(!SymGetTypeInfo(process,base,id,TI_GET_SYMNAME,&wide)||!wide)return NULL;
    int bytes=WideCharToMultiByte(CP_UTF8,0,wide,-1,NULL,0,NULL,NULL);if(bytes<1||bytes>65536){LocalFree(wide);return NULL;}
    char *result=malloc((size_t)bytes);if(result)WideCharToMultiByte(CP_UTF8,0,wide,-1,result,bytes,NULL,NULL);LocalFree(wide);return result;
}
static TI_FINDCHILDREN_PARAMS *children(HANDLE process,DWORD64 base,ULONG id,ULONG maximum){
    ULONG count=0;if(!SymGetTypeInfo(process,base,id,TI_GET_CHILDRENCOUNT,&count)||count>maximum)return NULL;
    TI_FINDCHILDREN_PARAMS *result=calloc(1,sizeof(*result)+(size_t)count*sizeof(ULONG));if(!result)return NULL;result->Count=count;
    if(count&&!SymGetTypeInfo(process,base,id,TI_FINDCHILDREN,result)){free(result);return NULL;}return result;
}
static int shape(HANDLE process,DWORD64 base,ULONG id,int depth){
    ULONG tag=0,type=0,basic=0;ULONG64 length=0;
    if(depth>3||!SymGetTypeInfo(process,base,id,TI_GET_SYMTAG,&tag)){printf("null");return 0;}
    (void)SymGetTypeInfo(process,base,id,TI_GET_LENGTH,&length);char *label=name(process,base,id);
    printf("{\"tag\":%lu,\"bytes\":%" PRIu64 ",\"name\":",(unsigned long)tag,(uint64_t)length);if(label)string(label);else printf("null");free(label);
    int okay=1;
    if(tag==14||tag==17||tag==20){if(!SymGetTypeInfo(process,base,id,TI_GET_TYPEID,&type)||type==id){okay=0;}else{printf(",\"target\":");okay=shape(process,base,type,depth+1);}}
    if(tag==16){if(!SymGetTypeInfo(process,base,id,TI_GET_BASETYPE,&basic))okay=0;printf(",\"base\":%lu",(unsigned long)basic);}
    if(tag==12){TI_FINDCHILDREN_PARAMS *list=children(process,base,id,64);if(!list)okay=0;printf(",\"values\":{");if(list){for(ULONG index=0;index<list->Count;index++){VARIANT value;memset(&value,0,sizeof(value));char *key=name(process,base,list->ChildId[index]);BOOL found=SymGetTypeInfo(process,base,list->ChildId[index],TI_GET_VALUE,&value);long long number=0;int numeric=1;switch(V_VT(&value)){case VT_I1:number=V_I1(&value);break;case VT_UI1:number=V_UI1(&value);break;case VT_I2:number=V_I2(&value);break;case VT_UI2:number=V_UI2(&value);break;case VT_I4:number=V_I4(&value);break;case VT_UI4:number=V_UI4(&value);break;case VT_I8:number=V_I8(&value);break;case VT_UI8:if(V_UI8(&value)>2147483647)numeric=0;else number=(long long)V_UI8(&value);break;default:numeric=0;}
        if(!key||!found||!numeric||number<0||number>2147483647){fprintf(stderr,"Enum unavailable id=%lu name=%s found=%d variant=%u error=%lu\n",(unsigned long)list->ChildId[index],key?key:"?",(int)found,(unsigned)V_VT(&value),(unsigned long)GetLastError());free(key);okay=0;break;}if(index)putchar(',');string(key);printf(":%lld",number);free(key);}free(list);}putchar('}');}
    putchar('}');return okay;
}
static int function(HANDLE process,DWORD64 base,const char *label){
    SYMBOL_INFO *info=calloc(1,sizeof(*info)+4096);if(!info)return 0;info->SizeOfStruct=sizeof(*info);info->MaxNameLen=4096;
    printf("{\"name\":");string(label);
    if(!SymFromName(process,label,info)||strcmp(info->Name,label)!=0||info->Tag!=5||info->Address<base||!info->Size){printf(",\"error\":\"exact function unavailable\"}");free(info);return 0;}
    ULONG tag=0,count=0,calling=0,result=0,parent=0;
    int okay=SymGetTypeInfo(process,base,info->TypeIndex,TI_GET_SYMTAG,&tag)&&tag==13&&SymGetTypeInfo(process,base,info->TypeIndex,TI_GET_COUNT,&count)&&SymGetTypeInfo(process,base,info->TypeIndex,TI_GET_CALLING_CONVENTION,&calling)&&SymGetTypeInfo(process,base,info->TypeIndex,TI_GET_TYPEID,&result);
    printf(",\"rva\":%" PRIu64 ",\"bytes\":%lu,\"tag\":%lu,\"count\":%lu,\"callingConvention\":%lu,\"className\":",(uint64_t)(info->Address-base),(unsigned long)info->Size,(unsigned long)tag,(unsigned long)count,(unsigned long)calling);
    char *class_name=SymGetTypeInfo(process,base,info->TypeIndex,TI_GET_CLASSPARENTID,&parent)?name(process,base,parent):NULL;if(class_name)string(class_name);else printf("null");free(class_name);
    printf(",\"result\":");if(!shape(process,base,result,0))okay=0;
    TI_FINDCHILDREN_PARAMS *list=children(process,base,info->TypeIndex,16);if(!list)okay=0;printf(",\"arguments\":[");
    if(list){for(ULONG index=0;index<list->Count;index++){ULONG arg=0;if(index)putchar(',');if(!SymGetTypeInfo(process,base,list->ChildId[index],TI_GET_TYPEID,&arg)){printf("null");okay=0;}else if(!shape(process,base,arg,0))okay=0;}free(list);}printf("]}");free(info);return okay;
}
static int data(HANDLE process,DWORD64 base,const char *label){
    SYMBOL_INFO *info=calloc(1,sizeof(*info)+4096);if(!info)return 0;info->SizeOfStruct=sizeof(*info);info->MaxNameLen=4096;
    printf("{\"name\":");string(label);
    if(!SymFromName(process,label,info)||strcmp(info->Name,label)!=0||info->Tag!=7||info->Address<base){printf(",\"error\":\"exact data unavailable\"}");free(info);return 0;}
    printf(",\"rva\":%" PRIu64 ",\"type\":",(uint64_t)(info->Address-base));int okay=shape(process,base,info->TypeIndex,0);printf("}");free(info);return okay;
}
int main(int argc,char **argv){
    if(argc!=3)return 2;HANDLE process=GetCurrentProcess();SymSetOptions(SYMOPT_UNDNAME|SYMOPT_EXACT_SYMBOLS|SYMOPT_FAIL_CRITICAL_ERRORS|SYMOPT_NO_PROMPTS);
    if(!SymInitialize(process,argv[2],FALSE))return 3;DWORD64 base=SymLoadModuleEx(process,NULL,argv[1],NULL,0,0,NULL,0);if(!base)return 4;
    IMAGEHLP_MODULE64 module;memset(&module,0,sizeof(module));module.SizeOfStruct=sizeof(module);
    if(!SymGetModuleInfo64(process,base,&module)||module.PdbUnmatched||module.DbgUnmatched||!module.TypeInfo)return 5;
    const char *names[]={"dd::table_exists","dd::schema_exists","MDL_request::init_with_source","MDL_context::try_acquire_lock","THD::dd_client","THD::db"};int okay=1;printf("{\"functions\":[");
    for(size_t index=0;index<sizeof(names)/sizeof(names[0]);index++){if(index)putchar(',');if(!function(process,base,names[index]))okay=0;}
    printf("],\"lowerCaseTableNames\":");if(!data(process,base,"lower_case_table_names"))okay=0;
    printf("}\n");SymUnloadModule64(process,base);SymCleanup(process);return okay?0:6;
}
