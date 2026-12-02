import {createError} from '../../core/errors';
import {attachFailureContext} from '../../core/errors/cleanup';
import type {SqlExecutionContext,SqlSourcePort,SqlUnitOfWork} from '../../core/runtime/sql-port';
import {executeSqlUnit} from '../../core/runtime/sql-source';
import {assertMySQLSource,metadataExecution} from './physical';
import type {MySQLResourceOwner} from './owner';
import {quoteIdentifier} from './compiler';
import {stampMySQLPreDispatch} from './operation-evidence';
import type {MySQLMetadataBudget} from './metadata-budget';
import {lockMySQLNativeObserver} from './native-observer-registration';

const functionName='__msq_mysql_guard_v1';
const binding=(count:number)=>({backend:'mysql' as const,style:'positional' as const,slots:Array.from({length:count},()=>({name:null,used:true}))});
function scopedFailure(context:Pick<SqlExecutionContext,'operationId'|'transactionId'>,reason:string,cause?:Error,trigger=false):Error {
    const error=createError(trigger?'MAPPING_INVALID':'SQL_POLICY_UNRESOLVED',trigger?'MySQL internal metadata has an indirect trigger effect':'MySQL current metadata effects proof is unavailable',{reason},cause);
    return attachFailureContext(error,{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})});
}
function failure(context:SqlExecutionContext,reason:string,cause?:Error,trigger=false):Error {return stampMySQLPreDispatch(context,scopedFailure(context,reason,cause,trigger));}
/** Local proof decoding only. This returns error data, not resource authority
 * or execution evidence, and must not retag business/value-codec failures. */
export function mySQLEffectsMetadataError(context:Pick<SqlExecutionContext,'operationId'|'transactionId'>,error:unknown):Error|undefined {
    if(!(error instanceof Error)||Object.getOwnPropertyDescriptor(error,'code')?.value!=='VALUE_DECODE_FAILED')return undefined;
    return scopedFailure(context,'MYSQL_EFFECTS_METADATA_MALFORMED',error);
}
function rows(value:any):Record<string,unknown>[] {if(!Array.isArray(value)||!Array.isArray(value[0])||value[0].some((row:unknown)=>!row||typeof row!=='object'||Array.isArray(row)))throw createError('VALUE_DECODE_FAILED','MySQL component metadata response is malformed');return value[0];}

/** A private fixed-table guard, never a general SQL effects certificate.
 * Native installation is explicit; neither connection nor this call installs.
 * The UDF/cache source must be observable. No weaker fallback is permitted. */
export async function assertMySQLCurrentMetadataEffects(owner:MySQLResourceOwner,source:SqlSourcePort,context:SqlExecutionContext,unit:SqlUnitOfWork,
    database:string,table:'__msq_scope_catalog'|'__msq_row_counters',budget:MySQLMetadataBudget):Promise<void>{
    return assertCurrentEffects(owner,source,context,unit,database,table,budget,false);
}
/** Used only after authentic registration and current exact BASE shape proof.
 * Incoming-FK guards for future update/delete are separate obligations. */
export async function assertMySQLCurrentDocumentEffects(owner:MySQLResourceOwner,source:SqlSourcePort,context:SqlExecutionContext,unit:SqlUnitOfWork,
    database:string,table:string,budget:MySQLMetadataBudget):Promise<void>{
    return assertCurrentEffects(owner,source,context,unit,database,table,budget,'row_key');
}
/** The mapped-table caller must already hold the native BASE witness and
 * supply one proven projection column on the same active unit. */
export async function assertMySQLCurrentMappedEffects(owner:MySQLResourceOwner,source:SqlSourcePort,context:SqlExecutionContext,unit:SqlUnitOfWork,
    database:string,table:string,physicalColumn:string,budget:MySQLMetadataBudget,established:boolean):Promise<void>{
    return assertCurrentEffects(owner,source,context,unit,database,table,budget,physicalColumn,established);
}
async function assertCurrentEffects(owner:MySQLResourceOwner,source:SqlSourcePort,context:SqlExecutionContext,unit:SqlUnitOfWork,
    database:string,table:string,budget:MySQLMetadataBudget,physicalColumn:string|false,established?:boolean):Promise<void>{
    assertMySQLSource(owner,source);
    if(source.source.namespace!==database)throw failure(context,'MYSQL_EFFECTS_SOURCE_MISMATCH');
    const document=physicalColumn!==false;
    if(document?/^__msq_/i.test(table):table!=='__msq_scope_catalog'&&table!=='__msq_row_counters')throw failure(context,'MYSQL_EFFECTS_TARGET_UNSUPPORTED');
    budget.bytes(4096);budget.rows(3);
    await executeSqlUnit(source,unit,context,metadataExecution(owner,context,async lease=>{
        try{
            // Lock before parsing ANY observer call. CREATE/DROP UDF uses an
            // incompatible mysql.func MDL, retained here until this unit ends.
            // A combined SELECT would parse a stored-function fallback first.
            // P_S reads actual udf_hash, rather than trusting persistent rows.
            // Its native all-UDF materialization is a separate budget axis;
            // LIMIT bounds this response, not that internal server work.
            await lockMySQLNativeObserver(lease,context,document?'document':'effects');
            const column=physicalColumn||(table==='__msq_scope_catalog'?'format':'object_generation');
            const query='SELECT '+(document?'__msq_mysql_document_v1':functionName)+'(CONVERT(? USING utf8mb4),CONVERT(? USING utf8mb4)) AS proof,actual.'+quoteIdentifier(column)+' AS unused FROM (SELECT 1) AS seed LEFT JOIN '+quoteIdentifier(database)+'.'+quoteIdentifier(table)+' AS actual ON FALSE';
            // Always a fresh COM_QUERY after the registration fence. Do not
            // replace with a prepared/execute cache or a schema-qualified call.
            const result = await lease.query(query, [database,table], binding(2)).catch(error => {
                const nativeCode = (error as { errno?: number })?.errno;
                if (established === undefined || (nativeCode !== 1142 && nativeCode !== 1143)) throw error;
                const denied = createError(established ? 'MAPPING_STALE' : 'MAPPING_INVALID', 'MySQL mapped table permission changed before effects observation',
                    { reason: 'MYSQL_MAPPED_PERMISSION_CHANGED' }, error instanceof Error ? error : undefined);
                throw stampMySQLPreDispatch(context, attachFailureContext(denied, { backend: 'mysql', phase: 'validate', outcome: 'not-started',
                    operationId: context.operationId, transactionId: context.transactionId, nativeCode }));
            });
            const observed=rows(result);
            if(observed.length!==1)throw failure(context,'MYSQL_EFFECTS_OBSERVATION_MISSING');
            if(String(observed[0]!.proof)==='0')throw failure(context,'MYSQL_METADATA_TRIGGER_PRESENT',undefined,true);
            if(String(observed[0]!.proof)!=='1')throw failure(context,'MYSQL_EFFECTS_OBSERVATION_UNKNOWN');
        }catch(error){
            const malformed=mySQLEffectsMetadataError(context,error);if(malformed)throw stampMySQLPreDispatch(context,malformed);
            if(error instanceof Error&&Object.getOwnPropertyDescriptor(error,'context')?.value?.operationId===context.operationId)throw error;
            if([1044,1123,1126,1127,1142,1143,1146,1305].includes((error as {errno?:number})?.errno??-1))throw failure(context,'MYSQL_EFFECTS_COMPONENT_UNAVAILABLE',error instanceof Error?error:undefined);
            throw error;
        }
    }));
}
