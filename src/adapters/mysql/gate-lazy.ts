import {types} from 'node:util';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {checkServerIdentity,type TLSSocket} from 'node:tls';
import type {Connection,ConnectionOptions} from 'mysql2';
import {snapshotSqlBindings,type SqlBindingLayout} from '../../core/query/sql-bindings';
import {createError} from '../../core/errors';
import {attachFailureEvidence,combineCleanupFailure} from '../../core/errors/cleanup';
import {unusableSqlConnection} from '../../core/runtime/sql-port';
import type {SqlExecutionContext} from '../../core/runtime/sql-port';
import {MySQLExecutionControl,relayMySQLCancellation,type MySQLControlContext} from './execution-control';
import {withMySQLCleanupSettlement} from './cleanup-settlement';
import {nativeData,nativeQueueEmpty,nativeTransportHandle,type NativeTransportHandle} from './native-inspection';
import nativeGateInstallation from './native-gate-installation.cjs';
import type {MySQLBusinessDispatch, MySQLControlFailureFacts} from '../../types/internal/mysql-operation';
import {observeWindowsLocalPeer,consumeWindowsLocalPeer,type WindowsLocalInstallationApproval,type WindowsServerPaths} from '../../core/platform/windows-local-peer';
import {observeSqlCancellation} from '../../core/runtime/cancellation';
declare const MONSQLIZE_IMPORT_META_URL:string|undefined;
const requireDriver=createRequire(typeof MONSQLIZE_IMPORT_META_URL==='string'?MONSQLIZE_IMPORT_META_URL:__filename);
let driver:typeof import('mysql2');
let Base:any,PromiseConnection:any,addCommandHook:any,packetHook:any;
let textCodec:{encode(text:string,encoding:string):Buffer;decode(buffer:Buffer,encoding:string,start:number,end:number):string};
let packetEncodings:readonly string[];
let installed=false;
/** Called only by actual MySQL connection admission; importing the asset is inert. */
function loadPinnedDriver():void {
 if(installed)return;
 try{
  const pkg=requireDriver('mysql2/package.json') as {version:string};
  if(pkg.version!=='3.24.6')throw Error('Pinned mysql2 required');
  driver=requireDriver('mysql2') as typeof import('mysql2');
  textCodec=requireDriver(join(dirname(requireDriver.resolve('mysql2')),'lib/parsers/string.js'));
  packetEncodings=requireDriver(join(dirname(requireDriver.resolve('mysql2')),'lib/constants/charset_encodings.js'));
  const promise=requireDriver('mysql2/promise') as {PromiseConnection:unknown};
  Base=Object.getPrototypeOf((driver as any).Connection.prototype).constructor;
  PromiseConnection=promise.PromiseConnection;
  const installation=nativeGateInstallation.use<GateState>(Base.prototype,()=>{
   const before=Object.getOwnPropertyDescriptors(Base.prototype);
   try{installGate();}
   catch(primary){
    try{
     for(const key of Reflect.ownKeys(Base.prototype))if(!Object.prototype.hasOwnProperty.call(before,key))Reflect.deleteProperty(Base.prototype,key);
     Object.defineProperties(Base.prototype,before);
    }catch(cleanup){throw combineCleanupFailure(primary,cleanup,'MySQL gate installation and restoration failed');}
    throw primary;
   }
   return{records,originals:Object.freeze(originals),addCommandHook,packetHook};
  });
  if(!installation)throw unclean('Native gate installation is already in progress');
  records=installation.records;originals=installation.originals;
  addCommandHook=installation.addCommandHook;packetHook=installation.packetHook;
  if(Base.prototype.addCommand!==addCommandHook||Base.prototype.handlePacket!==packetHook)throw unclean('UNVERIFIED: native command admission hooks were replaced');
  installed=true;
 }catch(cause){
  throw createError('MYSQL_DRIVER_UNAVAILABLE','Pinned MySQL native driver could not be loaded',undefined,
   cause instanceof Error?cause:Object.defineProperty(new Error('MySQL driver loader threw a non-Error'),'cause',{value:cause,configurable:true,writable:true}));
 }
}
export type Ownership='owned'|'borrowed';
export interface MySQLIdentity {readonly authority:string;readonly generation:number;readonly serverUUID:string;readonly database:string;readonly connectionId:string;readonly authenticatedUser:string;}
export interface MySQLHandoffRecovery {
 cancel():void;
 isolated():boolean;
 ownerClose():Promise<void>;
}
export interface MySQLAdmissionOptions {
 readonly context?:MySQLControlContext;
 readonly onHandoff?:(native:any,recovery:MySQLHandoffRecovery)=>void;
 readonly bootstrap?:object;
}
export interface MySQLLease {
 readonly identity:MySQLIdentity;readonly ownership:Ownership;
 readonly closed:boolean;
 controlled<T>(context:SqlExecutionContext,action:()=>Promise<T>,phase?:'execute'|'commit',business?:MySQLBusinessDispatch):Promise<T>;
 controlFailure(error:unknown,context:SqlExecutionContext):MySQLControlFailureFacts|undefined;
 ownerClose<T>(action:()=>T):T;
 closeInterrupted():Promise<boolean>;
 attestLocalPeer(approval:WindowsLocalInstallationApproval,paths:WindowsServerPaths):Promise<Readonly<{serverPid:number;processCreation:string}>>;
 query(sql:string,values?:readonly unknown[],layout?:SqlBindingLayout):Promise<any>;
 execute(sql:string,values?:readonly unknown[],layout?:SqlBindingLayout):Promise<any>;
 assertSqlText(text:string):void;
 prepareNamed(name:string,text:string):Promise<void>;
 executeNamed(name:string):Promise<any>;
 deallocateNamed(name:string):Promise<void>;
 openHandler(database:string,table:string,alias:string):Promise<void>;
 closeHandler(alias:string):Promise<void>;
 setSession(name:string,value:unknown):Promise<any>;
 createTemporary(name:string,engine?:string):Promise<any>;
 release(disposition?:'clean'|'quarantine',cleanupContext?:MySQLControlContext):Promise<void>;
}
interface GateState {
 connection:any;born:boolean;hostSafe:boolean;
 commandSequence:number;lastUnsafeSequence:number;resetProven:boolean;depth:number;phase:'Host'|'Handoff'|'Lease'|'Draining'|'Quarantined';
 pendingNativeText?:string;
 fields?:Map<string,{get:()=>unknown;set:(value:unknown)=>void;read:()=>unknown;write:(value:unknown)=>void}>;
 transportHandle?:NativeTransportHandle;
 profileRejected?:boolean;
 rawOwned?:boolean;
 rawScope?:{valid:boolean};
 authorized:WeakSet<object>;statements:Set<any>;generation:number;restorers:Array<()=>void>;ownership?:Ownership;closed:boolean;closeStream?:any;closeObserver?:()=>void;control?:MySQLExecutionControl;interrupted?:boolean;ownerEnding?:boolean;receiving?:number;
}
interface OwnedBootstrap {
 readonly native:object;readonly context:MySQLControlContext;readonly cancellation:AbortController;readonly control:MySQLExecutionControl;
 prepared:boolean;issued?:MySQLLease;
}
const bootstraps=new WeakMap<object,OwnedBootstrap>();
let records=new WeakMap<object,GateState>(),originals:Readonly<Record<string,(...args:any[])=>any>>={};
const authority=randomUUID();let sequence=0;
const ownershipCommitters = new WeakMap<MySQLLease, {assert():void;commit():void}>();
/** Validate every pending resource before any ownership responsibility moves. */
export function assertSourceOwnership(lease: MySQLLease): void {
 const commit=ownershipCommitters.get(lease);
 if(!commit)throw unclean('Source ownership receipt is not authentic');
 commit.assert();
}
/** Internal source admission only; keeps the actual native lease held. */
export function commitSourceOwnership(lease: MySQLLease): void {
 const commit = ownershipCommitters.get(lease);
 if (!commit) throw createError('CONNECTION_IN_USE', 'MySQL source ownership receipt is unavailable');
 commit.assert();commit.commit();
}
/** Preflight obtains a pure write capability; batch transfer invokes no native
 * getter, clock check or caller callback after the first resource has moved. */
export function prepareSourceOwnershipTransfer(lease:MySQLLease):()=>void {
 const permit=ownershipCommitters.get(lease);
 if(!permit)throw unclean('Source ownership receipt is not authentic');
 permit.assert();return permit.commit;
}
const codeError=(code:string,reason:string,message?:string)=>createError(code,message||reason,{reason});
const inUse=()=>codeError('CONNECTION_IN_USE','NATIVE_LEASE_ACTIVE','MySQL connection is in use');
const unclean=(reason:string)=>codeError('CONNECTION_FAILED','NATIVE_SESSION_UNCLEAN',reason);
function privileged<T>(r:GateState,fn:()=>T):T{r.depth++;try{return fn();}finally{r.depth--;}}
function unprivileged<T>(r:GateState,fn:()=>T):T{const depth=r.depth,receiving=r.receiving;r.depth=0;r.receiving=0;try{return fn();}finally{r.depth=depth;r.receiving=receiving;}}
function gate(r:GateState|undefined){if(r&&r.phase!=='Host'&&r.depth===0)throw inUse();}
function recordFor(c:any,cmd:any):GateState{let r=records.get(c);if(!r){r={connection:c,born:cmd?.constructor?.name==='ClientHandshake',hostSafe:true,commandSequence:0,lastUnsafeSequence:0,resetProven:false,depth:0,phase:'Host',authorized:new WeakSet(),statements:new Set(),generation:0,restorers:[],closed:false};records.set(c,r);}return r;}
function installGate():void {
function replace(name:string,value:(...args:any[])=>any):void{
 if(!Reflect.set(Base.prototype,name,value,Base.prototype)||Base.prototype[name]!==value)throw unclean('Native method refused gate installation: '+name);
}
const captured:Record<string,(...args:any[])=>any>={};
for(const name of Object.getOwnPropertyNames(Base.prototype)){const d=Object.getOwnPropertyDescriptor(Base.prototype,name);if(d&&typeof d.value==='function')captured[name]=d.value;}
originals=captured;
replace('addCommand',function(this:any,cmd:any){
 const r=recordFor(this,cmd);gate(r);let commandSequence=r.commandSequence;
 if(r.phase==='Host'&&!r.depth&&cmd.constructor.name!=='ClientHandshake'){
  if(r.commandSequence>=Number.MAX_SAFE_INTEGER)throw unclean('Native history sequence exhausted');
  commandSequence=++r.commandSequence;
  const sql=typeof cmd.sql==='string'?cmd.sql:typeof cmd.query==='string'?cmd.query:null;
  if(r.rawScope&&!preservesRawScope(cmd.constructor.name,sql))r.rawScope.valid=false;
  const safe=['Ping','Prepare','CloseStatement','ResetConnection'].includes(cmd.constructor.name)||(cmd.constructor.name==='Query'&&(/^\s*SELECT\s+\d+(?:\s+AS\s+[A-Za-z_][A-Za-z0-9_]*)?\s*;?\s*$/i.test(sql||'')||/^\s*SET\s+NAMES\s+[A-Za-z0-9_]+(?:\s+COLLATE\s+[A-Za-z0-9_]+)?\s*;?\s*$/i.test(sql||'')));
  if(!safe){r.lastUnsafeSequence=commandSequence;r.hostSafe=false;}
 }
 if(r.depth){
  r.authorized.add(cmd);
  const scope=r.control?.captureCommand(r.pendingNativeText),execute=cmd.execute;
  if(scope&&typeof execute==='function'){
  const emit=cmd.emit,sql=cmd.sql;let executing=0;
  cmd.emit=function(this:any,event:string,...args:any[]){
   // Query.done schedules onResult on nextTick. Its parsed genuine OK is
   // available earlier, before a later socket listener can cancel the scope.
   if(executing>0&&r.depth>0&&(event==='fields'||event==='result')&&cmd.constructor.name==='Query'&&(sql==='COMMIT'||sql==='ROLLBACK'))scope.run(()=>r.control?.settle(sql,event==='result'?args:cmd._rows));
   return unprivileged(r,()=>emit.call(this,event,...args));
  };
  cmd.execute=function(this:any,...args:any[]){
   gate(r);
   // An already-started response must still drain. A queued second command
   // must not send bytes after its PREPARE's caller has been cancelled.
   if(!this.next){try{scope.check();unprivileged(r,()=>scope.start(cmd.constructor.name));}catch(error){if(typeof this.onResult==='function')this.onResult(error);this.emit('end');return true;}}
   const inbound=args[0]!==undefined;
   if(inbound)executing++;try{return scope.run(()=>execute.apply(this,args));}finally{if(inbound)executing--;}
  };
  }
 }
 const callback=cmd.onResult;
 if(typeof callback==='function')cmd.onResult=function(this:any,...args:any[]){
  if(cmd.constructor.name==='Prepare'&&!args[0]&&args[1])r.statements.add(args[1]);
  if(cmd.constructor.name==='ResetConnection'&&!args[0]){r.resetProven=true;r.hostSafe=r.lastUnsafeSequence<=commandSequence;r.statements.clear();}
  return unprivileged(r,()=>callback.apply(this,args));
 };
 if(cmd.constructor.name==='CloseStatement')for(const s of r.statements)if(s.id===cmd.id)r.statements.delete(s);
 return originals.addCommand.call(this,cmd);
});
replace('handlePacket',function(this:any,...args:any[]){
 const r=records.get(this);if(!r||r.phase==='Host')return originals.handlePacket.apply(this,args);
 if(r.profileRejected)return;
 try{assertGuardedProfile(r);}catch(error){isolateChangedProfile(r,error);return;}
 if(r.depth||r.receiving&&privileged(r,()=>r.authorized.has(this._command)||(!this._command&&this._closing)))return privileged(r,()=>originals.handlePacket.apply(this,args));throw inUse();
});
// Pinned transport teardown can close after the active command has disappeared.
// Command callbacks and emitted host listeners still leave this authority.
replace('_notifyError',function(this:any,...args:any[]){const r=records.get(this);return r&&r.phase!=='Host'?privileged(r,()=>originals._notifyError.apply(this,args)):originals._notifyError.apply(this,args);});
const baseEmit=Base.prototype.emit;
replace('emit',function(this:any,...args:any[]){const r=records.get(this);return r?unprivileged(r,()=>baseEmit.apply(this,args)):baseEmit.apply(this,args);});
addCommandHook=Base.prototype.addCommand;packetHook=Base.prototype.handlePacket;
const methods=['query','execute','prepare','unprepare','changeUser','beginTransaction','commit','rollback','ping','reset','close','destroy','end','pause','resume','connect','createBinlogStream','registerSlave','binlogDump'];
for(const name of methods)if(originals[name])replace(name,function(this:any,...args:any[]){const r=records.get(this);if(r?.phase==='Quarantined'&&name==='end'&&r.ownerEnding){r.ownerEnding=false;return privileged(r,()=>originals[name].apply(this,args));}gate(r);return originals[name].apply(this,args);});
}
/** Raw commands are independent. A new SDK acquisition still requires the
 * original scope, so commands which can change it retire that proof. */
function preservesRawScope(command:string,sql:string|null):boolean{
 if(['Ping','Prepare','CloseStatement','Quit'].includes(command))return true;
 if((command!=='Query'&&command!=='Execute')||!sql||!/^\s*SELECT\b/i.test(sql)
  || /(?<!@)@(?!@)|`|\/\*|--|#|\bINTO\b/i.test(sql))return false;
 const provenReadFunctions=new Set(['CAST','COUNT','CURRENT_ROLE','CURRENT_USER','DATABASE','CONNECTION_ID','MAX','MIN','VERSION']);
 return [...sql.matchAll(/\b([a-z_][a-z0-9_.$]*)\s*\(/gi)].every(match=>provenReadFunctions.has(match[1].toUpperCase()));
}
function unwrap(value:any):any{
 if(!value||types.isProxy(value))throw unclean('Unverifiable native object');
 let c=value;
 if(value instanceof PromiseConnection){const d=Object.getOwnPropertyDescriptor(value,'connection');if(!d||!('value'in d))throw unclean('Native wrapper identity unavailable');c=d.value;}
 if(types.isProxy(c)||!(c instanceof Base)||Object.getPrototypeOf(c)!==(driver as any).Connection.prototype||Object.prototype.hasOwnProperty.call(c,'constructor'))throw unclean('Unsupported pinned native profile');
 return c;
}
/** Registry grouping uses the actual pinned native object, never endpoint text
 * or the replaceable PromiseConnection wrapper as physical source identity. */
export function nativeReference(value:unknown):object {loadPinnedDriver();return unwrap(value);}
function unclaimedIdle(c:object):boolean {
 const stream=nativeData(c,'stream') as object,handle=nativeTransportHandle(stream);
 return !!handle.value&&!nativeData(c,'_command')&&nativeQueueEmpty(nativeData(c,'_commands'))&&!nativeData(c,'_closing')
  &&!nativeData(c,'_fatalError')&&!nativeData(c,'_protocolError')&&!nativeData(c,'_paused');
}
function inspectShape(c:any){
 for(const key of ['config','_commands','_statements','stream','_command','_paused','_fatalError','_protocolError','_closing']){
  const d=Object.getOwnPropertyDescriptor(c,key);if(d&&(!('value'in d)||types.isProxy(d.value)))throw unclean('UNVERIFIED: altered native field '+key);
 }
 if(c.addCommand!==addCommandHook||c.handlePacket!==packetHook)throw unclean('UNVERIFIED: native command admission hooks were replaced');
 const config=c.config;if(types.isProxy(config))throw unclean('UNVERIFIED: native config proxy');
 const descriptors=Object.getOwnPropertyDescriptors(config);for(const key of Object.keys(descriptors))if(!('value'in descriptors[key]))throw unclean('UNVERIFIED: native config accessor');
}
function nativeSlot(record:object,name:PropertyKey):PropertyDescriptor|undefined {
 for(let actual:object|null=record;actual;actual=Object.getPrototypeOf(actual)){
  const slot=Object.getOwnPropertyDescriptor(actual,name);
  if(slot)return slot;
 }
}
function watchNativeDispatch(receiver:object):()=>boolean{
 const prototype=Object.getPrototypeOf(receiver), slots=new Map<PropertyKey,PropertyDescriptor>();
 for(let part:object|null=receiver;part&&part!==Object.prototype;part=Object.getPrototypeOf(part)){
  for(const name of Reflect.ownKeys(part)){
   if(slots.has(name))continue;
   const slot=nativeSlot(receiver,name);
   if(slot&&(!('value'in slot)||typeof slot.value==='function'))slots.set(name,slot);
  }
 }
 return ()=>Object.getPrototypeOf(receiver)===prototype&&[...slots].every(([name,expected])=>{
  const current=nativeSlot(receiver,name);
  return current&&current.get===expected.get&&current.set===expected.set&&current.value===expected.value
   && current.enumerable===expected.enumerable&&current.configurable===expected.configurable&&current.writable===expected.writable;
 });
}
function ownProfile(receiver:object):()=>boolean{
 const expected=Object.getOwnPropertyDescriptors(receiver),keys=Reflect.ownKeys(expected);
 return ()=>Reflect.ownKeys(receiver).length===keys.length&&keys.every(key=>{
  const actual=Object.getOwnPropertyDescriptor(receiver,key);
  const known=Reflect.get(expected,key) as PropertyDescriptor;
  return actual&&actual.value===known.value&&actual.get===known.get&&actual.set===known.set;
 });
}
function fieldGuards(r:GateState){
 r.fields??=new Map();
 for(const key of ['_statements','_command','_commands','_closing','_paused','clientEncoding','_fatalError','_protocolError']){
  const d=Object.getOwnPropertyDescriptor(r.connection,key);if(d&&(!('value'in d)||!d.configurable))throw unclean('Native fields are not inspectable');
  let stored=d?.value;
  const field={get(){if(['_statements','_command','_commands'].includes(key))gate(r);return stored;},set(value:unknown){if(key!=='_fatalError'&&key!=='_protocolError')gate(r);stored=value;},read:()=>stored,write:(value:unknown)=>{stored=value;}};
  r.fields.set(key,field);
  Object.defineProperty(r.connection,key,{configurable:true,enumerable:d?.enumerable??false,get:field.get,set:field.set});
  r.restorers.push(()=>{
   if(d)Object.defineProperty(r.connection,key,{...d,value:stored});
   else if(stored!==undefined)Object.defineProperty(r.connection,key,{value:stored,writable:true,enumerable:true,configurable:true});
   else delete r.connection[key];
   r.fields?.delete(key);
  });
 }
}
const transportTargets=new WeakMap<Function,Function>();
/** Capture the pinned receive callback, preserving every foreign listener and
 * its order. A host call to handlePacket is not a receive callback. */
function receiveGuard(r:GateState):void {
 const stream=r.closeStream;
 const normalize=(fn:Function)=>Function.prototype.toString.call(fn).replace(/\/\/[^\r\n]*/g,'').replace(/\s+/g,'');
 const known=new Set(['(data)=>{if(this.connectTimeout&&this.config.isServer){Timers.clearTimeout(this.connectTimeout);this.connectTimeout=null;}this.packetParser.execute(data);}','(data)=>{this.packetParser.execute(data);}']);
 const slot=()=>{
  const owner=Object.getOwnPropertyDescriptor(stream,'_events');
  if(!owner||!('value'in owner)||!owner.value||typeof owner.value!=='object'||types.isProxy(owner.value))throw unclean('Native event storage is not inspectable');
  const events=owner.value,descriptor=Object.getOwnPropertyDescriptor(events,'data');
  if(descriptor&&!('value'in descriptor))throw unclean('Native data listeners are not inspectable');
  const value=descriptor?.value;let items:Function[]=[];
  if(typeof value==='function')items=[value];
  else if(Array.isArray(value)&&!types.isProxy(value)){for(let i=0;i<value.length;i++){const item=Object.getOwnPropertyDescriptor(value,String(i));if(!item||!('value'in item)||typeof item.value!=='function')throw unclean('Native data listener list is not inspectable');items.push(item.value);}}
  else if(value!==undefined)throw unclean('Native data listener shape is unavailable');
  return{events,descriptor,value,items};
 };
 const before=slot().items,matches=before.filter(listener=>known.has(normalize(listener)));
 if(matches.length!==1)throw unclean('Pinned native receive callback is unavailable');
 const listener=matches[0]!;
 const receive=function(this:any,...args:any[]){r.receiving=(r.receiving??0)+1;try{return listener.apply(this,args);}finally{r.receiving!--;}};
 const replace=(from:Function,to:Function)=>{
  const current=slot(),index=current.items.indexOf(from);
  if(index<0||current.items.lastIndexOf(from)!==index)throw unclean('Native receive listener changed during handoff');
  // This is an indirection of one existing listener, not an on/off operation.
  // A synchronous data-slot replacement invokes no foreign setup callbacks,
  // preserves once wrappers, and leaves Node's array emission flags intact.
  if(Array.isArray(current.value)){const descriptor=Object.getOwnPropertyDescriptor(current.value,String(index))!;if(!descriptor.writable)throw unclean('Native receive listener slot is immutable');Object.defineProperty(current.value,String(index),{...descriptor,value:to});}
  else{if(!current.descriptor?.writable)throw unclean('Native receive listener slot is immutable');Object.defineProperty(current.events,'data',{...current.descriptor,value:to});}
 };
 r.restorers.push(()=>{const current=slot().items;if(current.includes(receive))replace(receive,listener);else if(!current.includes(listener)&&!r.closed&&!stream.destroyed)throw unclean('Native receive restoration is unavailable');});
 const expected=before.map(item=>item===listener?receive:item);replace(listener,receive);
 const actual=slot().items;
 if(actual.length!==expected.length||actual.some((item,index)=>item!==expected[index]))throw unclean('Native receive listeners changed during handoff');
}
/** User transport hooks and listeners never inherit driver admission authority. */
function transportGuards(r:GateState):void {
 const stream=r.closeStream;
 for(const name of ['write','end','destroy']){
  const descriptor=Object.getOwnPropertyDescriptor(stream,name),initial=stream[name];
  if(typeof initial!=='function'||descriptor&&!descriptor.configurable)throw unclean('Native transport methods are not inspectable');
  let stored:Function=initial;
  const wrap=(operation:Function)=>{const wrapped=function(this:any,...args:any[]){return unprivileged(r,()=>operation.apply(this,args));};transportTargets.set(wrapped,operation);return wrapped;};
  let exposed=wrap(stored);
  Object.defineProperty(stream,name,{configurable:true,enumerable:descriptor?.enumerable??false,get(){return exposed;},set(value){if(typeof value!=='function')throw unclean('Native transport method must remain callable');stored=transportTargets.get(value)??value;exposed=wrap(stored);}});
  r.restorers.push(()=>{if(stored===initial){if(descriptor)Object.defineProperty(stream,name,descriptor);else delete stream[name];}else Object.defineProperty(stream,name,{value:stored,configurable:true,writable:true,enumerable:descriptor?.enumerable??false});});
 }
}
function restore(r:GateState,beforeReturn?:()=>void):void {
 // Remove our observer while ingress/field guards still protect the resource.
 // A normal host removeListener notification may throw after removal.
 try{if(r.closeStream&&r.closeObserver)r.closeStream.removeListener('close',r.closeObserver);beforeReturn?.();}
 catch(error){r.interrupted=true;r.phase='Quarantined';throw error;}
 const failures:unknown[]=[],remaining:Array<()=>void>=[];
 for(const action of [...r.restorers].reverse())try{action();}catch(error){failures.push(error);remaining.push(action);}
 r.restorers=remaining.reverse();
 if(failures.length){r.interrupted=true;r.phase='Quarantined';if(failures.length===1)throw failures[0];throw new AggregateError(failures,'MySQL native restoration failed');}
 r.closeStream=undefined;r.closeObserver=undefined;r.control=undefined;r.phase='Host';
}
function pinNativeStream(r:GateState):void {
 const current=nativeData(r.connection,'stream') as any;
 if(r.closeStream===current){r.transportHandle=nativeTransportHandle(current);return;}
 if(r.closeStream&&r.closeObserver)r.closeStream.removeListener('close',r.closeObserver);
 r.closeStream=current;r.transportHandle=nativeTransportHandle(current);r.closed=false;
 const stream=r.closeStream;r.closeObserver=()=>{if(r.closeStream===stream)r.closed=true;};stream.once('close',r.closeObserver);
}
function prepareHandoff(r:GateState):void {
 pinNativeStream(r);fieldGuards(r);receiveGuard(r);transportGuards(r);
}
function heldField(r:GateState,key:string):unknown {
 const field=r.fields?.get(key);
 if(!field)return nativeData(r.connection,key);
 const descriptor=Object.getOwnPropertyDescriptor(r.connection,key);
 if(descriptor?.get!==field.get||descriptor?.set!==field.set)throw unclean('Native MySQL guard changed during its lease');
 return field.read();
}
function assertGuardedProfile(r:GateState):void {
 for(const key of r.fields?.keys()??[])heldField(r,key);
 if(!r.fields?.has('_fatalError'))nativeData(r.connection,'_fatalError');
 if(!r.fields?.has('_protocolError'))nativeData(r.connection,'_protocolError');
 nativeQueueEmpty(heldField(r,'_commands'));
}
function isolateChangedProfile(r:GateState,cause:unknown):void {
 r.interrupted=true;r.phase='Quarantined';r.profileRejected=true;
 // Keep our existing isolation guards when a configurable native field was
 // replaced during the exclusive lease; do not evaluate the replacement.
 for(const [key,field]of r.fields??[])try{
  const descriptor=Object.getOwnPropertyDescriptor(r.connection,key);
  if(descriptor?.get!==field.get||descriptor?.set!==field.set)Object.defineProperty(r.connection,key,{configurable:true,enumerable:descriptor?.enumerable??true,get:field.get,set:field.set});
 }catch{/* An unrepairable profile remains isolated; ownerClose still holds the captured transport. */}
 r.control?.invalidateNativeProfile(cause instanceof Error?cause:unclean('Native MySQL profile is unavailable'));
}
function heldIdle(r:GateState):boolean {
 const stream=nativeData(r.connection,'stream'),handle=r.transportHandle;
 return stream===r.closeStream&&!!handle?.value&&nativeData(stream,handle.key)===handle.value
  &&!heldField(r,'_command')&&nativeQueueEmpty(heldField(r,'_commands'))&&!heldField(r,'_closing')
  &&!heldField(r,'_fatalError')&&!heldField(r,'_protocolError')&&!heldField(r,'_paused');
}
/** Never enter mysql2 destroy -> this.close or elevate a replaceable transport callback. */
function terminateCaptured(r:GateState,stream:any):void {
 const failures:unknown[]=[];
 try{
  const field=r.fields?.get('_closing');
  if(field)field.write(true);
  else{const descriptor=Object.getOwnPropertyDescriptor(r.connection,'_closing');if(descriptor&&!('value'in descriptor))throw unclean('Native closing state is not data');Object.defineProperty(r.connection,'_closing',descriptor?{...descriptor,value:true}:{value:true,writable:true,configurable:true,enumerable:true});}
 }catch(error){failures.push(error);}
 try{unprivileged(r,()=>{const timer=nativeData(r.connection,'connectTimeout');if(timer)clearTimeout(timer as ReturnType<typeof setTimeout>);});}catch(error){failures.push(error);}
 try{unprivileged(r,()=>stream.destroy());}catch(error){failures.push(error);}
 if(failures.length===1)throw failures[0];if(failures.length)throw new AggregateError(failures,'MySQL captured transport termination failed');
}
function nativeCommand(r:GateState,sql:string,action:()=>unknown):void{
 const before=r.pendingNativeText;r.pendingNativeText=sql;try{privileged(r,action);}finally{r.pendingNativeText=before;}
}
function nativeQuery(r:GateState,sql:string,values?:readonly unknown[]):Promise<any>{const run=()=>new Promise((resolve,reject)=>nativeCommand(r,sql,()=>originals.query.call(r.connection,sql,values,(e:any,rows:any,fields:any)=>e?reject(e):resolve([rows,fields]))));return r.control?r.control.dispatch(sql,run):run();}
function nativeExecute(r:GateState,sql:string,values?:readonly unknown[]):Promise<any>{const run=()=>new Promise((resolve,reject)=>nativeCommand(r,sql,()=>originals.execute.call(r.connection,sql,values,(e:any,rows:any,fields:any)=>e?reject(e):resolve([rows,fields]))));return r.control?r.control.dispatch(sql,run):run();}
async function driverCharset(r:GateState):Promise<{charset:string;collation:string}>{
 const number=r.connection.config.charsetNumber;
 if(!Number.isSafeInteger(number)||typeof packetEncodings[number]!=='string'||r.connection.clientEncoding!==packetEncodings[number])throw unclean('Actual driver packet and value encodings disagree');
 const [rows]=await nativeQuery(r,'SELECT CHARACTER_SET_NAME AS charset,COLLATION_NAME AS collation FROM information_schema.COLLATIONS WHERE ID=?',[number]);
 if(!Array.isArray(rows)||rows.length!==1||typeof rows[0].charset!=='string'||typeof rows[0].collation!=='string'||!/^\w+$/.test(rows[0].charset)||!/^\w+$/.test(rows[0].collation))throw unclean('Actual driver charset profile is unavailable');
 return rows[0];
}
const stateSql=`SELECT @@version serverVersion,@@global.init_connect initConnect,@@server_uuid serverUUID,CONNECTION_ID() connectionId,DATABASE() db,CURRENT_USER() authenticatedUser,CURRENT_ROLE() activeRoles,@@session.autocommit autocommit,@@session.time_zone timeZone,@@session.sql_mode sqlMode,@@session.transaction_isolation isolationLevel,@@session.transaction_read_only transactionReadOnly,@@session.character_set_client charsetClient,@@session.character_set_connection charsetConnection,@@session.character_set_results charsetResults,@@session.collation_connection collationConnection,@@session.foreign_key_checks foreignKeyChecks,@@session.unique_checks uniqueChecks,@@session.lock_wait_timeout lockTimeout,@@session.innodb_lock_wait_timeout innodbLockTimeout,@@session.sql_quote_show_create quoteShowCreate,@@session.show_gipk_in_create_table_and_information_schema showGipk`;
async function inspect(r:GateState){
 const [status]=await nativeQuery(r,'DO 0');
 const [[state]]=await nativeQuery(r,stateSql);
 const [[resources]]=await nativeQuery(r,`SELECT (SELECT COUNT(*) FROM performance_schema.user_variables_by_thread WHERE THREAD_ID=PS_CURRENT_THREAD_ID()) userVariables,(SELECT COUNT(*) FROM performance_schema.prepared_statements_instances WHERE OWNER_THREAD_ID=PS_CURRENT_THREAD_ID()) preparedStatements,(SELECT COUNT(*) FROM performance_schema.metadata_locks WHERE OWNER_THREAD_ID=PS_CURRENT_THREAD_ID() AND LOCK_DURATION='EXPLICIT') explicitLocks`);
 return {state,resources,status:status.serverStatus};
}
function assertClean(snapshot:any){const {state,resources,status}=snapshot;if(!/^8\.4\./.test(state.serverVersion))throw unclean('UNVERIFIED: server version profile');if(String(state.autocommit)!=='1'||!(status&2)||(status&1)||state.activeRoles!=='NONE'||Number(resources.userVariables)||Number(resources.preparedStatements)||Number(resources.explicitLocks))throw unclean('Actual server session has transaction, role, lock, prepared or user-variable residue');}
export async function claim(value:unknown,ownership:Ownership='borrowed',options:MySQLAdmissionOptions={}):Promise<MySQLLease>{
 loadPinnedDriver();
 if(ownership!=='borrowed'&&ownership!=='owned')throw unclean('Invalid internal ownership');
 const c=unwrap(value),r=records.get(c);
 if(r?.rawOwned)throw inUse();
 const bootstrap=options.bootstrap&&bootstraps.get(options.bootstrap);
 if(options.bootstrap&&(!bootstrap||bootstrap.native!==c||bootstrap.control!==r?.control))throw unclean('Owned bootstrap has no matching native authority');
 if(!r||!r.resetProven||!r.hostSafe)throw unclean('UNVERIFIED: actual acknowledged reset baseline and subsequent clean history are unavailable; SDK does not reset an injected connection');
 if(bootstrap?.prepared?r.phase!=='Handoff':r.phase!=='Host')throw inUse();
 if(!bootstrap?.prepared)inspectShape(c);
 if(!(bootstrap?.prepared?heldIdle(r):unclaimedIdle(c)))throw unclean('Native activity or queued work exists');
 const cache=bootstrap?.prepared?heldField(r,'_statements'):nativeData(c,'_statements');
 if(!cache||types.isProxy(cache))throw unclean('Native prepared cache has an altered profile');
 // lru.min exposes size through an own getter. Evaluate this opaque driver
 // object without native admission authority, then repeat the pure idle test.
 const cacheSize=unprivileged(r,()=>(cache as {readonly size:unknown}).size);
 if(!Number.isSafeInteger(cacheSize)||cacheSize!==0)throw unclean('Native prepared cache is not empty');
 if(!(bootstrap?.prepared?heldIdle(r):unclaimedIdle(c)))throw unclean('Native activity changed during cache inspection');
 const config=c.config;if(typeof config.typeCast==='function'||config.queryFormat||config.infileStreamFactory||config.isServer||config.multipleStatements)throw unclean('Native callback/protocol profile not verified');
 const cancellation=bootstrap?.cancellation??new AbortController();
 const handoffStream=nativeData(c,'stream') as any;
 const context:MySQLControlContext=bootstrap?.context??Object.freeze({...options.context,signal:cancellation.signal,operationId:options.context?.operationId??'mysql-admission:'+randomUUID()});
 const control:MySQLExecutionControl=bootstrap?.control??new MySQLExecutionControl(()=>{if(r.control===control){r.interrupted=true;r.phase='Quarantined';}});
 r.phase='Handoff';
 r.control=control;r.interrupted=false;r.profileRejected=false;
 let stopObserving=()=>{},closing:Promise<void>|undefined;
 const recovery:MySQLHandoffRecovery=Object.freeze({
  cancel:()=>cancellation.abort(),
  isolated:()=>r.control===control&&r.phase==='Quarantined',
  ownerClose(){
   if(r.closed)return Promise.resolve();
   if(r.control!==control||r.phase!=='Quarantined')return Promise.reject(inUse());
   if(closing)return closing;
   const work=(async()=>{
    const stream=r.closeStream??handoffStream;if(!stream)throw unclean('Admission close has no captured transport');
    terminateCaptured(r,stream);
    if(!r.closed)await new Promise<void>((resolve,reject)=>{
     const done=()=>{if(r.control===control)r.closed=true;clearTimeout(timer);stream.removeListener('close',done);resolve();};
     const timer=setTimeout(()=>{stream.removeListener('close',done);reject(unclean('Admission native close was not observed'));},5000);stream.once('close',done);
     if(r.closed)done();
    });
    if(r.control===control)restore(r);
   })();closing=work;void work.catch(()=>{if(closing===work)closing=undefined;});return work;
  },
 });
 try{
  options.onHandoff?.(c,recovery);
  if(!bootstrap?.prepared)prepareHandoff(r);
  stopObserving=relayMySQLCancellation(options.context?.signal,cancellation);
  return await control.run(context,async()=>{
  const snapshot=await inspect(r);assertClean(snapshot);
  const encoding=await driverCharset(r);
  control.check();
  if(r.control!==control||r.phase!=='Handoff')throw inUse();
  if(snapshot.state.charsetClient!==encoding.charset)throw unclean('Actual server client charset disagrees with the pinned driver packet encoding');
  if(!heldIdle(r))throw unclean('Native activity changed during admission');
  if(sequence>=Number.MAX_SAFE_INTEGER)throw unclean('Native lease generation exhausted');
  r.generation=++sequence;r.ownership=ownership;r.phase='Lease';
  let tail:Promise<unknown>=Promise.resolve(),released=false,releaseComplete=false;
  let releasing:Promise<void>|undefined,nativeClosing:Promise<void>|undefined;
  let cleanupCancellation:AbortController|undefined;
  const temp=new Set<string>(),sessionRestores=new Map<string,unknown>();
  const namedStatements=new Set<string>(),handlers=new Set<string>();
  const admittedState:GateState=r;
  const observeNativeClose=():Promise<void>=>{
   if(r.closed)return Promise.resolve();
   const stream=r.closeStream;
   if(!stream)return Promise.reject(unclean('Captured native close transport is unavailable'));
   return new Promise<void>((resolve,reject)=>{
    const onClose=()=>{if(r!.closeStream===stream)r!.closed=true;clearTimeout(timer);resolve();};
    const timer=setTimeout(()=>{stream.removeListener('close',onClose);reject(codeError('DATABASE_ERROR','NATIVE_CLOSE_NOT_OBSERVABLE'));},5000);
    stream.once('close',onClose);
   });
  };
  const closeOwnedNative=():Promise<void>=>{
   if(nativeClosing)return nativeClosing;
   const work=(async()=>{
    const stream=r.closeStream;if(!stream)throw unclean('Captured native cleanup transport is unavailable');
    if(!r.closed){terminateCaptured(r,stream);await observeNativeClose();}
    if(r.control===control)restore(r);releaseComplete=true;
   })();
   nativeClosing=work;void work.catch(()=>{if(nativeClosing===work)nativeClosing=undefined;});return work;
  };
  const identity=Object.freeze({authority,generation:r.generation,serverUUID:snapshot.state.serverUUID,database:snapshot.state.db,connectionId:snapshot.state.connectionId,authenticatedUser:snapshot.state.authenticatedUser});
  function assertSqlText(text:string):void {
   if(typeof text!=='string')throw unclean('Internal SQL must be text');
   const encoding=packetEncodings[c.config.charsetNumber];
   if(typeof encoding!=='string')throw unclean('Actual driver packet encoding is unavailable');
   const encoded=textCodec.encode(text,encoding);
   if(textCodec.decode(encoded,encoding,0,encoded.length)!==text)throw createError('MAPPING_INVALID','MySQL SQL text cannot be represented by the actual driver encoding');
  }
  function resourceName(name:string):string {
   if(!/^msq_[a-z0-9_]{1,59}$/.test(name))throw unclean('Invalid internal native resource name');return name;
  }
  function identifier(name:string):string {
   if(typeof name!=='string'||!name||name.includes('\0'))throw createError('MAPPING_INVALID','Invalid MySQL physical identifier');
   const quoted='`'+name.replace(/`/g,'``')+'`';assertSqlText(quoted);return quoted;
  }
  async function closeHandler(alias:string):Promise<void> {
   try{await nativeQuery(admittedState,'HANDLER '+resourceName(alias)+' CLOSE');}
   catch(error){if((error as {errno?:number})?.errno!==1109)throw error;}
   handlers.delete(alias);
  }
  async function deallocateNamed(name:string):Promise<void> {
   try{await nativeQuery(admittedState,'DEALLOCATE PREPARE '+resourceName(name));}
   catch(error){if((error as {errno?:number})?.errno!==1243)throw error;}
   namedStatements.delete(name);
  }
  async function withPreparedParser<T>(run:()=>Promise<T>):Promise<T> {
   const [[before]]=await nativeQuery(admittedState,'SELECT @@session.sql_mode AS mode,@@session.character_set_client AS client,@@session.character_set_connection AS connection,@@session.collation_connection AS collation');
   if(typeof before.mode!=='string'||before.mode.split(',').includes('NO_BACKSLASH_ESCAPES')||before.client!==encoding.charset)throw attachFailureEvidence(unclean('Named statement parser profile is not verified'),unusableSqlConnection,true);
   if(before.client==='utf8mb4')return run();
   const packetCharset=c.config.charsetNumber,clientEncoding=c.clientEncoding;
   const utf8=(driver as any).Charsets.UTF8MB4_UNICODE_CI as number;
   if(packetEncodings[utf8]!=='utf8')throw unclean('Pinned UTF8 packet profile is unavailable');
   let result:T|undefined,primary:unknown,failed=false;
   try{
    // SQL PREPARE's text literal is converted to the system charset first.
    // Its second parser, including automatic reprepare, must use UTF8 too.
    await nativeQuery(admittedState,'SET SESSION character_set_client=utf8mb4');
    privileged(admittedState,()=>{c.config.charsetNumber=utf8;c.clientEncoding='utf8';});
    result=await run();
   }catch(error){primary=error;failed=true;}
   let cleanup:unknown,cleanupFailed=false;
   try{
    await nativeQuery(admittedState,'SET SESSION character_set_client='+encoding.charset);
    const [[after]]=await nativeQuery(admittedState,'SELECT @@session.character_set_client AS client,@@session.character_set_connection AS connection,@@session.collation_connection AS collation');
    if(after.client!==before.client||after.connection!==before.connection||after.collation!==before.collation)throw unclean('Named statement parser restoration is unconfirmed');
   }catch(error){cleanup=error;cleanupFailed=true;}
   finally{privileged(admittedState,()=>{c.config.charsetNumber=packetCharset;c.clientEncoding=clientEncoding;});}
   if(cleanupFailed){
    const error=failed?combineCleanupFailure(primary,cleanup,'MySQL named statement and parser restoration failed'):createError('DATABASE_ERROR','MySQL named statement parser restoration failed',undefined,cleanup instanceof Error?cleanup:undefined);
    throw attachFailureEvidence(error,unusableSqlConnection,true);
   }
   if(failed)throw primary;return result as T;
  }
  function admit<T>(fn:()=>Promise<T>):Promise<T>{if(admittedState.phase!=='Lease'||released)return Promise.reject(inUse());const bound=control.bind(fn);const promise=tail.then(()=>{if(admittedState.interrupted||!['Lease','Draining'].includes(admittedState.phase))throw inUse();return bound();});tail=promise.catch(()=>{});return promise;}
  function sqlAdmission(sql:string,values:unknown,layout:SqlBindingLayout|undefined,execute:boolean):Promise<any>{
   if(admittedState.phase!=='Lease'||released)return Promise.reject(inUse());
   if(typeof sql!=='string')return Promise.reject(TypeError('Internal physical SQL plan requires a string'));
   try{
    assertSqlText(sql);
    const snapshot=snapshotSqlBindings(values,layout||{backend:'mysql',style:'positional',slots:[]});
    const bound=snapshot.map(value=>value instanceof Uint8Array?Buffer.from(value):value);
    return admit(()=>{assertSqlText(sql);return execute?nativeExecute(admittedState,sql,bound):nativeQuery(admittedState,sql,bound);});
   }catch(e){return Promise.reject(e);}
  }
  function sessionValue(variable:string,value:unknown):unknown {
   if(variable==='lock_wait_timeout'||variable==='innodb_lock_wait_timeout'){
    if(typeof value==='string'&&/^\d+$/.test(value))value=Number(value);
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw unclean('Invalid internal lock timeout');return value;
   }
   if(variable==='sql_quote_show_create'||variable==='show_gipk_in_create_table_and_information_schema'){
    if(value===0||value==='0'||value===false)return 0;
    if(value===1||value==='1'||value===true)return 1;
    throw unclean('Invalid internal boolean session value');
   }
   return value;
  }
  async function setSession(variable:string,newValue:unknown){if(!['time_zone','sql_mode','transaction_isolation','lock_wait_timeout','innodb_lock_wait_timeout','character_set_results','sql_quote_show_create','show_gipk_in_create_table_and_information_schema'].includes(variable))throw Error('Unsupported internal session mutation');const mapping:Record<string,string>={time_zone:'timeZone',sql_mode:'sqlMode',transaction_isolation:'isolationLevel',lock_wait_timeout:'lockTimeout',innodb_lock_wait_timeout:'innodbLockTimeout',character_set_results:'charsetResults',sql_quote_show_create:'quoteShowCreate',show_gipk_in_create_table_and_information_schema:'showGipk'};if(!sessionRestores.has(variable))sessionRestores.set(variable,sessionValue(variable,snapshot.state[mapping[variable]]));return nativeQuery(r!,`SET SESSION ${variable}=?`,[sessionValue(variable,newValue)]);}
  const lease = Object.freeze<MySQLLease>({identity,get ownership(){return ownership;},get closed(){return r.closed;},
   controlled:(context,action,phase,business)=>released||admittedState.control!==control?Promise.reject(inUse()):control.run(context,action,phase,business),
   controlFailure:(error,context)=>control.failure(error,context),
   ownerClose:action=>{if(releaseComplete||admittedState.control!==control||admittedState.phase!=='Quarantined'||admittedState.ownerEnding)throw inUse();admittedState.ownerEnding=true;try{return unprivileged(admittedState,action);}finally{admittedState.ownerEnding=false;}},
   closeInterrupted:async()=>{
    if(releaseComplete||admittedState.control!==control)throw inUse();
    if(!admittedState.interrupted)return false;
    if(admittedState.phase!=='Quarantined')throw inUse();
    const stream=admittedState.closeStream;if(!stream)throw unclean('Captured native stream is unavailable');
    terminateCaptured(admittedState,stream);
    await observeNativeClose();return true;
   },
   attestLocalPeer:(approval,paths)=>admit(async()=>consumeWindowsLocalPeer(observeWindowsLocalPeer(c.stream,approval,paths),approval)),
   query:(sql,values,layout)=>sqlAdmission(sql,values,layout,false),
   execute:(sql,values,layout)=>sqlAdmission(sql,values,layout,true),
   assertSqlText,
   prepareNamed:(name,text)=>admit(async()=>{
    resourceName(name);assertSqlText(text);
    if(namedStatements.has(name))throw unclean('Internal named statement already exists');
    namedStatements.add(name);
    await withPreparedParser(()=>nativeQuery(admittedState,'PREPARE '+name+' FROM ?',[text]));
   }),
   executeNamed:name=>admit(async()=>{if(!namedStatements.has(resourceName(name)))throw unclean('Named statement does not belong to this lease');return withPreparedParser(()=>nativeQuery(admittedState,'EXECUTE '+name));}),
   deallocateNamed:name=>admit(async()=>{if(!namedStatements.has(resourceName(name)))throw unclean('Named statement does not belong to this lease');await deallocateNamed(name);}),
   openHandler:(database,table,alias)=>admit(async()=>{
    resourceName(alias);if(handlers.has(alias))throw unclean('Internal handler already exists');
    const target=identifier(database)+'.'+identifier(table);handlers.add(alias);
    await nativeQuery(r,'HANDLER '+target+' OPEN AS '+alias);
   }),
   closeHandler:alias=>admit(async()=>{if(!handlers.has(resourceName(alias)))throw unclean('Handler does not belong to this lease');await closeHandler(alias);}),
   setSession:(name,value)=>admit(()=>setSession(name,value)),
   createTemporary:(name,engine='MEMORY')=>admit(async()=>{if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)||!['MEMORY','MyISAM','InnoDB'].includes(engine))throw Error('Invalid internal fixture resource');temp.add(name);return nativeQuery(r,`CREATE TEMPORARY TABLE \`${name}\`(value INT) ENGINE=${engine}`);}),
   release(disposition:'clean'|'quarantine'='clean',cleanupContext?:MySQLControlContext){
    if(releaseComplete)return Promise.resolve();
    if(releasing){
     if(disposition!=='quarantine'||r.phase!=='Draining')return releasing;
     // Isolation can only strengthen a pending clean return. Its old frame
     // remains observed but loses authority before any later native dispatch.
     r.interrupted=true;r.phase='Quarantined';cleanupCancellation?.abort();
    }
    // Successful native end may settle its callback before socket close. A
    // prior cleanup failure still owns this terminal observation on retry.
    if(r.closed){restore(r);releaseComplete=true;return Promise.resolve();}
    const terminalClosePending=released&&r.phase==='Host'&&c._closing;
    if(r.phase!=='Lease'&&r.phase!=='Quarantined'&&!terminalClosePending)return Promise.reject(inUse());
    // Quarantine never waits behind an unacknowledged native command. The
    // borrowed owner retains the socket and must explicitly close it later.
    if(disposition==='quarantine'||r.interrupted){
     released=true;r.phase='Quarantined';
     if(ownership==='borrowed')return Promise.resolve();
     const work=closeOwnedNative();
     releasing=work;void work.catch(()=>{if(releasing===work)releasing=undefined;});return work;
    }
    released=true;r.phase='Draining';
    const cancellation=new AbortController();cleanupCancellation=cancellation;
    const returnContext:MySQLControlContext=Object.freeze({...cleanupContext,operationId:cleanupContext?.operationId??'mysql-native-return:'+randomUUID(),signal:cancellation.signal});
    const stopObserving=relayMySQLCancellation(cleanupContext?.signal,cancellation);
    const drain=async()=>{
     await tail;
     control.check();
     try{
      if(c._closing||c.stream.destroyed)await observeNativeClose();
     }catch(error){if(!releaseComplete&&r.control===control)r.phase='Quarantined';throw error;}
     // A caller may explicitly close an isolated borrowed handle. Never reuse it.
     if(r.closed){restore(r);releaseComplete=true;return;}
     let ending=false;
     const endOwned=async()=>{ending=true;await new Promise<void>((resolve,reject)=>privileged(r,()=>originals.end.call(c,(error:any)=>error?reject(error):resolve())));await observeNativeClose();};
     try{
     for(const alias of [...handlers])await closeHandler(alias);
     for(const name of [...namedStatements])await deallocateNamed(name);
     for(const name of temp)await nativeQuery(r,`DROP TEMPORARY TABLE IF EXISTS \`${name}\``);temp.clear();
     privileged(r,()=>r.connection._statements.clear());
     for(const statement of [...r.statements])privileged(r,()=>statement.close());r.statements.clear();
     await nativeQuery(r,'DO 0');
     for(const [name,prior]of sessionRestores)await nativeQuery(r,`SET SESSION ${name}=?`,[prior]);
     const final=await inspect(r);assertClean(final);
     const stableState=(state:Record<string,unknown>)=>Object.fromEntries(Object.entries(state).filter(([key])=>key!=='initConnect'));
     if(JSON.stringify(stableState(final.state))!==JSON.stringify(stableState(snapshot.state)))throw unclean('Borrowed session parameters differ from handoff baseline');
     if(!heldIdle(r))throw unclean('Native queue is not empty after final cleanup');
      if(ownership==='owned')await endOwned();
      control.check();
      restore(r,()=>{control.check();if(r.control!==control||r.phase!=='Draining'||r.interrupted)throw inUse();});releaseComplete=true;
     }catch(error){
      if(!releaseComplete&&r.control===control)r.phase='Quarantined';
      // Keep a failed end retryable. A final-clean failure still makes one
      // best-effort owned close, preserving both failures without mutating them.
      if(ownership==='owned'&&!ending&&!cleanupContext&&!r.interrupted){
       try{await endOwned();restore(r);}
       catch(cleanup){throw combineCleanupFailure(error,cleanup,'MySQL final cleanup and owned close failed');}
      }
      throw error;
     }
    };
    const controlled=control.runCleanup(returnContext,drain);
    const work=controlled.catch(error=>{
     if(!releaseComplete&&r.control===control){if(control.failure(error,returnContext))r.interrupted=true;r.phase='Quarantined';}
     const failure=error instanceof Error?attachFailureEvidence(error,unusableSqlConnection,true):error;
     if(ownership==='owned'&&!releaseComplete&&r.control===control){
      throw withMySQLCleanupSettlement(failure,closeOwnedNative());
     }
     throw failure;
    }).finally(stopObserving);
    releasing=work;
    void work.then(()=>{if(!releaseComplete&&releasing===work)releasing=undefined;},()=>{if(releasing===work)releasing=undefined;});
    return work;
   }
  });
  ownershipCommitters.set(lease, {
   assert(){
    const stream=nativeData(c,'stream'),handle=r.transportHandle;
    if(r.closed||stream===r.closeStream&&handle?.value&&nativeData(stream,handle.key)!==handle.value)throw createError('CONNECTION_CLOSED','MySQL native transport closed before source publication');
    if(r.phase!=='Lease'||released||r.generation!==identity.generation||!heldIdle(r))throw inUse();
   },
   commit(){ownership='owned';r.ownership='owned';},
  });
  if(bootstrap)bootstrap.issued=lease;return lease;
  },'validate');
 }catch(e:any){
  const proof=control.failure(e,context);
  let failure:unknown=e;
  if(r.control===control&&r.phase==='Handoff'){
   try{if(!proof?.unusable&&(r.closeStream?heldIdle(r):unclaimedIdle(c)))restore(r);else{r.interrupted=true;r.phase='Quarantined';}}
   catch(cleanup){r.interrupted=true;r.phase='Quarantined';failure=attachFailureEvidence(combineCleanupFailure(e,cleanup,'MySQL admission and native restoration failed'),unusableSqlConnection,true);}
  }
  if(proof||e?.code==='CONNECTION_FAILED'||e?.code==='CONNECTION_IN_USE')throw failure;
  throw Object.assign(unclean('UNVERIFIED: actual native/server inspection failed'),{cause:failure});
 }finally{stopObserving();}
}
/** Records the actual newly-owned native handle before the first await. */
function createOwnedEndpoint(config:ConnectionOptions):Connection {
 const ssl=config.ssl;
 // Verify every owned TLS handshake against the configured host before mysql2
 // sends credentials. The pinned driver's IP path omits its manual host check.
 const verify=ssl&&typeof ssl==='object'&&ssl.verifyIdentity===true;
 const native=driver.createConnection(verify?{...config,ssl:{...ssl}}:config);
 if(!verify)return native;
 const host=config.host??'localhost';
 const before=Object.getOwnPropertyDescriptor(native,'startTLS');
 Object.defineProperty(native,'startTLS',{configurable:true,value:(done:(error?:Error)=>void)=>{
  originals.startTLS.call(native,(error?:Error)=>{
   if(before)Object.defineProperty(native,'startTLS',before);
   else Reflect.deleteProperty(native,'startTLS');
   let verified=false;
   if(!error)try{
    const stream=nativeData(native,'stream') as TLSSocket;
    verified=stream.encrypted&&stream.authorized&&!checkServerIdentity(host,stream.getPeerCertificate(true));
   }catch{/* The driver certificate and any native error remain private. */}
   done(verified?undefined:new Error('MySQL TLS endpoint identity could not be verified'));
  });
 }});
 return native;
}

export function startOwned(config:ConnectionOptions,input?:MySQLControlContext){
 const initialFailure=input?.signal?.aborted?createError('OPERATION_CANCELLED','MySQL opening was cancelled before native creation'):
  input?.deadlineMs!==undefined&&input.deadlineMs<=Date.now()?createError('QUERY_TIMEOUT','MySQL opening deadline expired before native creation'):undefined;
 if(initialFailure){initialFailure.context={backend:'mysql',phase:'validate',outcome:'not-started',operationId:input!.operationId,...(input?.transactionId===undefined?{}:{transactionId:input.transactionId})};throw initialFailure;}
 loadPinnedDriver();
 const native=createOwnedEndpoint(config),connection=native.promise();
 const r=records.get(native)!;pinNativeStream(r);
 const cancellation=new AbortController(),context:MySQLControlContext=Object.freeze({...input,signal:cancellation.signal,
  operationId:input?.operationId??'mysql-owned-opening:'+randomUUID(),deadlineMs:input?.deadlineMs??Date.now()+(config.connectTimeout??10000)});
 const control=new MySQLExecutionControl(()=>{if(r.control===control){r.interrupted=true;r.phase='Quarantined';}});r.control=control;
 const token=Object.freeze({}),bootstrap:OwnedBootstrap={native,context,cancellation,control,prepared:false};bootstraps.set(token,bootstrap);
 let closing:Promise<void>|undefined;
 const close=():Promise<void>=>{
  if(closing)return closing;
  const work=(async()=>{
   if(bootstrap.issued){await bootstrap.issued.release('quarantine');return;}
   if(!r.closed){
    pinNativeStream(r);const stream=r.closeStream;
    terminateCaptured(r,stream);
    if(!r.closed)await new Promise<void>((resolve,reject)=>{
     const done=()=>{if(r.closeStream===stream)r.closed=true;clearTimeout(timer);stream.removeListener('close',done);resolve();};
     const timer=setTimeout(()=>{stream.removeListener('close',done);reject(unclean('Owned opening native close was not observed'));},5000);stream.once('close',done);if(r.closed)done();
    });
   }
   if(r.control===control)restore(r);
  })();closing=work;void work.catch(()=>{if(closing===work)closing=undefined;});return work;
 };
 const stopObserving=relayMySQLCancellation(input?.signal,cancellation);
 const working=control.run(context,async()=>{
  await control.dispatch('CONNECT',()=>connection.connect());
  control.check();
  inspectShape(native);r.phase='Handoff';
  const handshake=privileged(r,()=>r.connection._command);if(handshake?.constructor.name==='ClientHandshake')r.authorized.add(handshake);
  prepareHandoff(r);bootstrap.prepared=true;
  await nativeQuery(r,'DO 0');
  await control.dispatch('COM_RESET_CONNECTION',()=>new Promise<void>((resolve,reject)=>privileged(r,()=>originals.reset.call(native,(error:any)=>error?reject(error):resolve()))));
  // COM_RESET_CONNECTION restores server global charset defaults, while the
  // driver keeps its configured packet encoding. Repair only SDK-owned setup;
  // injected handles must present an already consistent, observed baseline.
  const encoding=await driverCharset(r);
  await nativeQuery(r,'SET NAMES '+encoding.charset+' COLLATE '+encoding.collation);
  return {connection,lease:await claim(connection,'owned',{bootstrap:token})};
 },'validate');
 const settled=working.catch(primary=>{throw withMySQLCleanupSettlement(primary,close());}).finally(stopObserving);
 void settled.catch(()=>{});
 return {native,settled,cancel:()=>cancellation.abort(),close};
}
export async function endpoint(config:ConnectionOptions){return startOwned(config).settled;}

export function openRawCandidate(config:ConnectionOptions,input:MySQLControlContext){
 loadPinnedDriver();
 const native=createOwnedEndpoint(config);
 const connection=native.promise();
 const state=records.get(native)!;
 state.rawOwned=true;
 const scope={valid:true};
 const exposed=Object.getOwnPropertyDescriptor(connection,'connection')!;
 let publicDispatch:()=>boolean,callbackDispatch:()=>boolean,connectionConfig:()=>boolean,transportDispatch:()=>boolean;
 const connectionPrototype=Object.getPrototypeOf(native);
 const transports=new Map<any,()=>void>();
 const capture=()=>{
  const stream=nativeData(native,'stream') as any;
  if(!transports.has(stream))transports.set(stream,stream.destroy.bind(stream));
  return stream;
 };
 let active=capture(),closed=false,closing:Promise<void>|undefined;
 const ignore=()=>{};native.on('error',ignore);connection.on('error',ignore);
 const close=():Promise<void>=>{
  if(closing)return closing;
  closed=true;
  const task=(async()=>{
   const targets=[...transports];
   // Until the handle is published TLS negotiation can replace the stream.
   if(!state.rawScope){capture();for(const entry of transports)if(!targets.some(([stream])=>stream===entry[0]))targets.push(entry);}
   const results=await Promise.allSettled(targets.map(([stream,destroy])=>new Promise<void>((resolve,reject)=>{
    if(stream.closed){resolve();return;}
    const end=()=>{clearTimeout(timer);stream.removeListener('close',end);resolve();};
    const timer=setTimeout(()=>{stream.removeListener('close',end);reject(unclean('Raw MySQL native close was not observed'));},1000);
    stream.once('close',end);
    try{destroy();}catch(error){clearTimeout(timer);stream.removeListener('close',end);reject(error);}
   })));
   const failures=results.filter((result):result is PromiseRejectedResult=>result.status==='rejected').map(result=>result.reason);
   if(failures.length===1)throw failures[0];if(failures.length)throw new AggregateError(failures,'MySQL raw transports did not close');
  })();
  closing=task;void task.catch(()=>{if(closing===task)closing=undefined;});return task;
 };
 const cancel=()=>{void close().catch(()=>{});};
 const stop=observeSqlCancellation(input.signal,cancel);
 if(input.signal?.aborted)cancel();
 const ready=connection.connect().then(()=>{
  active=capture();
  if(closed||input.signal?.aborted||input.deadlineMs!==undefined&&input.deadlineMs<=Date.now())throw createError('CONNECTION_CLOSED','MySQL raw connection was not reserved before closure');
 });
 void ready.catch(()=>{});
 const clean=async()=>assertClean(await inspect(state));
 const clearCredential=(record:object,key:string)=>{
  const field=Object.getOwnPropertyDescriptor(record,key);
  if(field&&'value'in field)Object.defineProperty(record,key,{...field,value:undefined,enumerable:false});
 };
 const finish=()=>{
  Object.defineProperty(connection,'connection',{...exposed,enumerable:false,writable:false,configurable:false});
  const current=native.config;
  const security=nativeData(current,'ssl');
  if(security&&typeof security==='object')for(const field of ['key','cert','ca','passphrase','pfx'])clearCredential(security,field);
  for(const field of ['password','password1','password2','password3','passwordSha1'])clearCredential(current,field);
  publicDispatch=watchNativeDispatch(connection);
  callbackDispatch=watchNativeDispatch(native);
  const unchangedConfig=ownProfile(current);
  connectionConfig=()=>nativeData(native,'config')===current&&unchangedConfig();
  const unchangedStream=watchNativeDispatch(active);
  const socketHandle=nativeTransportHandle(active);
  const handle=socketHandle.value;
  const unchangedHandle=handle&&typeof handle==='object'?watchNativeDispatch(handle):undefined;
  transportDispatch=()=>!!unchangedHandle&&unchangedStream()
   &&nativeData(active,socketHandle.key)===socketHandle.value&&unchangedHandle();
  state.rawScope=scope;stop();
 };
 return {connection,ready,clean,finish,
  cancel:()=>{stop();return close();},
  live:()=>{
   if(closed||state.rawScope!==scope||!scope.valid||active.destroyed||active.closed)return false;
   try{return nativeData(connection,'connection')===native&&Object.getPrototypeOf(connection)===PromiseConnection.prototype
    && Object.getPrototypeOf(native)===connectionPrototype
    && publicDispatch()&&callbackDispatch()&&connectionConfig()
    && transportDispatch()
    && nativeData(native,'stream')===active&&unclaimedIdle(native)
    && state.connection.addCommand===addCommandHook&&state.connection.handlePacket===packetHook;}
   catch{return false;}
  }};
}
export const profile='mysql2-3.24.6-observed-reset-baseline';
export function diagnostics(value:unknown){loadPinnedDriver();const r=records.get(unwrap(value));return r?{phase:r.phase,born:r.born,resetProven:r.resetProven,hostSafe:r.hostSafe,commandSequence:r.commandSequence,lastUnsafeSequence:r.lastUnsafeSequence,historyEntries:0}:null;}
