import {createError} from '../../core/errors';
import type {SqlExecutionContext,SqlSourcePort,SqlUnitOfWork} from '../../core/runtime/sql-port';
import {executeSqlUnit} from '../../core/runtime/sql-source';
import type {MySQLResourceOwner} from './owner';
import type {MySQLMetadataBudget} from './metadata-budget';
import {metadataExecution} from './physical';
import {quoteIdentifier} from './compiler';

/** Mode1's parser uses files_charset_info=utf8mb3_general_ci. Ask that same
 * server charset to fold, preserve the configured spelling, and separately
 * compare the selected object with its protected canonical SHOW name. No
 * INFORMATION_SCHEMA visibility or JS lowercase establishes identity here. */
export async function canonicalMySQLPhysicalName(owner:MySQLResourceOwner,source:SqlSourcePort,context:SqlExecutionContext,unit:SqlUnitOfWork,name:string,budget:MySQLMetadataBudget):Promise<string>{
    quoteIdentifier(name);if(name.length>64||/[\uD800-\uDFFF]/.test(name))throw createError('MAPPING_INVALID','MySQL physical identifiers require at most 64 BMP characters');budget.bytes(Buffer.byteLength(name)*16+1024);budget.rows(1);let canonical:string|undefined;
    await executeSqlUnit(source,unit,context,metadataExecution(owner,context,async lease=>{
        const [rows]=await lease.query('SELECT @@lower_case_table_names AS mode,CONVERT(? USING utf8mb3) AS original,LOWER(CONVERT(? USING utf8mb3) COLLATE utf8mb3_general_ci) AS canonical',[name,name],{backend:'mysql',style:'positional',slots:[{name:null,used:true},{name:null,used:true}]});
        if(!Array.isArray(rows)||rows.length!==1||Number(rows[0].mode)!==1)throw createError('SQL_POLICY_UNRESOLVED','MySQL identifier folding profile is unqualified');
        if(rows[0].original!==name||typeof rows[0].canonical!=='string'||!rows[0].canonical)throw createError('MAPPING_INVALID','MySQL physical name does not round-trip through its actual identifier charset');
        canonical=rows[0].canonical;
    }));
    if(canonical===undefined)throw createError('MAPPING_INVALID','MySQL physical name observation is missing');return canonical;
}
