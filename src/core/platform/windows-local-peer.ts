import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { types } from 'node:util';
import { open as openFile,realpath as realpathFile,stat as statFile } from 'node:fs/promises';
import type { AdministrativeControl } from '../runtime/administration-input';
import { combineCleanupFailure } from '../errors/cleanup';
import { createError } from '../errors';

interface FileIdentity { readonly path: string; readonly dev: string; readonly ino: string; readonly size: string }
export interface WindowsLocalApprovalRecord {
    readonly version: 1;
    readonly directory: FileIdentity;
    readonly executable: FileIdentity & { readonly sha256: string };
}
export interface WindowsLocalInstallationApproval { readonly profile: 'windows-local-process-v1' }
export interface WindowsLocalPeerReceipt { readonly kind: 'windows-local-peer' }
export interface WindowsServerPaths {
    readonly dataDirectory: string;
    readonly pidFile: string;
    readonly pidFileFormat?: 'single-pid' | 'postgresql-postmaster-v1';
    readonly deadlineMs?: number;
}
interface SocketTuple { readonly localAddress: string; readonly localPort: number; readonly remoteAddress: string; readonly remotePort: number }
interface PeerData {
    readonly socket: Socket;
    readonly handle: unknown;
    readonly approval: WindowsLocalInstallationApproval;
    readonly tuple: SocketTuple;
    readonly serverPid: number;
    readonly processCreation: string;
    consumed: boolean;
}
const approvals = new WeakMap<WindowsLocalInstallationApproval, WindowsLocalApprovalRecord>();
const peers = new WeakMap<WindowsLocalPeerReceipt, PeerData>();
const nativeAddress = Socket.prototype.address;
const remoteAddress = Object.getOwnPropertyDescriptor(Socket.prototype, 'remoteAddress')!.get!;
const remotePort = Object.getOwnPropertyDescriptor(Socket.prototype, 'remotePort')!.get!;
const nativeHandleGetter = Object.getOwnPropertyDescriptor(Socket.prototype, '_handle')?.get;

function nativeHandle(socket: Socket): unknown {
    if (!nativeHandleGetter) fail('NODE_SOCKET_PROFILE_UNSUPPORTED');
    return nativeHandleGetter.call(socket);
}

function fail(reason: string, cause?: Error): never {
    throw createError('CONNECTION_FAILED', 'Windows local peer evidence is unavailable', { reason }, cause);
}

function identity(file: string, directory: boolean): FileIdentity {
    try {
        const path = realpathSync(file);
        const actual = statSync(path, { bigint: true });
        if (directory ? !actual.isDirectory() : !actual.isFile()) fail('LOCAL_FILE_KIND');
        if (actual.dev <= 0n || actual.ino <= 0n) fail('LOCAL_FILE_IDENTITY_UNAVAILABLE');
        return Object.freeze({ path, dev: actual.dev.toString(), ino: actual.ino.toString(), size: actual.size.toString() });
    } catch (cause) {
        if (cause instanceof Error && Object.getOwnPropertyDescriptor(cause, 'code')?.value === 'CONNECTION_FAILED') throw cause;
        return fail('LOCAL_FILE_OBSERVATION_FAILED', cause instanceof Error ? cause : undefined);
    }
}

function sameFile(left: FileIdentity, right: FileIdentity, includeSize: boolean): boolean {
    return left.dev === right.dev && left.ino === right.ino && (!includeSize || left.size === right.size);
}

function executableIdentity(file: string,deadlineMs?:number): FileIdentity & { readonly sha256: string } {
    const current=()=>{if(deadlineMs!==undefined&&Date.now()>=deadlineMs)throw createError('QUERY_TIMEOUT','Windows executable observation deadline expired');};current();
    const before = identity(file, false);
    const hash = createHash('sha256');
    const descriptor = openSync(before.path, 'r');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    try {
        const opened = fstatSync(descriptor, { bigint: true });
        if (!opened.isFile() || opened.dev.toString() !== before.dev || opened.ino.toString() !== before.ino
            || opened.size.toString() !== before.size) fail('EXECUTABLE_OPENED_FILE_CHANGED');
        for (;;) {
            current();
            const bytes = readSync(descriptor, buffer, 0, buffer.length, null);
            current();
            if (!bytes) break;
            hash.update(buffer.subarray(0, bytes));
        }
        const final = fstatSync(descriptor, { bigint: true });
        if (final.dev !== opened.dev || final.ino !== opened.ino || final.size !== opened.size
            || final.mtimeNs !== opened.mtimeNs || final.ctimeNs !== opened.ctimeNs) fail('EXECUTABLE_HANDLE_CHANGED_DURING_READ');
    } finally { closeSync(descriptor); }
    const sha256 = hash.digest('hex');
    const after = identity(file, false);
    if (!sameFile(before, after, true)) fail('EXECUTABLE_CHANGED_DURING_READ');
    return Object.freeze({ ...after, sha256 });
}

/** Explicit internal installer action; this is not a public connection option. */
export function approveWindowsLocalInstallation(dataDirectory: string, executable: string): WindowsLocalInstallationApproval {
    if (process.platform !== 'win32') fail('WINDOWS_PROFILE_REQUIRED');
    const record = Object.freeze({ version: 1 as const, directory: identity(dataDirectory, true), executable: executableIdentity(executable) });
    const receipt: WindowsLocalInstallationApproval = Object.freeze({ profile: 'windows-local-process-v1' });
    approvals.set(receipt, record);
    return receipt;
}

export function windowsLocalApprovalRecord(receipt: WindowsLocalInstallationApproval): WindowsLocalApprovalRecord {
    const record = approvals.get(receipt);
    if (!record) fail('APPROVAL_PROVENANCE');
    return record;
}

/** Only approved installation-manifest loading may call this internal route. */
export function reopenWindowsLocalApproval(value: unknown): WindowsLocalInstallationApproval {
    if (!value || typeof value !== 'object' || types.isProxy(value)) fail('APPROVAL_RECORD_SHAPE');
    const record = value as WindowsLocalApprovalRecord;
    if (record.version !== 1 || !record.directory || !record.executable
        || typeof record.directory.path !== 'string' || typeof record.executable.path !== 'string'
        || typeof record.executable.sha256 !== 'string') fail('APPROVAL_RECORD_SHAPE');
    const fresh = approveWindowsLocalInstallation(record.directory.path, record.executable.path);
    const actual = windowsLocalApprovalRecord(fresh);
    if (!sameFile(record.directory, actual.directory, false) || !sameFile(record.executable, actual.executable, true)
        || record.executable.sha256 !== actual.executable.sha256) fail('APPROVAL_FILE_IDENTITY_CHANGED');
    return fresh;
}

/** Explicit bootstrap re-observes potentially large executable files through
 * cancellable chunked IO. No receipt is issued after the publication token ends. */
export async function reopenWindowsLocalApprovalAsync(value:unknown,control:AdministrativeControl,approvedDataDirectory?:string):Promise<WindowsLocalInstallationApproval>{
    return observeWindowsApprovalAsync(value,control,approvedDataDirectory,false);
}
export async function approveWindowsLocalInstallationAsync(dataDirectory:string,executable:string,control:AdministrativeControl):Promise<WindowsLocalInstallationApproval>{
    return observeWindowsApprovalAsync({version:1,directory:{path:dataDirectory},executable:{path:executable,sha256:''}},control,dataDirectory,true);
}
async function observeWindowsApprovalAsync(value:unknown,control:AdministrativeControl,approvedDataDirectory:string|undefined,initial:boolean):Promise<WindowsLocalInstallationApproval>{
    if(process.platform!=='win32')fail('WINDOWS_PROFILE_REQUIRED');
    if(!value||typeof value!=='object'||types.isProxy(value))fail('APPROVAL_RECORD_SHAPE');
    const expected=value as WindowsLocalApprovalRecord;
    if(expected.version!==1||!expected.directory||!expected.executable||typeof expected.directory.path!=='string'||typeof expected.executable.path!=='string'
        ||typeof expected.executable.sha256!=='string'||!initial&&!/^[a-f0-9]{64}$/.test(expected.executable.sha256))fail('APPROVAL_RECORD_SHAPE');
    const observe=async(path:string,directory:boolean):Promise<FileIdentity>=>{
        control.check();const resolved=await realpathFile(path);control.check();const actual=await statFile(resolved,{bigint:true});control.check();
        if((directory?!actual.isDirectory():!actual.isFile())||actual.dev<=0n||actual.ino<=0n)fail('LOCAL_FILE_IDENTITY_UNAVAILABLE');
        return Object.freeze({path:resolved,dev:String(actual.dev),ino:String(actual.ino),size:String(actual.size)});
    };
    const operation=(async()=>{
        const directory=await observe(expected.directory.path,true),before=await observe(expected.executable.path,false);
        if(approvedDataDirectory!==undefined&&!sameFile(directory,await observe(approvedDataDirectory,true),false))fail('APPROVAL_FILE_IDENTITY_CHANGED');
        if(!initial&&(!sameFile(expected.directory,directory,false)||!sameFile(expected.executable,before,true)))fail('APPROVAL_FILE_IDENTITY_CHANGED');
        const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(65536);control.check();const handle=await openFile(before.path,'r');
        let failure:unknown;let sha256='';
        try{
            control.check();const opened=await handle.stat({bigint:true});
            if(!opened.isFile()||String(opened.dev)!==before.dev||String(opened.ino)!==before.ino||String(opened.size)!==before.size)fail('EXECUTABLE_OPENED_FILE_CHANGED');
            let position=0;
            for(;;){control.check();const {bytesRead}=await handle.read(buffer,0,buffer.length,position);control.check();if(!bytesRead)break;position+=bytesRead;if(BigInt(position)>opened.size)fail('EXECUTABLE_CHANGED_DURING_READ');hash.update(buffer.subarray(0,bytesRead));}
            const final=await handle.stat({bigint:true});control.check();
            if(BigInt(position)!==opened.size||final.dev!==opened.dev||final.ino!==opened.ino||final.size!==opened.size||final.mtimeNs!==opened.mtimeNs||final.ctimeNs!==opened.ctimeNs)fail('EXECUTABLE_HANDLE_CHANGED_DURING_READ');
            sha256=hash.digest('hex');
        }catch(error){failure=error;}
        try{await handle.close();}catch(cleanup){failure=failure?combineCleanupFailure(failure,cleanup,'Executable approval read and handle cleanup failed'):cleanup;}
        if(failure)throw failure;
        const after=await observe(expected.executable.path,false);
        if(!sameFile(before,after,true)||!initial&&sha256!==expected.executable.sha256)fail('APPROVAL_FILE_IDENTITY_CHANGED');
        control.check();const record:WindowsLocalApprovalRecord=Object.freeze({version:1,directory,executable:Object.freeze({...after,sha256})});
        const receipt:WindowsLocalInstallationApproval=Object.freeze({profile:'windows-local-process-v1'});approvals.set(receipt,record);return receipt;
    })();
    return control.wait(operation);
}

function socketTuple(socket: Socket): SocketTuple {
    if (types.isProxy(socket) || !(socket instanceof Socket) || socket.destroyed
        || Object.prototype.hasOwnProperty.call(socket, '_getpeername') || Object.prototype.hasOwnProperty.call(socket, 'address')) fail('DIRECT_NODE_SOCKET_REQUIRED');
    if (!nativeHandle(socket)) fail('ACTUAL_SOCKET_HANDLE_REQUIRED');
    const local = nativeAddress.call(socket);
    const address: unknown = remoteAddress.call(socket);
    const port: unknown = remotePort.call(socket);
    if (typeof local === 'string' || !local || !('port' in local) || !('address' in local)
        || typeof local.address !== 'string' || typeof address !== 'string' || typeof port !== 'number'
        || !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(local.port) || local.port < 1) fail('ACTUAL_TCP_TUPLE_UNAVAILABLE');
    return Object.freeze({ localAddress: local.address, localPort: local.port, remoteAddress: address, remotePort: port });
}

// All input is data on stdin. The OS program is fixed and never interpolates it.
const osProgram = String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
$i=ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
function Normalize-Address([string]$value) {
  $address=[System.Net.IPAddress]::Parse($value)
  if($address.IsIPv4MappedToIPv6){$address=$address.MapToIPv4()}
  return $address.ToString()
}
function Snapshot {
  $connections=@(Get-NetTCPConnection -LocalPort @([uint16]$i.localPort,[uint16]$i.remotePort) -ErrorAction Stop)
  $local=Normalize-Address $i.localAddress
  $remote=Normalize-Address $i.remoteAddress
  $client=@($connections|Where-Object { $_.State -eq 'Established' -and $_.LocalPort -eq $i.localPort -and $_.RemotePort -eq $i.remotePort -and (Normalize-Address $_.LocalAddress) -eq $local -and (Normalize-Address $_.RemoteAddress) -eq $remote -and $_.OwningProcess -eq $i.clientPid })
  $server=@($connections|Where-Object { $_.State -eq 'Established' -and $_.LocalPort -eq $i.remotePort -and $_.RemotePort -eq $i.localPort -and (Normalize-Address $_.LocalAddress) -eq $remote -and (Normalize-Address $_.RemoteAddress) -eq $local -and $_.OwningProcess -eq $i.serverPid })
  $listener=@($connections|Where-Object { $_.State -eq 'Listen' -and $_.LocalPort -eq $i.remotePort -and $_.OwningProcess -eq $i.serverPid -and ((Normalize-Address $_.LocalAddress) -eq $remote -or $_.LocalAddress -eq '0.0.0.0' -or $_.LocalAddress -eq '::') })
  if($client.Count -ne 1 -or $server.Count -ne 1 -or $listener.Count -lt 1){throw 'LOCAL_TCP_OWNER_MISMATCH'}
  $process=Get-CimInstance Win32_Process -Filter ('ProcessId='+[uint32]$i.serverPid) -ErrorAction Stop
  if(!$process -or !$process.ExecutablePath -or !$process.CreationDate){throw 'LOCAL_PROCESS_IDENTITY_UNAVAILABLE'}
  return @{pid=[uint32]$process.ProcessId;executable=[string]$process.ExecutablePath;created=$process.CreationDate.ToUniversalTime().ToString('o')}
}
$before=Snapshot
$after=Snapshot
if($before.pid -ne $after.pid -or $before.created -ne $after.created -or $before.executable -ne $after.executable){throw 'LOCAL_PROCESS_CHANGED'}
$after|ConvertTo-Json -Compress
`;

/** Real socket and independent Windows kernel observations produce the receipt. */
export function observeWindowsLocalPeer(socket: Socket, approval: WindowsLocalInstallationApproval,
    paths: WindowsServerPaths): WindowsLocalPeerReceipt {
    if (process.platform !== 'win32') fail('WINDOWS_PROFILE_REQUIRED');
    if(paths.deadlineMs!==undefined&&(!Number.isFinite(paths.deadlineMs)||Date.now()>=paths.deadlineMs))throw createError('QUERY_TIMEOUT','Windows local peer observation deadline expired');
    const expected = windowsLocalApprovalRecord(approval);
    const actualDirectory = identity(paths.dataDirectory, true);
    if (!sameFile(expected.directory, actualDirectory, false)) fail('ACTUAL_DATA_DIRECTORY_CHANGED');
    const tuple = socketTuple(socket);
    const handle = nativeHandle(socket);
    const pidIdentity = identity(paths.pidFile, false);
    const pidBudget = paths.pidFileFormat === 'postgresql-postmaster-v1' ? 16384n : 1024n;
    if (BigInt(pidIdentity.size) > pidBudget) fail('PID_FILE_INVALID');
    const pidBytes = readFileSync(paths.pidFile);
    if (BigInt(pidBytes.length) > pidBudget) fail('PID_FILE_INVALID');
    let pidText: string;
    try { pidText = new TextDecoder('utf-8', { fatal: true }).decode(pidBytes); }
    catch (cause) { return fail('PID_FILE_INVALID_UTF8', cause instanceof Error ? cause : undefined); }
    if (paths.pidFileFormat === 'postgresql-postmaster-v1') {
        const lines = pidText.replace(/\r\n/g, '\n').split('\n');
        if (lines.length < 8 || lines[7].trim() !== 'ready' || !/^\d+$/.test(lines[3])
            || Number(lines[3]) !== tuple.remotePort || !lines[1]
            || !sameFile(expected.directory, identity(lines[1], true), false)) fail('POSTMASTER_PID_FILE_MISMATCH');
        pidText = lines[0];
    } else if (paths.pidFileFormat === undefined || paths.pidFileFormat === 'single-pid') {
        pidText = pidText.trim();
    } else fail('PID_FILE_FORMAT_UNSUPPORTED');
    if (!/^\d+$/.test(pidText)) fail('PID_FILE_INVALID');
    const serverPid = Number(pidText);
    if (!Number.isInteger(serverPid) || serverPid < 1 || serverPid > 0xffffffff) fail('PID_FILE_INVALID');
    let observed: { pid: number; executable: string; created: string };
    try {
        const powershell = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const output = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', osProgram], {
            input: JSON.stringify({ ...tuple, clientPid: process.pid, serverPid }), encoding: 'utf8',
            windowsHide: true, timeout: paths.deadlineMs===undefined?15000:Math.max(1,Math.min(15000,Math.ceil(paths.deadlineMs-Date.now()))), maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
        });
        observed = JSON.parse(output.trim()) as typeof observed;
    } catch (cause) {
        if(paths.deadlineMs!==undefined&&Date.now()>=paths.deadlineMs)throw createError('QUERY_TIMEOUT','Windows local peer observation deadline expired',undefined,cause instanceof Error?cause:undefined);
        return fail('OS_PEER_OBSERVATION_FAILED', cause instanceof Error ? cause : undefined);
    }
    if (observed.pid !== serverPid || typeof observed.executable !== 'string' || typeof observed.created !== 'string') fail('OS_PEER_RESULT_SHAPE');
    const actualExecutable = executableIdentity(observed.executable,paths.deadlineMs);
    if (!sameFile(expected.executable, actualExecutable, true) || expected.executable.sha256 !== actualExecutable.sha256) fail('ACTUAL_SERVER_EXECUTABLE_CHANGED');
    if (!sameFile(pidIdentity, identity(paths.pidFile, false), true) || !readFileSync(paths.pidFile).equals(pidBytes) || nativeHandle(socket) !== handle
        || JSON.stringify(socketTuple(socket)) !== JSON.stringify(tuple)) fail('PEER_CHANGED_DURING_OBSERVATION');
    const receipt: WindowsLocalPeerReceipt = Object.freeze({ kind: 'windows-local-peer' });
    peers.set(receipt, { socket, handle, approval, tuple, serverPid, processCreation: observed.created, consumed: false });
    return receipt;
}

export function consumeWindowsLocalPeer(receipt: WindowsLocalPeerReceipt, approval: WindowsLocalInstallationApproval): Readonly<{ serverPid: number; processCreation: string }> {
    const actual = peers.get(receipt);
    if (!actual || actual.consumed || actual.approval !== approval || actual.socket.destroyed
        || nativeHandle(actual.socket) !== actual.handle
        || JSON.stringify(socketTuple(actual.socket)) !== JSON.stringify(actual.tuple)) fail('PEER_RECEIPT_PROVENANCE');
    actual.consumed = true;
    return Object.freeze({ serverPid: actual.serverPid, processCreation: actual.processCreation });
}
