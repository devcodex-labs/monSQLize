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
import type {MySQLCatalogManifest,MySQLManifestLimits} from './catalog-manifest';
import {withMySQLMetadataBudget} from './metadata-budget';
import {observeMySQLReservedNames} from './directory-observation';

/** Internal catalog capability, never a public configuration value. A stored
 * server UUID or registration generation does not upgrade its source proof. */
export interface MySQLCatalogAuthority {readonly profile:'connection-local-observation'}
export interface MySQLCatalogAbsenceObservation {readonly kind:'unresolved-absence'}
export interface MySQLRegisteredCatalogObservation {readonly kind:'registered';readonly manifest:MySQLCatalogManifest}
type Observation=MySQLCatalogAbsenceObservation|MySQLRegisteredCatalogObservation;
interface State {readonly owner:MySQLResourceOwner;readonly source:SqlSourcePort;readonly catalog:MySQLManifestCatalog;readonly witnesses:MySQLObjectWitnesses;readonly limits:MySQLManifestLimits}
const authorities=new WeakMap<MySQLCatalogAuthority,State>();

function current(authority:MySQLCatalogAuthority,source:SqlSourcePort,context:SqlExecutionContext):State {
    const value=authorities.get(authority);
    if(!value||value.source!==source||context.source!==source.source||context.leaseId!==source.leaseId)throw createError('TRANSACTION_SCOPE_MISMATCH','MySQL catalog authority belongs to another actual source');
    return value;
}

async function observe(value:State,context:SqlExecutionContext,unit:SqlUnitOfWork):Promise<Observation>{
    return withMySQLMetadataBudget(value.owner,context,value.limits,async budget=>{
        const manifest=await value.catalog.read(context,unit);
        // The empty ordinary connection remains usable without a module.
        // Its permission-filtered absence still grants no initialization.
        if(!manifest)return Object.freeze({kind:'unresolved-absence'});
        const mask=await observeMySQLReservedNames(value.owner,value.source,context,unit,value.source.source.namespace,budget);
        if(mask!==3){const error=attachFailureContext(createError(mask&12?'MAPPING_INVALID':'MAPPING_STALE','MySQL fixed directory is mixed or incomplete',{reason:'MYSQL_DIRECTORY_PROFILE_CHANGED',mask}),{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})});throw stampMySQLPreDispatch(context,error);}
        await value.catalog.verifyStorage(context,unit);
        return Object.freeze({kind:'registered',manifest});
    });
}
/** Positive observations have current dictionary name protection and actual
 * storage validation. Neither result grants initialization or strong identity. */
export async function readMySQLCatalogAuthority(authority:MySQLCatalogAuthority,source:SqlSourcePort,context:SqlExecutionContext,unit:SqlUnitOfWork):Promise<Observation>{
    return observe(current(authority,source,context),context,unit);
}

/** Internal consumer of the existing source's one witness manager. No caller
 * flags or second manager may manufacture authority. Unit provenance remains
 * enforced by every real metadata execution below the current observation. */
export async function accessMySQLCatalogAuthority(authority:MySQLCatalogAuthority,source:SqlSourcePort,context:SqlExecutionContext,unit:SqlUnitOfWork){
    const state=current(authority,source,context),observation=await observe(state,context,unit);
    return Object.freeze({observation,catalog:state.catalog,witnesses:state.witnesses});
}

/** Ordinary-source catalog observer, not the default public host. Its current
 * four-name proof is separate from installation/prefix/routine conflict checks.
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
    const state:State={owner:input.owner,source,catalog,witnesses,limits:input.limits};
    await withMySQLUnit(input.owner,source,context,unit=>observe(state,context,unit));
    authorities.set(authority,state);
    return Object.freeze({source,authority});
}
