import {types} from 'node:util';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import type {ConnectionOptions} from 'mysql2';
import {snapshotSqlBindings,type SqlBindingLayout} from '../../core/query/sql-bindings';
import {createError} from '../../core/errors';
import {combineCleanupFailure} from '../../core/errors/cleanup';
import {observeWindowsLocalPeer,consumeWindowsLocalPeer,type WindowsLocalInstallationApproval,type WindowsServerPaths} from '../../core/platform/windows-local-peer';
declare const MONSQLIZE_IMPORT_META_URL:string|undefined;
const requireDriver=createRequire(typeof MONSQLIZE_IMPORT_META_URL==='string'?MONSQLIZE_IMPORT_META_URL:__filename);
let driver:typeof import('mysql2');
let Base:any,PromiseConnection:any,addCommandHook:any,packetHook:any;
let installed=false;
/** Called only by actual MySQL connection admission; importing the asset is inert. */
function loadPinnedDriver():void {
 if(installed)return;
 try{
  const pkg=requireDriver('mysql2/package.json') as {version:string};
  if(pkg.version!=='3.24.6')throw Error('Pinned mysql2 required');
  driver=requireDriver('mysql2') as typeof import('mysql2');
  const promise=requireDriver('mysql2/promise') as {PromiseConnection:unknown};
  Base=Object.getPrototypeOf((driver as any).Connection.prototype).constructor;
  PromiseConnection=promise.PromiseConnection;
  installGate();installed=true;
 }catch(cause){
  throw createError('MYSQL_DRIVER_UNAVAILABLE','Pinned MySQL native driver could not be loaded',undefined,
   cause instanceof Error?cause:Object.defineProperty(new Error('MySQL driver loader threw a non-Error'),'cause',{value:cause,configurable:true,writable:true}));
 }
}
export type Ownership='owned'|'borrowed';
export interface MySQLIdentity {readonly authority:string;readonly generation:number;readonly serverUUID:string;readonly database:string;readonly connectionId:string;readonly authenticatedUser:string;}
export interface MySQLLease {
 readonly identity:MySQLIdentity;readonly ownership:Ownership;
 readonly closed:boolean;
 attestLocalPeer(approval:WindowsLocalInstallationApproval,paths:WindowsServerPaths):Promise<Readonly<{serverPid:number;processCreation:string}>>;
 query(sql:string,values?:readonly unknown[],layout?:SqlBindingLayout):Promise<any>;
 execute(sql:string,values?:readonly unknown[],layout?:SqlBindingLayout):Promise<any>;
 setSession(name:string,value:unknown):Promise<any>;
 createTemporary(name:string,engine?:string):Promise<any>;
 release(disposition?:'clean'|'quarantine'):Promise<void>;
}
interface GateState {
 connection:any;born:boolean;hostSafe:boolean;
 commandSequence:number;lastUnsafeSequence:number;resetProven:boolean;depth:number;phase:'Host'|'Handoff'|'Lease'|'Draining'|'Quarantined';
 authorized:WeakSet<object>;statements:Set<any>;generation:number;restorers:Array<()=>void>;ownership?:Ownership;closed:boolean;closeStream?:any;closeObserver?:()=>void;
}
const records=new WeakMap<object,GateState>(),originals:Record<string,(...args:any[])=>any>={},authority=randomUUID();let sequence=0;
const codeError=(code:string,reason:string,message?:string)=>createError(code,message||reason,{reason});
const inUse=()=>codeError('CONNECTION_IN_USE','NATIVE_LEASE_ACTIVE','MySQL connection is in use');
const unclean=(reason:string)=>codeError('CONNECTION_FAILED','NATIVE_SESSION_UNCLEAN',reason);
function privileged<T>(r:GateState,fn:()=>T):T{r.depth++;try{return fn();}finally{r.depth--;}}
function unprivileged<T>(r:GateState,fn:()=>T):T{const depth=r.depth;r.depth=0;try{return fn();}finally{r.depth=depth;}}
function gate(r:GateState|undefined){if(r&&r.phase!=='Host'&&r.depth===0)throw inUse();}
function recordFor(c:any,cmd:any):GateState{let r=records.get(c);if(!r){r={connection:c,born:cmd?.constructor?.name==='ClientHandshake',hostSafe:true,commandSequence:0,lastUnsafeSequence:0,resetProven:false,depth:0,phase:'Host',authorized:new WeakSet(),statements:new Set(),generation:0,restorers:[],closed:false};records.set(c,r);}return r;}
function installGate():void {
for(const name of Object.getOwnPropertyNames(Base.prototype)){const d=Object.getOwnPropertyDescriptor(Base.prototype,name);if(d&&typeof d.value==='function')originals[name]=d.value;}
Base.prototype.addCommand=function(this:any,cmd:any){
 const r=recordFor(this,cmd);gate(r);let commandSequence=r.commandSequence;
 if(r.phase==='Host'&&!r.depth&&cmd.constructor.name!=='ClientHandshake'){
  if(r.commandSequence>=Number.MAX_SAFE_INTEGER)throw unclean('Native history sequence exhausted');
  commandSequence=++r.commandSequence;
  const sql=typeof cmd.sql==='string'?cmd.sql:typeof cmd.query==='string'?cmd.query:null;
  const safe=['Ping','Prepare','CloseStatement','ResetConnection'].includes(cmd.constructor.name)||(cmd.constructor.name==='Query'&&/^\s*SELECT\s+\d+(?:\s+AS\s+[A-Za-z_][A-Za-z0-9_]*)?\s*;?\s*$/i.test(sql||''));
  if(!safe){r.lastUnsafeSequence=commandSequence;r.hostSafe=false;}
 }
 if(r.depth)r.authorized.add(cmd);
 const callback=cmd.onResult;
 if(typeof callback==='function')cmd.onResult=function(this:any,...args:any[]){
  if(cmd.constructor.name==='Prepare'&&!args[0]&&args[1])r.statements.add(args[1]);
  if(cmd.constructor.name==='ResetConnection'&&!args[0]){r.resetProven=true;r.hostSafe=r.lastUnsafeSequence<=commandSequence;r.statements.clear();}
  return unprivileged(r,()=>callback.apply(this,args));
 };
 if(cmd.constructor.name==='CloseStatement')for(const s of r.statements)if(s.id===cmd.id)r.statements.delete(s);
 return originals.addCommand.call(this,cmd);
};
Base.prototype.handlePacket=function(this:any,...args:any[]){const r=records.get(this);if(r&&r.phase!=='Host'&&(r.depth||r.authorized.has(this._command)||(!this._command&&this._closing)))return privileged(r,()=>originals.handlePacket.apply(this,args));return originals.handlePacket.apply(this,args);};
// Pinned transport teardown can close after the active command has disappeared.
// Command callbacks and emitted host listeners still leave this authority.
Base.prototype._notifyError=function(this:any,...args:any[]){const r=records.get(this);return r&&r.phase!=='Host'?privileged(r,()=>originals._notifyError.apply(this,args)):originals._notifyError.apply(this,args);};
const baseEmit=Base.prototype.emit;
Base.prototype.emit=function(this:any,...args:any[]){const r=records.get(this);return r?unprivileged(r,()=>baseEmit.apply(this,args)):baseEmit.apply(this,args);};
addCommandHook=Base.prototype.addCommand;packetHook=Base.prototype.handlePacket;
const methods=['query','execute','prepare','unprepare','changeUser','beginTransaction','commit','rollback','ping','reset','close','destroy','end','pause','resume','connect','createBinlogStream','registerSlave','binlogDump'];
for(const name of methods)if(originals[name])Base.prototype[name]=function(this:any,...args:any[]){const r=records.get(this);if(r?.phase==='Quarantined'&&r.ownership==='borrowed'&&['close','destroy','end'].includes(name))return privileged(r,()=>originals[name].apply(this,args));gate(r);return originals[name].apply(this,args);};
}
function unwrap(value:any):any{
 if(!value||types.isProxy(value))throw unclean('Unverifiable native object');
 let c=value;
 if(value instanceof PromiseConnection){const d=Object.getOwnPropertyDescriptor(value,'connection');if(!d||!('value'in d))throw unclean('Native wrapper identity unavailable');c=d.value;}
 if(types.isProxy(c)||!(c instanceof Base)||c.constructor.name!=='Connection')throw unclean('Unsupported pinned native profile');
 return c;
}
function localIdle(c:any){return !c._command&&c._commands.length===0&&!c._closing&&!c._fatalError&&!c._protocolError&&!c._paused&&!c.stream.destroyed;}
function inspectShape(c:any){
 for(const key of ['config','_commands','_statements','stream','_command','_paused','_fatalError','_protocolError','_closing']){
  const d=Object.getOwnPropertyDescriptor(c,key);if(d&&(!('value'in d)||types.isProxy(d.value)))throw unclean('UNVERIFIED: altered native field '+key);
 }
 if(c.addCommand!==addCommandHook||c.handlePacket!==packetHook)throw unclean('UNVERIFIED: native command admission hooks were replaced');
 const config=c.config;if(types.isProxy(config))throw unclean('UNVERIFIED: native config proxy');
 const descriptors=Object.getOwnPropertyDescriptors(config);for(const key of Object.keys(descriptors))if(!('value'in descriptors[key]))throw unclean('UNVERIFIED: native config accessor');
}
function fieldGuards(r:GateState){
 for(const key of ['_statements','_closing','_paused']){
  const d=Object.getOwnPropertyDescriptor(r.connection,key);if(d&&(!('value'in d)||!d.configurable))throw unclean('Native fields are not inspectable');
  let stored=d?.value;
  Object.defineProperty(r.connection,key,{configurable:true,enumerable:d?.enumerable??false,get(){if(key==='_statements')gate(r);return stored;},set(value){gate(r);stored=value;}});
  r.restorers.push(()=>{
   if(d)Object.defineProperty(r.connection,key,{...d,value:stored});
   else if(stored!==undefined)Object.defineProperty(r.connection,key,{value:stored,writable:true,enumerable:true,configurable:true});
   else delete r.connection[key];
  });
 }
}
function restore(r:GateState){for(const f of r.restorers.splice(0).reverse())f();if(r.closeStream&&r.closeObserver)r.closeStream.removeListener('close',r.closeObserver);r.closeStream=undefined;r.closeObserver=undefined;r.phase='Host';}
function nativeQuery(r:GateState,sql:string,values?:readonly unknown[]):Promise<any>{return new Promise((resolve,reject)=>privileged(r,()=>originals.query.call(r.connection,sql,values,(e:any,rows:any,fields:any)=>e?reject(e):resolve([rows,fields]))));}
function nativeExecute(r:GateState,sql:string,values?:readonly unknown[]):Promise<any>{return new Promise((resolve,reject)=>privileged(r,()=>originals.execute.call(r.connection,sql,values,(e:any,rows:any,fields:any)=>e?reject(e):resolve([rows,fields]))));}
const stateSql=`SELECT @@version serverVersion,@@global.init_connect initConnect,@@server_uuid serverUUID,CONNECTION_ID() connectionId,DATABASE() db,CURRENT_USER() authenticatedUser,CURRENT_ROLE() activeRoles,@@session.autocommit autocommit,@@session.time_zone timeZone,@@session.sql_mode sqlMode,@@session.transaction_isolation isolationLevel,@@session.transaction_read_only transactionReadOnly,@@session.character_set_client charsetClient,@@session.character_set_connection charsetConnection,@@session.character_set_results charsetResults,@@session.collation_connection collationConnection,@@session.foreign_key_checks foreignKeyChecks,@@session.unique_checks uniqueChecks,@@session.lock_wait_timeout lockTimeout,@@session.innodb_lock_wait_timeout innodbLockTimeout`;
async function inspect(r:GateState){
 const [status]=await nativeQuery(r,'DO 0');
 const [[state]]=await nativeQuery(r,stateSql);
 const [[resources]]=await nativeQuery(r,`SELECT (SELECT COUNT(*) FROM performance_schema.user_variables_by_thread WHERE THREAD_ID=PS_CURRENT_THREAD_ID()) userVariables,(SELECT COUNT(*) FROM performance_schema.prepared_statements_instances WHERE OWNER_THREAD_ID=PS_CURRENT_THREAD_ID()) preparedStatements,(SELECT COUNT(*) FROM performance_schema.metadata_locks WHERE OWNER_THREAD_ID=PS_CURRENT_THREAD_ID() AND LOCK_DURATION='EXPLICIT') explicitLocks`);
 return {state,resources,status:status.serverStatus};
}
function assertClean(snapshot:any){const {state,resources,status}=snapshot;if(!/^8\.4\./.test(state.serverVersion))throw unclean('UNVERIFIED: server version profile');if(String(state.autocommit)!=='1'||!(status&2)||(status&1)||state.activeRoles!=='NONE'||Number(resources.userVariables)||Number(resources.preparedStatements)||Number(resources.explicitLocks))throw unclean('Actual server session has transaction, role, lock, prepared or user-variable residue');}
export async function claim(value:unknown,ownership:Ownership='borrowed'):Promise<MySQLLease>{
 loadPinnedDriver();
 if(ownership!=='borrowed'&&ownership!=='owned')throw unclean('Invalid internal ownership');
 const c=unwrap(value),r=records.get(c);
 if(!r||!r.resetProven||!r.hostSafe)throw unclean('UNVERIFIED: actual acknowledged reset baseline and subsequent clean history are unavailable; SDK does not reset an injected connection');
 if(r.phase!=='Host')throw inUse();
 inspectShape(c);
 if(!localIdle(c))throw unclean('Native activity or queued work exists');
 if(c._statements.size)throw unclean('Native prepared cache is not empty');
 const config=c.config;if(typeof config.typeCast==='function'||config.queryFormat||config.infileStreamFactory||config.isServer||config.multipleStatements)throw unclean('Native callback/protocol profile not verified');
 r.phase='Handoff';
 try{
  if(r.closeStream!==c.stream){r.closeStream=c.stream;r.closed=false;const currentStream=c.stream;r.closeObserver=()=>{if(r.closeStream===currentStream)r.closed=true;};currentStream.once('close',r.closeObserver);}
  fieldGuards(r);
  const snapshot=await inspect(r);assertClean(snapshot);
  if(!privileged(r,()=>localIdle(c)))throw unclean('Native activity changed during admission');
  if(sequence>=Number.MAX_SAFE_INTEGER)throw unclean('Native lease generation exhausted');
  r.generation=++sequence;r.ownership=ownership;r.phase='Lease';
  let tail:Promise<unknown>=Promise.resolve(),released=false,releaseComplete=false;
  let releasing:Promise<void>|undefined;
  const temp=new Set<string>(),sessionRestores=new Map<string,unknown>();
  const admittedState:GateState=r;
  const observeNativeClose=():Promise<void>=>{
   if(r.closed)return Promise.resolve();
   return new Promise<void>((resolve,reject)=>{
    const onClose=()=>{clearTimeout(timer);resolve();};
    const timer=setTimeout(()=>{c.stream.removeListener('close',onClose);reject(codeError('DATABASE_ERROR','NATIVE_CLOSE_NOT_OBSERVABLE'));},5000);
    c.stream.once('close',onClose);
   });
  };
  const identity=Object.freeze({authority,generation:r.generation,serverUUID:snapshot.state.serverUUID,database:snapshot.state.db,connectionId:snapshot.state.connectionId,authenticatedUser:snapshot.state.authenticatedUser});
  function admit<T>(fn:()=>Promise<T>):Promise<T>{if(admittedState.phase!=='Lease'||released)return Promise.reject(inUse());const promise=tail.then(fn);tail=promise.catch(()=>{});return promise;}
  function sqlAdmission(sql:string,values:unknown,layout:SqlBindingLayout|undefined,execute:boolean):Promise<any>{
   if(admittedState.phase!=='Lease'||released)return Promise.reject(inUse());
   if(typeof sql!=='string')return Promise.reject(TypeError('Internal physical SQL plan requires a string'));
   try{
    const snapshot=snapshotSqlBindings(values,layout||{backend:'mysql',style:'positional',slots:[]});
    const bound=snapshot.map(value=>value instanceof Uint8Array?Buffer.from(value):value);
    return admit(()=>execute?nativeExecute(admittedState,sql,bound):nativeQuery(admittedState,sql,bound));
   }catch(e){return Promise.reject(e);}
  }
  async function setSession(variable:string,newValue:unknown){if(!['time_zone','sql_mode','transaction_isolation'].includes(variable))throw Error('Unsupported internal session mutation');const mapping:Record<string,string>={time_zone:'timeZone',sql_mode:'sqlMode',transaction_isolation:'isolationLevel'};if(!sessionRestores.has(variable))sessionRestores.set(variable,snapshot.state[mapping[variable]]);return nativeQuery(r!,`SET SESSION ${variable}=?`,[newValue]);}
  return Object.freeze<MySQLLease>({identity,ownership,get closed(){return r.closed;},
   attestLocalPeer:(approval,paths)=>admit(async()=>consumeWindowsLocalPeer(observeWindowsLocalPeer(c.stream,approval,paths),approval)),
   query:(sql,values,layout)=>sqlAdmission(sql,values,layout,false),
   execute:(sql,values,layout)=>sqlAdmission(sql,values,layout,true),
   setSession:(name,value)=>admit(()=>setSession(name,value)),
   createTemporary:(name,engine='MEMORY')=>admit(async()=>{if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)||!['MEMORY','MyISAM','InnoDB'].includes(engine))throw Error('Invalid internal fixture resource');temp.add(name);return nativeQuery(r,`CREATE TEMPORARY TABLE \`${name}\`(value INT) ENGINE=${engine}`);}),
   release(disposition:'clean'|'quarantine'='clean'){
    if(releaseComplete)return Promise.resolve();
    if(releasing)return releasing;
    // Successful native end may settle its callback before socket close. A
    // prior cleanup failure still owns this terminal observation on retry.
    if(r.closed){restore(r);releaseComplete=true;return Promise.resolve();}
    const terminalClosePending=released&&r.phase==='Host'&&c._closing;
    if(r.phase!=='Lease'&&r.phase!=='Quarantined'&&!terminalClosePending)return Promise.reject(inUse());
    released=true;r.phase='Draining';
    const work=(async()=>{
     await tail;
     try{
      if(c._closing||c.stream.destroyed)await observeNativeClose();
     }catch(error){r.phase='Quarantined';throw error;}
     // A caller may explicitly close an isolated borrowed handle. Never reuse it.
     if(r.closed){restore(r);releaseComplete=true;return;}
     let ending=false;
     const endOwned=async()=>{ending=true;await new Promise<void>((resolve,reject)=>privileged(r,()=>originals.end.call(c,(error:any)=>error?reject(error):resolve())));await observeNativeClose();};
     try{
      if(disposition==='quarantine'){
       r.phase='Quarantined';
       if(ownership==='owned'){await endOwned();restore(r);releaseComplete=true;}
       // Borrowed isolation is observable but does not release responsibility.
       // A later clean retry or explicit host close must still reach the resource.
       return;
      }
     for(const name of temp)await nativeQuery(r,`DROP TEMPORARY TABLE IF EXISTS \`${name}\``);temp.clear();
     privileged(r,()=>r.connection._statements.clear());
     for(const statement of [...r.statements])privileged(r,()=>statement.close());r.statements.clear();
     await nativeQuery(r,'DO 0');
     for(const [name,prior]of sessionRestores)await nativeQuery(r,`SET SESSION ${name}=?`,[prior]);
     const final=await inspect(r);assertClean(final);
     const stableState=(state:Record<string,unknown>)=>Object.fromEntries(Object.entries(state).filter(([key])=>key!=='initConnect'));
     if(JSON.stringify(stableState(final.state))!==JSON.stringify(stableState(snapshot.state)))throw unclean('Borrowed session parameters differ from handoff baseline');
     if(!privileged(r,()=>localIdle(c)))throw unclean('Native queue is not empty after final cleanup');
      if(ownership==='owned')await endOwned();
      restore(r);releaseComplete=true;
     }catch(error){
      r.phase='Quarantined';
      // Keep a failed end retryable. A final-clean failure still makes one
      // best-effort owned close, preserving both failures without mutating them.
      if(ownership==='owned'&&!ending){
       try{await endOwned();restore(r);}
       catch(cleanup){throw combineCleanupFailure(error,cleanup,'MySQL final cleanup and owned close failed');}
      }
      throw error;
     }
    })();
    releasing=work;
    void work.then(()=>{if(!releaseComplete&&releasing===work)releasing=undefined;},()=>{if(releasing===work)releasing=undefined;});
    return work;
   }
  });
 }catch(e:any){
  if(r.phase==='Handoff')restore(r);
  if(e.code==='CONNECTION_FAILED'||e.code==='CONNECTION_IN_USE')throw e;
  throw Object.assign(unclean('UNVERIFIED: actual native/server inspection failed'),{cause:e});
 }
}
/** Records the actual newly-owned native handle before the first await. */
export function startOwned(config:ConnectionOptions){
 loadPinnedDriver();
 const native=driver.createConnection(config),connection=native.promise();
 const settled=(async()=>{try{
  await connection.connect();await connection.query('DO 0');await connection.reset();
  return {connection,lease:await claim(connection,'owned')};
 }catch(primary){
  try{await connection.end();}catch(cleanup){throw combineCleanupFailure(primary,cleanup,'MySQL opening and owned cleanup failed');}
  throw primary;
 }})();
 void settled.catch(()=>{});
 return {native,settled};
}
export async function endpoint(config:ConnectionOptions){return startOwned(config).settled;}
export const profile='mysql2-3.24.6-observed-reset-baseline';
export function diagnostics(value:unknown){loadPinnedDriver();const r=records.get(unwrap(value));return r?{phase:r.phase,born:r.born,resetProven:r.resetProven,hostSafe:r.hostSafe,commandSequence:r.commandSequence,lastUnsafeSequence:r.lastUnsafeSequence,historyEntries:0}:null;}
