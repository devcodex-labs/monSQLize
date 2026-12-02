import {createError} from '../../core/errors';
import {attachFailureContext} from '../../core/errors/cleanup';
import type {SqlExecutionContext} from '../../core/runtime/sql-port';
import type {MySQLLease} from './gate-lazy';
import {decodeText} from './catalog';
import {stampMySQLPreDispatch} from './operation-evidence';

type Observer='effects'|'directory'|'document';
const names={effects:'__msq_mysql_guard_v1',directory:'__msq_mysql_catalog_v1',document:'__msq_mysql_document_v1'} as const;
const layout={backend:'mysql' as const,style:'positional' as const,slots:[{name:null,used:true}]};
function records(value:any):Record<string,unknown>[] {if(!Array.isArray(value)||!Array.isArray(value[0])||value[0].some((row:unknown)=>!row||typeof row!=='object'||Array.isArray(row)))throw createError('VALUE_DECODE_FAILED','MySQL observer metadata response is malformed');return value[0];}

/** Called only inside genuine adapter metadata execution. These fixed
 * observers share the same parse-before-call registration fence. */
export async function lockMySQLNativeObserver(lease:MySQLLease,context:SqlExecutionContext,observer:Observer):Promise<void>{
    if(observer!=='effects'&&observer!=='directory'&&observer!=='document')throw createError('INVALID_OPERATION','Unknown internal MySQL observer');
    const name=names[observer],prefix=observer==='effects'?'MYSQL_EFFECTS':observer==='directory'?'MYSQL_DIRECTORY':'MYSQL_DOCUMENT';
    const fail=(reason:string)=>stampMySQLPreDispatch(context,attachFailureContext(createError('SQL_POLICY_UNRESOLVED','MySQL native observer registration is unavailable',{reason:prefix+'_'+reason}),{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})}));
    // Never combine this read with the UDF expression: that would parse a
    // same-name stored-function fallback before taking mysql.func MDL.
    const registered=records(await lease.query('SELECT name,ret,dl,type FROM mysql.func WHERE name=? LIMIT 2 FOR SHARE',[name],layout));
    if(registered.length!==1||decodeText(registered[0]!.name)!==name||String(registered[0]!.ret)!=='2'||decodeText(registered[0]!.dl)!=='monsqlize_mysql_guard_v1.dll'||decodeText(registered[0]!.type)!=='function')throw fail('REGISTRATION_UNAVAILABLE');
    // Actual udf_hash is checked separately from persistent registration.
    // P_S native all-UDF materialization remains a separate open budget axis.
    const cached=records(await lease.query('SELECT UDF_NAME,UDF_RETURN_TYPE,UDF_TYPE,UDF_LIBRARY FROM performance_schema.user_defined_functions WHERE UDF_NAME=? LIMIT 2',[name],layout));
    if(cached.length!==1||decodeText(cached[0]!.UDF_NAME)!==name||decodeText(cached[0]!.UDF_RETURN_TYPE)!=='integer'||decodeText(cached[0]!.UDF_TYPE)!=='function'||decodeText(cached[0]!.UDF_LIBRARY)!=='monsqlize_mysql_guard_v1.dll')throw fail('CACHE_UNAVAILABLE');
}
