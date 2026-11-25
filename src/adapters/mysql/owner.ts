import type {Connection,ConnectionOptions} from 'mysql2';
import {createError} from '../../core/errors';
import {combineCleanupFailure} from '../../core/errors/cleanup';
import {claim,commitSourceOwnership,prepareSourceOwnershipTransfer,diagnostics,startOwned,type MySQLHandoffRecovery,type MySQLLease,type Ownership} from './gate-lazy';
import type {MySQLControlContext} from './execution-control';

type State='Opening'|'Ready'|'Returned'|'Closed'|'Quarantined'|'Failed';

export interface MySQLSourceAdmission {
 readonly owner: MySQLResourceOwner;
 /** Registry-only capability; never returned by a public host accessor. */
 assertCommit(): void;
 commit(): void;
 reference(): object;
}
const sourceAdmissions=new WeakMap<MySQLSourceAdmission,{assertCommit():void;commit():void}>();
function publicationContext(context:MySQLControlContext|undefined):void {
 const failure=context?.signal?.aborted?createError('OPERATION_CANCELLED','MySQL source publication was cancelled'):
  context?.deadlineMs!==undefined&&context.deadlineMs<=Date.now()?createError('QUERY_TIMEOUT','MySQL source publication deadline expired'):undefined;
 if(failure){failure.context={backend:'mysql',phase:'validate',outcome:'not-started',operationId:context!.operationId,...(context?.transactionId===undefined?{}:{transactionId:context.transactionId})};throw failure;}
}
/** Registry-only, synchronous all-or-none responsibility handoff. */
export function commitMySQLSourceAdmissions(admissions:readonly MySQLSourceAdmission[]):void {
 const permits=[...new Set(admissions)].map(admission=>{
  const permit=sourceAdmissions.get(admission);
  if(!permit)throw createError('INVALID_ARGUMENT','MySQL source admission has no private receipt');
  return permit;
 });
 for(const permit of permits)permit.assertCommit();
 for(const permit of permits)permit.commit();
}

function waitClosed(native:Connection,observed:()=>boolean):Promise<void> {
 const stream=(native as unknown as {stream:NodeJS.ReadWriteStream}).stream;
 if(observed())return Promise.resolve();
 return new Promise((resolve,reject)=>{
  const done=()=>{clearTimeout(timer);stream.removeListener('close',done);resolve();};
  const timer=setTimeout(()=>{stream.removeListener('close',done);reject(createError('DATABASE_ERROR','MySQL native close is not yet observable'));},5000);
  stream.once('close',done);
 });
}

/** Internal resource owner. No driver handle is returned by physical operations. */
export class MySQLResourceOwner {
 #state:State='Opening';#native:Connection|undefined;#lease:MySQLLease|undefined;
 #owns=false;#accepted=false;#stop=false;#closing:Promise<void>|undefined;
 #closeSeen=false;
 #closeEpoch=0;#closingDisposition:'clean'|'quarantine'|undefined;
 #nativeStream:(NodeJS.ReadWriteStream&{readonly destroyed?:boolean;readonly closed?:boolean})|undefined;
 #isolatedClosing:Promise<void>|undefined;
 #handoff:MySQLHandoffRecovery|undefined;
 #ownedOpening:{cancel():void;close():Promise<void>}|undefined;
 #primary:unknown;#ready:Promise<void>=Promise.resolve();
 #cleanupFailure:unknown;
 #settled:Promise<void>;#settle!:()=>void;
 #nativeError=(error:unknown)=>{this.#primary??=error;};
 #nativeClosed=()=>{this.#closeSeen=true;};
 readonly requestedOwnership:Ownership;
 private constructor(ownership:Ownership){this.requestedOwnership=ownership;this.#settled=new Promise(resolve=>{this.#settle=resolve;});}
 private captureNative(native:Connection):void {
  this.#native=native;
  this.#nativeStream=(native as unknown as {stream:NodeJS.ReadWriteStream}).stream;
  this.#nativeStream.once('close',this.#nativeClosed);
  native.on('error',this.#nativeError);
 }
 private actualClosed=()=>this.#closeSeen||this.#lease?.closed===true;

 static owned(config:ConnectionOptions,context?:MySQLControlContext):MySQLResourceOwner {
  const owner=new MySQLResourceOwner('owned');
  try{
   const opening=startOwned(config,context);owner.#ownedOpening=opening;
   owner.captureNative(opening.native);owner.#owns=true;
   owner.#ready=owner.initialize(async()=>{const result=await opening.settled;return result.lease;});
  }catch(error){owner.#primary=error;owner.#state='Failed';owner.#settle();owner.#ready=Promise.reject(error);}
  void owner.#ready.catch(()=>{});return owner;
 }
 static native(value:unknown,ownership:Ownership='borrowed',context?:MySQLControlContext):MySQLResourceOwner {
  const owner=new MySQLResourceOwner(ownership);
  owner.#ready=owner.initialize(async()=>{
   // Requested owned is still caller-owned until actual admission succeeds.
   const lease=await claim(value,'borrowed',{context,onHandoff:(native,recovery)=>{owner.#handoff=recovery;owner.captureNative(native);}});
   return lease;
  },lease=>{publicationContext(context);if(ownership==='owned'){commitSourceOwnership(lease);owner.#owns=true;}});
  void owner.#ready.catch(()=>{});return owner;
 }
 /** Public-source startup holds borrowed until all source checks have passed. */
 static nativeForSource(value: unknown, requested: Ownership = 'borrowed',context?:MySQLControlContext): MySQLSourceAdmission {
  const owner = new MySQLResourceOwner(requested);
  owner.#ready = owner.initialize(async () => {
   const lease = await claim(value, 'borrowed',{context,onHandoff:(native,recovery)=>{owner.#handoff=recovery;owner.captureNative(native);}});
   return lease;
  });
  void owner.#ready.catch(() => {});
  let committed = false,transfer:(()=>void)|undefined;
  const assertCommit=():void=>{
   if(owner.#stop||owner.#state!=='Ready'||!owner.#lease||owner.actualClosed())throw createError('CONNECTION_CLOSED','MySQL public source stopped before acceptance');
   publicationContext(context);
   transfer=prepareSourceOwnershipTransfer(owner.#lease);
  };
  // The batch validates every source before this non-renewing transfer pass.
  // Do not recheck wall-clock deadlines after an earlier resource has moved.
  const commit=():void=>{
   if(committed)return;
   if(requested==='owned'){transfer!();owner.#owns=true;}
   committed=true;
  };
  const admission=Object.freeze({
   owner,
   assertCommit,
   commit(): void {
    assertCommit();
    commit();
   },
   reference(): object {
    if (!owner.#native || owner.#state !== 'Ready' || owner.#stop) throw createError('CONNECTION_CLOSED', 'MySQL native source is not held');
    return owner.#native;
   },
  });
  sourceAdmissions.set(admission,{assertCommit,commit});
  return admission;
 }
 /** This exact capability may be exposed to the caller only for an isolated resource. */
 closeIsolatedNative(): Promise<void> {
  if(this.#isolatedClosing)return this.#isolatedClosing;
  const closing=(async()=>{
   await this.close('quarantine');
   if (this.actualClosed()) return;
   const native = this.#native;
   if (!native || this.#state !== 'Quarantined') throw createError('INVALID_OPERATION', 'MySQL resource is not isolated');
   if(!this.#lease&&this.#handoff?.isolated()){await this.#handoff.ownerClose();await this.close('quarantine');return;}
   if(await this.#lease?.closeInterrupted()){await this.close('quarantine');return;}
   await this.#lease!.ownerClose(()=>new Promise<void>((resolve, reject) => native.end(error => error ? reject(error) : resolve())));
   await waitClosed(native, this.actualClosed);
   await this.close('quarantine');
  })();
  this.#isolatedClosing=closing;
  void closing.catch(()=>{if(this.#isolatedClosing===closing)this.#isolatedClosing=undefined;});
  return closing;
 }
 private async initialize(open:()=>Promise<MySQLLease>,accept?:(lease:MySQLLease)=>void):Promise<void> {
  try{
   if(this.requestedOwnership!=='owned'&&this.requestedOwnership!=='borrowed')throw createError('CONNECTION_FAILED','Invalid internal MySQL ownership',{reason:'NATIVE_SESSION_UNCLEAN'});
   this.#lease=await open();this.#accepted=true;this.#state='Ready';
   if(this.#stop)throw createError('CONNECTION_CLOSED','MySQL owner stopped before publication');
   accept?.(this.#lease);this.#handoff=undefined;this.#ownedOpening=undefined;
  }catch(error){this.#primary=error;this.#state='Failed';throw error;}
  finally{this.#settle();}
 }
 get state():State{return this.#state;}
 get error():unknown{return this.#primary;}
 get cleanupFailure():unknown{return this.#cleanupFailure;}
 get stopped():boolean{return this.#stop;}
 async ready():Promise<void>{await this.#ready;}
 async resource(cleanup=false):Promise<MySQLLease>{
  if(this.#stop&&!cleanup)throw createError('CONNECTION_CLOSED','MySQL owner is stopped');
  await this.#ready;
  if(!this.#lease||!this.#accepted)throw createError('CONNECTION_CLOSED','MySQL lease was not accepted');
  return this.#lease;
 }
 close(disposition:'clean'|'quarantine'='clean',cleanupContext?:MySQLControlContext):Promise<void> {
  if(this.#closing&&(disposition!=='quarantine'||this.#closingDisposition==='quarantine'||!this.#lease))return this.#closing;
  if(this.#state==='Closed'||this.#state==='Returned')return Promise.resolve();
  const epoch=++this.#closeEpoch;this.#closingDisposition=disposition;
  this.#stop=true;
  if(this.#state==='Opening'){this.#handoff?.cancel();this.#ownedOpening?.cancel();}
  const closing=(async()=>{
   await this.#settled;
   try{
    if(this.#lease){
     await this.#lease.release(disposition,cleanupContext);
     if(epoch!==this.#closeEpoch)return;
     if(this.#owns){await waitClosed(this.#native!,this.actualClosed);this.#state='Closed';}
     else if(this.actualClosed())this.#state='Closed';
     else{
      const actual=diagnostics(this.#native);
      if(disposition==='quarantine'){if(actual?.phase!=='Quarantined'&&!this.actualClosed())throw createError('DATABASE_ERROR','Borrowed MySQL isolation is not observable');this.#state='Quarantined';}
      else {if(actual?.phase!=='Host')throw createError('DATABASE_ERROR','Borrowed MySQL return is not observable');this.#state='Returned';}
     }
    }else if(this.#handoff?.isolated()&&!this.actualClosed()){
     this.#state='Quarantined';
    }else if(this.#owns&&this.#native){
     if(this.#ownedOpening)await this.#ownedOpening.close();
     else if(!this.actualClosed()){await this.#native.promise().end();await waitClosed(this.#native,this.actualClosed);}
     this.#state='Closed';
    }else this.#state='Closed'; // No accepted ownership was ever acquired.
    if(this.#state==='Closed'||this.#state==='Returned'){
     const failures:unknown[]=[];
     try{this.#native?.removeListener('error',this.#nativeError);}catch(error){failures.push(error);}
     try{this.#nativeStream?.removeListener('close',this.#nativeClosed);}catch(error){failures.push(error);}
     if(failures.length===1)throw failures[0];if(failures.length)throw new AggregateError(failures,'MySQL owner observer cleanup failed after resource return');
    }
   }catch(cleanup){
    if(epoch===this.#closeEpoch){this.#cleanupFailure=cleanup;if(this.#state!=='Closed'&&this.#state!=='Returned')this.#state='Quarantined';}
    if(this.#primary!==undefined)throw combineCleanupFailure(this.#primary,cleanup,'MySQL owner opening and cleanup failed');
    throw cleanup;
   }
  })();
  this.#closing=closing;
  void closing.then(()=>{if(this.#state==='Quarantined'&&this.#closing===closing)this.#closing=undefined;},()=>{if(this.#closing===closing)this.#closing=undefined;});
  return closing;
 }
}
