import {createError} from '../../core/errors';
import {logicalAliasKey,validateLogicalAlias,type LogicalAlias} from '../../core/runtime/logical-alias';
import type {SqlSourcePort} from '../../core/runtime/sql-port';
import {quoteIdentifier} from './compiler';
export interface MySQLDocumentMapping {readonly kind:'mysql-document-mapping'}
const mappings=new WeakMap<MySQLDocumentMapping,{source:SqlSourcePort;alias:string;table:string}>();
/** Internal normalized configuration producer; this grants no physical object
 * identity or write permission and is never a public trusted flag. */
export function grantMySQLDocumentMapping(source:SqlSourcePort,alias:LogicalAlias,table:string):MySQLDocumentMapping{
    validateLogicalAlias(alias);quoteIdentifier(table);const receipt=Object.freeze({kind:'mysql-document-mapping' as const});mappings.set(receipt,{source,alias:logicalAliasKey(alias),table});return receipt;
}
export function consumeMySQLDocumentMapping(receipt:MySQLDocumentMapping,source:SqlSourcePort,alias:LogicalAlias,table:string):void{
    const value=mappings.get(receipt);if(!value||value.source!==source||value.alias!==logicalAliasKey(alias)||value.table!==table)throw createError('MAPPING_INVALID','MySQL document mapping has no actual scope receipt');mappings.delete(receipt);
}
