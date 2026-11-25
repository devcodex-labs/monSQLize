import type {NativeClient,PgResult,QueryOutput,TransactionStatus} from './driver-protocol';

interface ReadyReceipt{readonly client:NativeClient;readonly text:string;readonly state:TransactionStatus;readonly command:string|null}
const receipts=new WeakMap<PgResult,ReadyReceipt>();
interface ReadyFailure extends ReadyReceipt{readonly nativeCode?:string}
const failures=new WeakMap<object,ReadyFailure>();
/** Issued only after this reserved query received ReadyForQuery successfully.
 * Current connection health may subsequently change without undoing that fact. */
export function issuePostgreSQLReadyReceipt(client:NativeClient,text:string,output:QueryOutput,state:TransactionStatus):void{
    for(const result of Array.isArray(output)?output:[output])receipts.set(result,Object.freeze({client,text,state,command:result.command}));
}
export function consumePostgreSQLReadyReceipt(client:NativeClient,text:string,result:PgResult):TransactionStatus|undefined{
    const receipt=receipts.get(result);if(!receipt||receipt.client!==client||receipt.text!==text||receipt.command!==result.command)return undefined;
    receipts.delete(result);return receipt.state;
}
export function issuePostgreSQLReadyFailure(client:NativeClient,text:string,error:unknown,state:TransactionStatus,command:string|null,nativeCode?:string):void{
    if(error&&typeof error==='object')failures.set(error,Object.freeze({client,text,state,command,nativeCode}));
}
export function consumePostgreSQLReadyFailure(client:NativeClient,text:string,error:unknown):Readonly<{state:TransactionStatus;command:string|null;nativeCode?:string}>|undefined{
    if(!error||typeof error!=='object')return undefined;const receipt=failures.get(error);if(!receipt||receipt.client!==client||receipt.text!==text)return undefined;
    failures.delete(error);return receipt;
}
export function forwardPostgreSQLReadyFailure(client:NativeClient,text:string,from:unknown,to:Error):void{
    const receipt=consumePostgreSQLReadyFailure(client,text,from);if(receipt)issuePostgreSQLReadyFailure(client,text,to,receipt.state,receipt.command,receipt.nativeCode);
}
export function forwardPostgreSQLReadyResult(client:NativeClient,text:string,output:QueryOutput,error:Error):void{
    if(Array.isArray(output))return;const receipt=receipts.get(output);if(!receipt||receipt.client!==client||receipt.text!==text||receipt.command!==output.command)return;
    receipts.delete(output);issuePostgreSQLReadyFailure(client,text,error,receipt.state,receipt.command);
}
