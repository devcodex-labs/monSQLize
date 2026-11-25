import { createError } from '../../core/errors';
import { logicalAliasKey, validateLogicalAlias, type LogicalAlias } from '../../core/runtime/logical-alias';
import type { SqlSourcePort } from '../../core/runtime/sql-port';
import { quoteIdentifier } from './compiler';
export interface DocumentMappingGrant { readonly kind: 'postgresql-document-mapping' }
const grants = new WeakMap<DocumentMappingGrant,{readonly source:SqlSourcePort;readonly binding:SqlSourcePort['source'];readonly alias:string;readonly table:string}>();
/** Internal normalized-config producer. This is a logical mapping grant only;
 * actual catalog/object generation is still proved in the protected unit. */
export function grantDocumentMapping(source:SqlSourcePort,alias:LogicalAlias,table:string,implicitDatabase?:string):DocumentMappingGrant {
    validateLogicalAlias(alias,implicitDatabase);quoteIdentifier(table);
    const receipt:DocumentMappingGrant=Object.freeze({kind:'postgresql-document-mapping'});
    grants.set(receipt,{source,binding:source.source,alias:logicalAliasKey(alias),table});return receipt;
}
export function consumeDocumentMapping(grant:DocumentMappingGrant,source:SqlSourcePort,alias:LogicalAlias,table:string):void {
    const value=grants.get(grant);
    if(!value||value.source!==source||value.binding!==source.source||value.alias!==logicalAliasKey(alias)||value.table!==table)throw createError('MAPPING_INVALID','PostgreSQL logical mapping has no actual scope receipt');
    grants.delete(grant);
}
