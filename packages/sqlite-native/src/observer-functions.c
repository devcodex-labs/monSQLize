#include "observer-api.h"
#include "observer-functions.h"
#include <string.h>

/* These functions only read the currently executing authenticated frame.
   They neither execute SQL nor install proof from database contents. */
static void observer_value(sqlite3_context *context,int argc,sqlite3_value **argv){
  (void)argc; (void)argv;
  char mask[2001]; /* The pinned engine's SQLITE_MAX_COLUMN is 2000. */
  MsqOriginV1 origin;
  memset(&origin,0,sizeof(origin));
  origin.size=sizeof(origin); origin.abi=MSQ_OBSERVER_ABI;
  origin.context=context; origin.mask=mask; origin.maskCapacity=sizeof(mask);
  int rc=sqlite3_db_config(sqlite3_context_db_handle(context),MSQ_DBCONFIG_OBSERVER,
      MSQ_CTL_ORIGIN,&origin);
  if(rc!=SQLITE_OK){
    sqlite3_result_error(context,"MSQ_OBSERVER_ORIGIN_REQUIRED",-1);
    sqlite3_result_error_code(context,rc);
    return;
  }
  const int kind=(int)(intptr_t)sqlite3_user_data(context);
  if(kind==0) sqlite3_result_text(context,mask,(int)origin.maskBytes,SQLITE_TRANSIENT);
  else if(kind==1) sqlite3_result_int(context,(int)origin.parentIsRoot);
  else sqlite3_result_int(context,(int)origin.op);
}

int monsqlize_register_observer_functions(sqlite3 *db){
  const char *names[]={"monsqlize_observer_mask","monsqlize_observer_root","monsqlize_observer_operation"};
  for(int i=0;i<3;i++){
    int rc=sqlite3_create_function_v2(db,names[i],0,SQLITE_UTF8|SQLITE_INNOCUOUS,
        (void *)(intptr_t)i,observer_value,0,0,0);
    if(rc!=SQLITE_OK) return rc;
  }
  return SQLITE_OK;
}
