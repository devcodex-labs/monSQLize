import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { createError } from '../core/errors';
import { AdministrativeControl,administrativeArray,administrativeFailure,administrativeRecord,administrativeSignal,administrativeString,administrativeTimeout } from '../core/runtime/administration-input';
import { readPostgreSQLApproval } from '../adapters/postgresql/approval-manifest';
import { installationApprovalFacts,type LocalInstallation } from '../adapters/postgresql/catalog';
import { PostgreSQLInstallationRegistry,type InstallationScope } from '../adapters/postgresql/installation-registry';
import type { SqlRootLifecycle } from '../types/internal/sql-root-lifecycle';
import type { BootstrapLocalInstallationsOptions } from '../types/internal/administration';

interface Request {readonly manifestPath:string;readonly scopes:readonly InstallationScope[]}
interface Reservation {control?:AdministrativeControl;pending?:Promise<void>;cancelled:boolean}
interface Target {
    readonly registry:PostgreSQLInstallationRegistry;
    readonly cleanupFailures:unknown[];
    pending?:Reservation;admitted:boolean;intent:boolean;closedInitialization:boolean;digest?:string;
}
const targets=new WeakMap<object,Target>();
function refusal(reason:string):Error{return createError('INVALID_OPERATION','PostgreSQL installation bootstrap is unavailable in this state',{reason});}
function current(target:Target,reservation:Reservation):void{
    if(target.pending!==reservation||reservation.cancelled)throw createError('CONNECTION_CLOSED','Installation bootstrap was superseded by close');
    reservation.control?.check();
}
function snapshot(input:unknown):{requests:readonly Request[];timeout:number;signal?:AbortSignal}{
    const options=administrativeRecord(input,['installations','signal','timeoutMS'],'Bootstrap options');
    const scopes=new Set<string>();let count=0;
    const requests=administrativeArray(options.installations,64,'Installations').map(value=>{
        const entry=administrativeRecord(value,['type','manifestPath','scopes'],'Installation');
        if(entry.type!=='postgresql')throw createError('INVALID_ARGUMENT','Bootstrap installation type must be postgresql');
        const manifestPath=resolve(administrativeString(entry.manifestPath,'Manifest path'));
        const selected=administrativeArray(entry.scopes,256,'Installation scopes').map(value=>{
            const scope=administrativeRecord(value,['pool','database'],'Installation scope');
            const pool=scope.pool===null?null:administrativeString(scope.pool,'Pool name');
            const database=administrativeString(scope.database,'Database scope selection',true);
            const key=JSON.stringify([pool,database]);
            if(scopes.has(key))throw createError('INVALID_ARGUMENT','An installation scope must be declared only once');
            scopes.add(key);if(++count>256)throw createError('RESOURCE_LIMIT','Installation scope limit exceeded');
            return Object.freeze({pool,database});
        });
        return Object.freeze({manifestPath,scopes:Object.freeze(selected)});
    });
    return{requests:Object.freeze(requests),timeout:administrativeTimeout(options.timeoutMS),signal:administrativeSignal(options.signal)};
}
/** Only the actual per-format Root composition registers a target. The object
 * and the registry never become properties on a public accessor. */
export function registerPostgreSQLAdministrativeTarget(root:object,registry:PostgreSQLInstallationRegistry):SqlRootLifecycle{
    if(targets.has(root))throw createError('INVALID_OPERATION','A PostgreSQL Root already owns an administrative target');
    const target:Target={registry,cleanupFailures:[],admitted:false,intent:false,closedInitialization:false};targets.set(root,target);
    return Object.freeze({beforeAdmission:()=>{
        if(target.pending)throw refusal('BOOTSTRAP_IN_PROGRESS');
        if(target.closedInitialization||target.intent&&!target.digest)throw refusal('BOOTSTRAP_REQUIRED');
        target.admitted=true;
    },closeRequested:()=>{
        const reservation=target.pending;
        if(target.intent&&!target.digest)target.closedInitialization=true;
        if(!reservation)return;
        reservation.cancelled=true;reservation.control?.cancel('CONNECTION_CLOSED');
        return reservation.pending?.catch(()=>{});
    }});
}

/** Bind explicit local approvals to this exact Root before first admission.
 * All files and scopes are validated before publishing any registration.
 * @since v3.6.0
 */
export function bootstrapLocalInstallations(root:object,options:BootstrapLocalInstallationsOptions):Promise<void>{
    const startedAt=Date.now();const target=targets.get(root);
    if(!target)return Promise.reject(administrativeFailure(createError('INVALID_ARGUMENT','Bootstrap requires an actual PostgreSQL Root from this package format')));
    if(target.pending)return Promise.reject(administrativeFailure(refusal('BOOTSTRAP_IN_PROGRESS')));
    if(target.admitted)return Promise.reject(administrativeFailure(refusal('BOOTSTRAP_FROZEN')));
    if(target.closedInitialization)return Promise.reject(administrativeFailure(refusal('BOOTSTRAP_REQUIRED')));
    // Reserve before reading even the first options property. A rejected
    // explicit request cannot silently fall back to ordinary admission.
    const reservation:Reservation={cancelled:false};target.pending=reservation;target.intent=true;
    try{
        const input=snapshot(options);const control=new AdministrativeControl(startedAt,input.timeout,input.signal,error=>{target.cleanupFailures.push(error);});reservation.control=control;
        const pending=(async()=>{
            current(target,reservation);const budget={bytes:0};const entries:Array<{scope:InstallationScope;receipt:LocalInstallation}>=[];
            for(const request of input.requests){
                const receipt=await readPostgreSQLApproval(request.manifestPath,control,budget);current(target,reservation);
                for(const scope of request.scopes)entries.push({scope,receipt});
            }
            const facts=entries.map(({scope,receipt})=>JSON.stringify([scope.pool,scope.database,installationApprovalFacts(receipt)])).sort();
            const digest=createHash('sha256').update(JSON.stringify(facts)).digest('hex');current(target,reservation);
            if(target.digest!==undefined){if(target.digest!==digest)throw createError('MAPPING_INVALID','Installation approval set conflicts with the existing Root bootstrap',{reason:'INSTALLATION_SCOPE_CONFLICT'});return;}
            target.registry.registerAll(entries);target.digest=digest;
        })().catch(error=>{throw administrativeFailure(error,control.operationId);}).finally(()=>{control.finish();if(target.pending===reservation)target.pending=undefined;});
        reservation.pending=pending;return pending;
    }catch(error){if(target.pending===reservation)target.pending=undefined;return Promise.reject(administrativeFailure(error));}
}
