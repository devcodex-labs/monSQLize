import {createError} from '../../core/errors';
import {attachFailureContext} from '../../core/errors/cleanup';
import type {SqlExecutionContext,SqlSourcePort,SqlUnitOfWork} from '../../core/runtime/sql-port';
import type {MySQLCatalogPreparation} from './source-registry';
import type {MySQLResourceOwner} from './owner';
import {attachMySQLSource} from './physical';
import {MySQLObjectWitnesses} from './object-witness';
import {MySQLManifestCatalog} from './manifest-catalog';
import {withMySQLUnit} from './operation';
import {stampMySQLPreDispatch} from './operation-evidence';

/** Internal catalog capability, never a public configuration value. A stored
 * server UUID or registration generation does not upgrade its source proof. */
export interface MySQLCatalogAuthority {readonly profile:'connection-local-observation'}
export interface MySQLCatalogAbsenceObservation {readonly kind:'unresolved-absence'}
interface State {readonly owner:MySQLResourceOwner;readonly source:SqlSourcePort;readonly catalog:MySQLManifestCatalog}
const authorities=new WeakMap<MySQLCatalogAuthority,State>();

function current(authority:MySQLCatalogAuthority,source:SqlSourcePort,context:SqlExecutionContext):State {
    const value=authorities.get(authority);
    if(!value||value.source!==source||context.source!==source.source||context.leaseId!==source.leaseId)throw createError('TRANSACTION_SCOPE_MISMATCH','MySQL catalog authority belongs to another actual source');
    return value;
}

function visibilityUnresolved(context:SqlExecutionContext):Error{return attachFailureContext(createError('SQL_POLICY_UNRESOLVED','MySQL complete reserved-name visibility proof is not yet available',{reason:'MYSQL_DIRECTORY_VISIBILITY_UNPROVEN'}),{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})});}
/** An I_S empty result can mean ACL-hidden metadata. It never authorizes
 * initialization. Positive fixed rows also cannot exclude a hidden legacy
 * object. Until that separate proof exists, refuse operational admission. */
export async function readMySQLCatalogAuthority(authority:MySQLCatalogAuthority,source:SqlSourcePort,context:SqlExecutionContext,unit:SqlUnitOfWork):Promise<MySQLCatalogAbsenceObservation>{
    const manifest=await current(authority,source,context).catalog.read(context,unit);
    if(manifest)throw stampMySQLPreDispatch(context,visibilityUnresolved(context));
    return Object.freeze({kind:'unresolved-absence'});
}

/** Candidate ordinary-source observer, not the default public host. Complete
 * reserved-name visibility remains pending; existing catalogs fail closed.
 * The registry retains responsibility for
 * all-or-none admission and every early/late failure. No endpoint equivalence,
 * installation receipt or persistent database identity is inferred here. */
export async function prepareMySQLCatalog(input:MySQLCatalogPreparation):Promise<{readonly source:SqlSourcePort;readonly authority:MySQLCatalogAuthority}>{
    const lease=await input.owner.resource();
    if(lease.identity.database!==input.physicalDatabase)throw createError('TRANSACTION_SCOPE_MISMATCH','MySQL catalog database differs from its actual lease');
    const source=attachMySQLSource(input.owner,{physicalSourceId:JSON.stringify(['mysql-connection-local-v1',lease.identity.authority,lease.identity.generation]),
        namespace:lease.identity.database,generation:lease.identity.generation,proof:'connection-local',codecVersion:'1'},input.runtimeId);
    input.retainSource(source);
    const witnesses=new MySQLObjectWitnesses(input.owner,source,{maxObjects:input.limits.maxRows,maxDDLBytes:input.limits.maxBytes});
    const catalog=new MySQLManifestCatalog(input.owner,source,witnesses,{database:lease.identity.database,serverUUID:lease.identity.serverUUID},input.limits);
    const authority:MySQLCatalogAuthority=Object.freeze({profile:'connection-local-observation'});
    const context:SqlExecutionContext=Object.freeze({...input.control,source:source.source,leaseId:source.leaseId,runtimeId:input.runtimeId,scopeGeneration:input.generation,
        policyFingerprint:'mysql-catalog-admission-v1',projectionFingerprint:'metadata',readOnly:true});
    // Retention above precedes this first catalog await, including failure.
    const manifest=await withMySQLUnit(input.owner,source,context,unit=>catalog.read(context,unit));
    if(manifest)throw visibilityUnresolved(context);
    authorities.set(authority,{owner:input.owner,source,catalog});
    return Object.freeze({source,authority});
}
