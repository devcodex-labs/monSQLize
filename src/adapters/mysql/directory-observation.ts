import {createError} from '../../core/errors';
import {attachFailureContext} from '../../core/errors/cleanup';
import type {SqlExecutionContext,SqlSourcePort,SqlUnitOfWork} from '../../core/runtime/sql-port';
import {executeSqlUnit} from '../../core/runtime/sql-source';
import {assertMySQLSource,metadataExecution} from './physical';
import type {MySQLResourceOwner} from './owner';
import type {MySQLMetadataBudget} from './metadata-budget';
import {stampMySQLPreDispatch} from './operation-evidence';
import {lockMySQLNativeObserver} from './native-observer-registration';

export const mysqlDirectoryObservationCost=Object.freeze({bytes:4096,rows:3});

/** Four fixed TABLE/VIEW names only, not a certificate for all __msq_ objects,
 * DDL authorization, source sharing or business data access. */
export async function observeMySQLReservedNames(owner:MySQLResourceOwner,source:SqlSourcePort,context:SqlExecutionContext,unit:SqlUnitOfWork,database:string,budget:MySQLMetadataBudget):Promise<number>{
    assertMySQLSource(owner,source);
    const fail=(reason:string,cause?:Error,code='SQL_POLICY_UNRESOLVED')=>stampMySQLPreDispatch(context,attachFailureContext(createError(code,'MySQL fixed directory proof is unavailable',{reason},cause),{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})}));
    if(source.source.namespace!==database)throw fail('MYSQL_DIRECTORY_SOURCE_MISMATCH');
    budget.bytes(mysqlDirectoryObservationCost.bytes);budget.rows(mysqlDirectoryObservationCost.rows);let mask:number|undefined;
    await executeSqlUnit(source,unit,context,metadataExecution(owner,context,async lease=>{
        try{
            await lockMySQLNativeObserver(lease,context,'directory');
            // A fresh COM_QUERY is required after the registration/cache fence.
            const result=await lease.query('SELECT __msq_mysql_catalog_v1(CONVERT(? USING utf8mb4)) AS proof',[database],{backend:'mysql',style:'positional',slots:[{name:null,used:true}]});
            if(!Array.isArray(result)||!Array.isArray(result[0])||result[0].length!==1)throw fail('MYSQL_DIRECTORY_METADATA_MALFORMED');
            const value=result[0][0]?.proof;
            if(typeof value!=='number'&&typeof value!=='string'||typeof value==='string'&&!/^(?:[0-9]|1[0-5]|-1|-2|-3)$/.test(value))throw fail('MYSQL_DIRECTORY_METADATA_MALFORMED');
            const exact=Number(value);
            if(!Number.isInteger(exact)||exact< -3||exact>15)throw fail('MYSQL_DIRECTORY_METADATA_MALFORMED');
            if(exact===-2)throw fail('MYSQL_DIRECTORY_MDL_BUSY',undefined,'WRITE_CONFLICT');
            if(exact===-3)throw fail('MYSQL_DIRECTORY_SCHEMA_MISSING',undefined,'MAPPING_STALE');
            if(exact===-1)throw fail('MYSQL_DIRECTORY_OBSERVATION_UNKNOWN');mask=exact;
        }catch(error){
            if(error instanceof Error&&Object.getOwnPropertyDescriptor(error,'code')?.value==='VALUE_DECODE_FAILED')throw fail('MYSQL_DIRECTORY_METADATA_MALFORMED',error);
            if(error instanceof Error&&Object.getOwnPropertyDescriptor(error,'context')?.value?.operationId===context.operationId)throw error;
            if([1044,1123,1126,1127,1142,1143,1146,1305].includes((error as {errno?:number})?.errno??-1))throw fail('MYSQL_DIRECTORY_COMPONENT_UNAVAILABLE',error instanceof Error?error:undefined);throw error;
        }
    }));
    if(mask===undefined)throw fail('MYSQL_DIRECTORY_OBSERVATION_MISSING');return mask;
}
