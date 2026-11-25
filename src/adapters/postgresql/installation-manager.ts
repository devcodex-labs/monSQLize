import {createHash,randomUUID} from 'node:crypto';
import {basename,resolve} from 'node:path';
import {createError,ErrorCodes} from '../../core/errors';
import {attachFailureContext,combineCleanupFailure} from '../../core/errors/cleanup';
import {AdministrativeControl,administrativeFailure,administrativeRecord,administrativeSignal,administrativeString,administrativeTimeout} from '../../core/runtime/administration-input';
import {AdministrativeJournal,administrativeFileTarget,publishAdministrativeJson,readOptionalAdministrativeJson} from '../../core/platform/administrative-files';
import {observeWindowsProcess,type WindowsProcessIdentity} from '../../core/platform/windows-process';
import {normalizeServerEndpoint} from '../../core/runtime/config-server';
import {postgreSQLEndpointProfile} from './config';
import {PostgreSQLResourceOwner,type Endpoint} from './resources';
import {PostgreSQLMetadataBudget} from './metadata-budget';
import {compilePgTemplate,quoteIdentifier} from './compiler';
import {createLocalCatalogInSession,inspectLocalCatalogInSession,localInstallationBusinessRole,localInstallationSessionFacts,prepareLocalInstallationSession,reopenLocalInstallationRecordAsync} from './catalog';
import {postgreSQLGuardIdentity} from './metadata-guard';
import type {DatabaseErrorContext} from '../../../types/base';
import type {InstallLocalPostgreSQLOptions,ResumeLocalPostgreSQLOptions} from '../../types/internal/administration';
import type {PostgreSQLInstallationManifest} from '../../types/internal/postgresql-installation';
import settlement from '../../core/runtime/administrative-settlement.cjs';
import type {AdministrativeSettlementLease} from '../../types/internal/administrative-settlement';

interface Input{readonly endpoint:Endpoint;readonly schema:string;readonly role:string;readonly directory:string;readonly executable:string;readonly manifestPath:string;readonly grant:boolean;readonly timeout:number;readonly signal?:AbortSignal;readonly installationId?:string}
interface Intent{readonly format:'postgresql-local-installation/1';readonly installationId:string;readonly attemptId:string;readonly generation:string;readonly plan:string;readonly owner:WindowsProcessIdentity;readonly stage:'reserved'|'db-ready'|'committed'|'complete';readonly manifest?:PostgreSQLInstallationManifest}
interface CleanupState{state:'pending'|'settled'|'failed';ownerClosed:boolean;readonly failures:unknown[];readonly seen:Set<unknown>}
interface Active{readonly owner:PostgreSQLResourceOwner;readonly control:AdministrativeControl;process?:WindowsProcessIdentity;lease?:AdministrativeSettlementLease;readonly target:string;readonly cleanup:CleanupState;readonly cleanupView:object;active:boolean;bodyEnded:boolean;settlement?:Promise<void>}
const knownCodes:ReadonlySet<string>=new Set(Object.values(ErrorCodes));
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
function canonical(value:unknown):string{const normalize=(item:unknown):unknown=>Array.isArray(item)?item.map(normalize):item&&typeof item==='object'?Object.fromEntries(Object.keys(item).sort().map(key=>[key,normalize((item as Record<string,unknown>)[key])])):item;return JSON.stringify(normalize(value));}
const hash=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
function busy():Error{return createError('INVALID_OPERATION','The previous installation owner has not fully settled',{reason:'INSTALLATION_BUSY'});}
function snapshot(value:unknown,resume:boolean):Input{
    const input=administrativeRecord(value,['endpoint','schema','businessRole','approvedDataDirectory','approvedExecutable','manifestPath','grantInstalledAuthorization','signal','connectTimeoutMS',...(resume?['installationId']:[])],'PostgreSQL installation options');
    let endpoint:Endpoint;
    try{const normalized=normalizeServerEndpoint(input.endpoint,'endpoint',postgreSQLEndpointProfile);endpoint=Object.freeze({...normalized,host:normalized.host??normalized.socketPath!});}
    catch(cause){throw createError('INVALID_ARGUMENT','Invalid PostgreSQL administrative endpoint',undefined,cause instanceof Error?cause:undefined);}
    const schema=administrativeString(input.schema,'Physical schema',true),role=administrativeString(input.businessRole,'Business role',true);
    try{postgreSQLEndpointProfile.physicalName(schema,'schema','schema');quoteIdentifier(schema);quoteIdentifier(role);}catch(cause){throw createError('INVALID_ARGUMENT','Administrative schema or role is not an exact PostgreSQL identifier',undefined,cause instanceof Error?cause:undefined);}
    if(input.grantInstalledAuthorization!==undefined&&typeof input.grantInstalledAuthorization!=='boolean')throw createError('INVALID_ARGUMENT','grantInstalledAuthorization must be a boolean');
    if(resume&&!uuid(input.installationId))throw createError('INVALID_ARGUMENT','A recovery installationId is required');
    return Object.freeze({endpoint,schema,role,directory:resolve(administrativeString(input.approvedDataDirectory,'Approved data directory')),executable:resolve(administrativeString(input.approvedExecutable,'Approved executable')),manifestPath:resolve(administrativeString(input.manifestPath,'Manifest path')),grant:input.grantInstalledAuthorization===true,timeout:administrativeTimeout(input.connectTimeoutMS),signal:administrativeSignal(input.signal),installationId:input.installationId as string|undefined});
}
function intent(value:unknown,id:string,plan:string):Intent{
    const row=administrativeRecord(value,['format','installationId','attemptId','generation','plan','owner','stage','manifest'],'Installation intent');
    const owner=administrativeRecord(row.owner,['pid','created'],'Installation owner');
    if(row.format!=='postgresql-local-installation/1'||row.installationId!==id||!uuid(row.attemptId)||!uuid(row.generation)||row.plan!==plan||!['reserved','db-ready','committed','complete'].includes(String(row.stage))
        ||!Number.isInteger(owner.pid)||Number(owner.pid)<1||Number(owner.pid)>0xffffffff||typeof owner.created!=='string')throw createError('MAPPING_INVALID','Installation recovery intent does not match the actual target and approved plan');
    if(row.stage!=='reserved'&&(!row.manifest||typeof row.manifest!=='object'))throw createError('MAPPING_INVALID','Installation recovery has no complete database facts');
    return row as unknown as Intent;
}
function cleanupReceipt():{state:CleanupState;view:object}{
    const state:CleanupState={state:'pending',ownerClosed:false,failures:[],seen:new Set()};
    const view=Object.freeze({id:randomUUID(),get state(){return state.state;},get ownerClosed(){return state.ownerClosed;},get failures(){return Object.freeze([...state.failures]);}});return{state,view};
}
async function settle(previous:Active):Promise<void>{
    previous.cleanup.state='pending';await previous.control.whenIOSettled();let failure:unknown;
    const record=(error:unknown)=>{if(!previous.cleanup.seen.has(error)){previous.cleanup.seen.add(error);previous.cleanup.failures.push(error);failure=failure?combineCleanupFailure(failure,error,'Administrative IO settlement has multiple failures'):error;}};
    for(const error of previous.control.lateFailures)record(error);
    try{await previous.owner.close();previous.active=false;previous.cleanup.ownerClosed=true;if(previous.lease&&!settlement.stopped(previous.lease,previous.target))throw createError('INVALID_OPERATION','Administrative owner has no complete settlement proof');}
    catch(error){record(error);failure??=error;}
    previous.cleanup.state=failure?'failed':'settled';if(failure)throw failure;
}
async function previousOwner(record:Intent,target:string,control:AdministrativeControl):Promise<void>{
    const observed=await observeWindowsProcess(record.owner.pid,control);
    if(!observed||observed.created!==record.owner.created)return;
    if(record.owner.pid!==process.pid||!settlement.attemptStopped(record.installationId,target,record.owner))throw busy();
}
function errorWithRecovery(error:unknown,operationId:string,state:'validate'|'creating'|'committed',id:string|undefined,path:string,cleanupView?:object):Error{
    const original=error instanceof Error?error:undefined;
    const code=original?Object.getOwnPropertyDescriptor(original,'code')?.value:undefined;
    const known=typeof code==='string'&&knownCodes.has(code);
    const details=original?Object.getOwnPropertyDescriptor(original,'details')?.value:undefined;
    const failure=createError(known?code:code==='EEXIST'?'MAPPING_INVALID':'CONNECTION_FAILED','PostgreSQL installation could not be completed',{
        ...(details&&typeof details==='object'&&!Array.isArray(details)?details:{}),
        ...(id?{recovery:{manifestPath:path,installationId:id}}:{}),...(known?{}:{nativeCode:code}),
        ...(cleanupView?{cleanupReceipt:cleanupView}:{}),
    },original);
    if(!original)Object.defineProperty(failure,'cause',{value:error});
    const old=original?Object.getOwnPropertyDescriptor(original,'context')?.value as DatabaseErrorContext|undefined:undefined;
    return attachFailureContext(failure,{...old,backend:'postgresql',operationId,phase:state==='committed'?'post':old?.phase??(state==='creating'?'execute':'validate'),outcome:state==='committed'?'committed':old?.outcome??(state==='creating'?'unknown':'not-started')});
}

async function run(input:Input,startedAt:number,resume:boolean):Promise<void>{
    const control=new AdministrativeControl(startedAt,input.timeout,input.signal),owner=new PostgreSQLResourceOwner({},undefined,new PostgreSQLMetadataBudget());
    let registration:Active|undefined,installationId:string|undefined,startedIntent=false,state:'validate'|'creating'|'committed'='validate',primary:unknown;
    try{
        control.check();const target=await administrativeFileTarget(input.manifestPath,control);
        const targetKey=canonical([target.parent.dev,target.parent.ino,basename(target.path).toLowerCase()]);
        // A same-process recovery may retry failed cleanup of this exact
        // completed attempt, never interrupt an operation still executing.
        const cleanup=cleanupReceipt(),ownerState:Active={owner,control,target:targetKey,cleanup:cleanup.state,cleanupView:cleanup.view,active:true,bodyEnded:false};registration=ownerState;
        const reserving=settlement.reserveTarget(targetKey,{current:()=>control.check(),attached:lease=>{ownerState.lease=lease;},pendingIO:()=>control.pendingIO,cleanupPending:()=>ownerState.cleanup.state==='pending',ownerClosed:()=>ownerState.cleanup.ownerClosed,cleanup:()=>settle(ownerState)}).then(result=>{
            if(result.status==='cleanup-failed'){const error=createError('CONNECTION_FAILED','Previous administrative cleanup failed');Object.defineProperty(error,'cause',{value:result.error});throw error;}return result;
        });
        const reserved=await control.wait(reserving);
        if(reserved.status==='busy')throw busy();
        if(reserved.status!=='reserved')throw createError('INVALID_OPERATION','Administrative settlement reservation changed');
        const resource=await owner.connectEndpoint(input.endpoint,{schema:input.schema,connectTimeoutMS:Math.max(1,control.deadlineMs-Date.now()),deadlineMs:control.deadlineMs,signal:control.signal});
        const lock=createHash('sha256').update(canonical(['monsqlize-local-installation',target.parent.dev,target.parent.ino])).digest();
        const held=(await resource.connectionProbe(compilePgTemplate('management-lock',{schema:input.schema,values:[lock.readInt32BE(0),lock.readInt32BE(4)]}))).rows;
        if(held.length!==1||held[0]?.[0]!=='true')throw busy();
        const journal=new AdministrativeJournal(target,control),stored=await journal.read();
        const final=await readOptionalAdministrativeJson(target.path,control,{bytes:0,maximum:1024*1024});
        if(!resume&&(stored!==undefined||final.present))throw createError('MAPPING_INVALID','An installation intent or manifest already exists; use its explicit recovery path');
        const session=await prepareLocalInstallationSession(resource,input.directory,input.executable,control);
        const roleOid=await localInstallationBusinessRole(session,input.role);
        const{password:_,...endpointFacts}=input.endpoint;
        const plan=hash({endpoint:endpointFacts,schema:input.schema,role:input.role,roleOid,grant:input.grant,target:targetKey,facts:localInstallationSessionFacts(session),module:postgreSQLGuardIdentity});
        let record:Intent;
        if(resume){if(stored===undefined)throw createError('MAPPING_INVALID','Explicit recovery has no pending installation intent');record=intent(stored,input.installationId!,plan);await previousOwner(record,targetKey,control);installationId=record.installationId;startedIntent=true;if(record.manifest)await reopenLocalInstallationRecordAsync(record.manifest,control);}
        else{installationId=randomUUID();record={format:'postgresql-local-installation/1',installationId,attemptId:randomUUID(),generation:randomUUID(),plan,owner:{pid:0,created:''},stage:'reserved'};}
        const processIdentity=await observeWindowsProcess(process.pid,control);if(!processIdentity)throw createError('CONNECTION_FAILED','Actual installation owner process is unavailable');
        registration.process=processIdentity;if(!registration.lease||!settlement.bindAttempt(registration.lease,targetKey,installationId,processIdentity))throw createError('INVALID_OPERATION','Installation attempt has no genuine settlement lease');
        let matching=resume?await inspectLocalCatalogInSession(session,record.manifest):'absent';
        if(final.present&&(!record.manifest||matching!=='matching'||canonical(final.value)!==canonical(record.manifest)))throw createError('MAPPING_INVALID','Existing approval manifest conflicts with the actual installation recovery');
        if(matching==='absent'){
            if(final.present)throw createError('MAPPING_STALE','Published installation no longer has its original database objects');
            journal.reserveVersions(4,1024*1024);
            await journal.reservePublicationCapacity(4);
            record={...record,attemptId:resume?randomUUID():record.attemptId,generation:resume?randomUUID():record.generation,owner:processIdentity,stage:'reserved',manifest:undefined};
            startedIntent=true;await journal.append(record);state='creating';
            const created=await createLocalCatalogInSession(session,input.role,record.generation,input.grant,async manifest=>{record={...record,stage:'db-ready',manifest};await journal.append(record);},roleOid);
            state='committed';record={...record,stage:'committed',manifest:created};await journal.append(record);matching='matching';
        }else{state='committed';if(record.stage!=='complete')journal.reserveVersions(1,1024*1024);record={...record,owner:processIdentity};}
        if(matching!=='matching'||!record.manifest)throw createError('MAPPING_INVALID','Installation recovery has no complete publishable source facts');
        if(!final.present)await publishAdministrativeJson(target,record.manifest,control);
        if(record.stage!=='complete')await journal.append({...record,stage:'complete'});control.check();
    }catch(error){primary=error;}
    if(registration){registration.bodyEnded=true;if(registration.lease)settlement.endBody(registration.lease,registration.target);}
    const cleanupDone=registration?settle(registration):(async()=>{await control.whenIOSettled();await owner.close();})();
    if(registration)registration.settlement=cleanupDone;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{await Promise.race([cleanupDone,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(createError('CONNECTION_FAILED','Administrative cleanup is still pending',{reason:'INSTALLATION_CLEANUP_PENDING'})),1500);})]);}
    catch(cleanup){primary=primary?combineCleanupFailure(primary,cleanup,'Installation and administrative cleanup failed'):cleanup;}
    finally{if(timer)clearTimeout(timer);control.finish();void cleanupDone.catch(()=>{});}
    if(primary)throw errorWithRecovery(primary,control.operationId,state,startedIntent?installationId:undefined,input.manifestPath,registration?.cleanupView);
}

/** Install only the explicitly approved local PostgreSQL catalog. Server
 * module deployment and ordinary business admission remain separate actions.
 * @since v3.6.0
 */
export function installLocalPostgreSQL(options:InstallLocalPostgreSQLOptions):Promise<void>{
    const started=Date.now();try{return run(snapshot(options,false),started,false);}catch(error){return Promise.reject(administrativeFailure(error));}
}
/** Recover one original pending intent using fresh native and OS proof.
 * Recovery never adopts partial or conflicting reserved database objects.
 * @since v3.6.0
 */
export function resumeLocalPostgreSQL(options:ResumeLocalPostgreSQLOptions):Promise<void>{
    const started=Date.now();try{return run(snapshot(options,true),started,true);}catch(error){return Promise.reject(administrativeFailure(error));}
}
