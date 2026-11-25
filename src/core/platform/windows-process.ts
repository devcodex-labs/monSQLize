import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {createError} from '../errors';
import type {AdministrativeControl} from '../runtime/administration-input';

export interface WindowsProcessIdentity{readonly pid:number;readonly created:string}
const program=String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
$i=ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$p=Get-CimInstance Win32_Process -Filter ('ProcessId='+[uint32]$i.pid) -ErrorAction Stop
if(!$p){@{exists=$false;pid=[uint32]$i.pid}|ConvertTo-Json -Compress;exit}
if(!$p.CreationDate){throw 'PROCESS_CREATION_UNAVAILABLE'}
@{exists=$true;pid=[uint32]$p.ProcessId;created=$p.CreationDate.ToUniversalTime().ToString('o')}|ConvertTo-Json -Compress
`;
/** Observe PID and OS creation generation; a numeric PID alone is not an
 * installation recovery owner. The fixed helper is hidden and owns its exit. */
export async function observeWindowsProcess(pid:number,control:AdministrativeControl):Promise<WindowsProcessIdentity|undefined>{
    if(process.platform!=='win32'||!Number.isInteger(pid)||pid<1||pid>0xffffffff)throw createError('INVALID_ARGUMENT','A Windows process identifier is required');
    control.check();
    const operation=new Promise<WindowsProcessIdentity|undefined>((resolve,reject)=>{
        let inputFailure:Error|undefined;
        const powershell=join(process.env.SystemRoot||'C:/Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
        const child=execFile(powershell,['-NoProfile','-NonInteractive','-Command',program],{windowsHide:true,encoding:'utf8',timeout:Math.max(1,control.deadlineMs-Date.now()),signal:control.signal,maxBuffer:65536},(error,stdout)=>{
            if(error||inputFailure){const cause=error&&inputFailure?new AggregateError([error,inputFailure],'Windows observer process and input failed'):error??inputFailure;reject(createError('CONNECTION_FAILED','Windows recovery owner observation failed',undefined,cause));return;}
            try{control.check();const actual:unknown=JSON.parse(stdout.trim());
                if(!actual||typeof actual!=='object')throw undefined;const row=actual as Record<string,unknown>;
                if(row.pid!==pid||typeof row.exists!=='boolean'||row.exists&&(typeof row.created!=='string'||!/^\d{4}-\d\d-\d\dT/.test(row.created)))throw undefined;
                resolve(row.exists?Object.freeze({pid,created:row.created as string}):undefined);
            }catch(cause){reject(cause instanceof Error?cause:createError('CONNECTION_FAILED','Windows recovery owner result is invalid'));}
        });
        child.stdin?.on('error',error=>{inputFailure=error;});child.stdin?.end(JSON.stringify({pid}));
    });
    return control.wait(operation);
}
