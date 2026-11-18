import type {Connection,ConnectionOptions} from 'mysql2';
import {createError} from '../../core/errors';
import {combineCleanupFailure} from '../../core/errors/cleanup';
import {claim,diagnostics,startOwned,type MySQLLease,type Ownership} from './gate-lazy';

type State='Opening'|'Ready'|'Returned'|'Closed'|'Quarantined'|'Failed';

function actualNative(value:unknown):Connection {
 const descriptor=Object.getOwnPropertyDescriptor(value as object,'connection');
 return (descriptor&&'value'in descriptor?descriptor.value:value) as Connection;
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
 #primary:unknown;#ready:Promise<void>=Promise.resolve();
 #settled:Promise<void>;#settle!:()=>void;
 #nativeError=(error:unknown)=>{this.#primary??=error;};
 #nativeClosed=()=>{this.#closeSeen=true;};
 readonly requestedOwnership:Ownership;
 private constructor(ownership:Ownership){this.requestedOwnership=ownership;this.#settled=new Promise(resolve=>{this.#settle=resolve;});}
 private captureNative(native:Connection):void {
  this.#native=native;
  (native as unknown as {stream:NodeJS.ReadWriteStream}).stream.once('close',this.#nativeClosed);
  native.on('error',this.#nativeError);
 }
 private actualClosed=()=>this.#closeSeen||this.#lease?.closed===true;

 static owned(config:ConnectionOptions):MySQLResourceOwner {
  const owner=new MySQLResourceOwner('owned');
  try{
   const opening=startOwned(config);
   owner.captureNative(opening.native);owner.#owns=true;
   owner.#ready=owner.initialize(async()=>{const result=await opening.settled;return result.lease;});
  }catch(error){owner.#primary=error;owner.#state='Failed';owner.#settle();owner.#ready=Promise.reject(error);}
  void owner.#ready.catch(()=>{});return owner;
 }
 static native(value:unknown,ownership:Ownership='borrowed'):MySQLResourceOwner {
  const owner=new MySQLResourceOwner(ownership);
  owner.#ready=owner.initialize(async()=>{
   // Requested owned is still caller-owned until actual admission succeeds.
   const lease=await claim(value,ownership);
   owner.captureNative(actualNative(value));owner.#owns=ownership==='owned';
   return lease;
  });
  void owner.#ready.catch(()=>{});return owner;
 }
 private async initialize(open:()=>Promise<MySQLLease>):Promise<void> {
  try{this.#lease=await open();this.#accepted=true;this.#state='Ready';
   if(this.#stop)throw createError('CONNECTION_CLOSED','MySQL owner stopped before publication');
  }catch(error){this.#primary=error;this.#state='Failed';throw error;}
  finally{this.#settle();}
 }
 get state():State{return this.#state;}
 get error():unknown{return this.#primary;}
 get stopped():boolean{return this.#stop;}
 async ready():Promise<void>{await this.#ready;}
 async resource(cleanup=false):Promise<MySQLLease>{
  if(this.#stop&&!cleanup)throw createError('CONNECTION_CLOSED','MySQL owner is stopped');
  await this.#ready;
  if(!this.#lease||!this.#accepted)throw createError('CONNECTION_CLOSED','MySQL lease was not accepted');
  return this.#lease;
 }
 close(disposition:'clean'|'quarantine'='clean'):Promise<void> {
  if(this.#closing)return this.#closing;
  if(this.#state==='Closed'||this.#state==='Returned')return Promise.resolve();
  this.#stop=true;
  const closing=(async()=>{
   await this.#settled;
   try{
    if(this.#lease){
     await this.#lease.release(disposition);
     if(this.#owns){await waitClosed(this.#native!,this.actualClosed);this.#state='Closed';}
     else if(this.actualClosed())this.#state='Closed';
     else{
      const actual=diagnostics(this.#native);
      if(disposition==='quarantine'){if(actual?.phase!=='Quarantined'&&!this.actualClosed())throw createError('DATABASE_ERROR','Borrowed MySQL isolation is not observable');this.#state='Quarantined';}
      else {if(actual?.phase!=='Host')throw createError('DATABASE_ERROR','Borrowed MySQL return is not observable');this.#state='Returned';}
     }
    }else if(this.#owns&&this.#native){
     if(!this.actualClosed()){await this.#native.promise().end();await waitClosed(this.#native,this.actualClosed);}
     this.#state='Closed';
    }else this.#state='Closed'; // No accepted ownership was ever acquired.
    if(this.#state==='Closed'||this.#state==='Returned'){
     this.#native?.removeListener('error',this.#nativeError);
     (this.#native as unknown as {stream:NodeJS.ReadWriteStream}|undefined)?.stream.removeListener('close',this.#nativeClosed);
    }
   }catch(cleanup){
    this.#state='Quarantined';
    if(this.#primary!==undefined)throw combineCleanupFailure(this.#primary,cleanup,'MySQL owner opening and cleanup failed');
    throw cleanup;
   }
  })();
  this.#closing=closing;
  void closing.then(()=>{if(this.#state==='Quarantined'&&this.#closing===closing)this.#closing=undefined;},()=>{if(this.#closing===closing)this.#closing=undefined;});
  return closing;
 }
}
