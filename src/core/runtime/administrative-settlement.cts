import type {AdministrativeSettlementHooks,AdministrativeSettlementLease,AdministrativeSettlementProcess,AdministrativeSettlementReservation} from '../../types/internal/administrative-settlement';

interface Slot{
    readonly kind:'owner';readonly target:string;hooks?:AdministrativeSettlementHooks;bodyEnded:boolean;stopped:boolean;
    binding?:{readonly key:string;readonly installationId:string;readonly process:AdministrativeSettlementProcess};
}
interface RetryClaim{readonly kind:'retry';readonly previous:Slot}
const targets=new Map<string,Slot|RetryClaim>();
const leases=new WeakMap<AdministrativeSettlementLease,Slot>();
const proofs=new Map<string,{readonly stopped:true}|{readonly stopped:false;readonly owner:Slot}>();
function slotFor(lease:AdministrativeSettlementLease,target:string):Slot|undefined{
    const slot=leases.get(lease);return slot?.target===target?slot:undefined;
}
function stop(slot:Slot):boolean{
    if(slot.stopped)return true;
    const hooks=slot.hooks;if(!slot.bodyEnded||!hooks||hooks.pendingIO()!==0||!hooks.ownerClosed())return false;
    slot.stopped=true;
    if(slot.binding){const current=proofs.get(slot.binding.key);if(current&&!current.stopped&&current.owner===slot)proofs.set(slot.binding.key,Object.freeze({stopped:true}));}
    if(targets.get(slot.target)===slot)targets.delete(slot.target);
    // Completed proofs do not retain an administrative connection or callbacks.
    slot.hooks=undefined;return true;
}
function allocate(target:string,hooks:AdministrativeSettlementHooks):AdministrativeSettlementReservation{
    hooks.current();const slot:Slot={kind:'owner',target,hooks,bodyEnded:false,stopped:false};
    const lease:AdministrativeSettlementLease=Object.freeze({kind:'administrative-settlement/1'});leases.set(lease,slot);targets.set(target,slot);
    try{hooks.attached(lease);}catch(error){leases.delete(lease);if(targets.get(target)===slot)targets.delete(target);throw error;}
    return Object.freeze({status:'reserved',lease});
}
/** The claim is installed before invoking cleanup or yielding. A cancellation
 * invalidates only the new lease; the original cleanup keeps its real owner. */
async function reserveTarget(target:string,hooks:AdministrativeSettlementHooks):Promise<AdministrativeSettlementReservation>{
    hooks.current();const old=targets.get(target);
    if(!old)return allocate(target,hooks);
    if(old.kind==='retry')return{status:'busy'};
    const previous=old.hooks;
    if(!old.bodyEnded||!previous||previous.pendingIO()!==0||previous.cleanupPending())return{status:'busy'};
    const claim:RetryClaim=Object.freeze({kind:'retry',previous:old});targets.set(target,claim);
    let failure:{readonly error:unknown}|undefined;
    try{await previous.cleanup();}catch(error){failure={error};}
    if(targets.get(target)!==claim)return{status:'conflict'};
    if(!stop(old)){targets.set(target,old);return failure?{status:'cleanup-failed',error:failure.error}:{status:'busy'};}
    if(failure){targets.delete(target);return{status:'cleanup-failed',error:failure.error};}
    try{hooks.current();}catch(error){if(targets.get(target)===claim)targets.delete(target);throw error;}
    if(targets.get(target)!==claim)return{status:'conflict'};
    targets.delete(target);return allocate(target,hooks);
}
function bindAttempt(lease:AdministrativeSettlementLease,target:string,installationId:string,identity:AdministrativeSettlementProcess):boolean{
    const slot=slotFor(lease,target);
    if(!slot||slot.stopped||slot.bodyEnded||identity.pid!==process.pid||!Number.isInteger(identity.pid)||typeof identity.created!=='string'||!identity.created||typeof installationId!=='string'||!installationId)return false;
    const key=JSON.stringify([installationId,target,identity.pid,identity.created]);
    if(slot.binding)return slot.binding.key===key;
    slot.binding=Object.freeze({key,installationId,process:Object.freeze({...identity})});proofs.set(key,{stopped:false,owner:slot});return true;
}
function endBody(lease:AdministrativeSettlementLease,target:string):boolean{const slot=slotFor(lease,target);if(!slot)return false;slot.bodyEnded=true;return true;}
function stopped(lease:AdministrativeSettlementLease,target:string):boolean{const slot=slotFor(lease,target);return!!slot&&stop(slot);}
function attemptStopped(installationId:string,target:string,identity:AdministrativeSettlementProcess):boolean{return proofs.get(JSON.stringify([installationId,target,identity.pid,identity.created]))?.stopped===true;}

// Both published formats externalize this exact private CJS asset. No Root,
// SourceBinding, business unit, or approval registry is admitted to this module.
export=Object.freeze({reserveTarget,bindAttempt,endBody,stopped,attemptStopped});
