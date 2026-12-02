import {createError} from '../../core/errors';
import {attachFailureContext} from '../../core/errors/cleanup';
import type {SqlExecutionContext,SqlSourcePort,SqlUnitOfWork} from '../../core/runtime/sql-port';
import {settledSqlTransaction,unusableSqlConnection} from '../../core/runtime/sql-port';
import type {MonSQLizeError} from '../../../types/base';
import type {MySQLCatalogPreparation} from './source-registry';
import type {MySQLResourceOwner} from './owner';
import {attachMySQLSource} from './physical';
import {MySQLObjectWitnesses} from './object-witness';
import {MySQLManifestCatalog} from './manifest-catalog';
import {withMySQLUnit} from './operation';
import {stampMySQLPreDispatch} from './operation-evidence';
import type {MySQLCatalogManifest,MySQLManifestLimits} from './catalog-manifest';
import {withMySQLMetadataBudget} from './metadata-budget';
import {mysqlDirectoryObservationCost,observeMySQLReservedNames} from './directory-observation';

/** Internal catalog capability, never a public configuration value. A stored
 * server UUID or registration generation does not upgrade its source proof. */
export interface MySQLCatalogAuthority {readonly profile:'connection-local-observation'}
export interface MySQLCatalogAbsenceObservation {readonly kind:'unresolved-absence'}
export interface MySQLFixedDirectoryEmptyObservation {readonly kind:'empty-fixed-directory'}
export interface MySQLRegisteredCatalogObservation {readonly kind:'registered';readonly manifest:MySQLCatalogManifest}
type Observation=MySQLCatalogAbsenceObservation|MySQLFixedDirectoryEmptyObservation|MySQLRegisteredCatalogObservation;
interface State {readonly owner:MySQLResourceOwner;readonly source:SqlSourcePort;readonly catalog:MySQLManifestCatalog;readonly witnesses:MySQLObjectWitnesses;readonly limits:MySQLManifestLimits}
const authorities=new WeakMap<MySQLCatalogAuthority,State>();

function current(authority:MySQLCatalogAuthority,source:SqlSourcePort,context:SqlExecutionContext):State {
    const value=authorities.get(authority);
    if(!value||value.source!==source||context.source!==source.source||context.leaseId!==source.leaseId)throw createError('TRANSACTION_SCOPE_MISMATCH','MySQL catalog authority belongs to another actual source');
    return value;
}

const unprovenEmptyDirectory=new Set([
    'MYSQL_DIRECTORY_REGISTRATION_UNAVAILABLE', 'MYSQL_DIRECTORY_CACHE_UNAVAILABLE',
    'MYSQL_DIRECTORY_COMPONENT_UNAVAILABLE', 'MYSQL_DIRECTORY_OBSERVATION_UNKNOWN',
]);
function mayReadWithoutDirectoryProof(error:unknown,context:SqlExecutionContext):boolean {
    const failure=error as MonSQLizeError<{reason?:string}>|undefined;
    return error instanceof Error && !(error instanceof AggregateError) && failure?.code==='SQL_POLICY_UNRESOLVED'
        && failure.context?.backend==='mysql' && failure.context.operationId===context.operationId && failure.context.outcome==='not-started'
        && Object.getOwnPropertyDescriptor(error,settledSqlTransaction)?.value==='active'
        && !Object.getOwnPropertyDescriptor(error,unusableSqlConnection)?.value
        && unprovenEmptyDirectory.has(failure.details?.reason??'');
}
function invalidDirectory(context:SqlExecutionContext,mask:number,registered:boolean):Error {
    const code=registered&&(mask&12)===0?'MAPPING_STALE':'MAPPING_INVALID';
    const reason=registered?'MYSQL_DIRECTORY_PROFILE_CHANGED':'MYSQL_DIRECTORY_REGISTRATION_UNVALIDATED';
    const error=createError(code,'MySQL fixed directory does not match its visible registration',{reason,mask});
    return stampMySQLPreDispatch(context,attachFailureContext(error,{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,
        ...(context.transactionId===undefined?{}:{transactionId:context.transactionId})}));
}
async function observe(value:State,context:SqlExecutionContext,unit:SqlUnitOfWork):Promise<Observation>{
    return withMySQLMetadataBudget(value.owner,context,value.limits,async budget=>{
        const manifest=await value.catalog.read(context,unit);
        const {bytes,rows}=mysqlDirectoryObservationCost;
        if(!manifest&&!budget.canAfford(bytes,rows))return Object.freeze({kind:'unresolved-absence'});
        let mask:number;
        try{mask=await observeMySQLReservedNames(value.owner,value.source,context,unit,value.source.source.namespace,budget);}
        catch(error){
            if(!manifest&&mayReadWithoutDirectoryProof(error,context))return Object.freeze({kind:'unresolved-absence'});
            throw error;
        }
        if(!manifest){
            if(mask!==0)throw invalidDirectory(context,mask,false);
            // The absence proof belongs to these four names in this unit.
            return Object.freeze({kind:'empty-fixed-directory'});
        }
        if(mask!==3)throw invalidDirectory(context,mask,true);
        await value.catalog.verifyStorage(context,unit);
        return Object.freeze({kind:'registered',manifest});
    });
}
/** Registered observations require current name protection and storage validation.
 * An empty directory observation grants no initialization or strong identity. */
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

/** Ordinary-source catalog observer. Its current four-name proof is separate
 * from installation, prefix and routine conflict checks.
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
