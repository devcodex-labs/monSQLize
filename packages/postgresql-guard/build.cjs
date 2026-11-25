'use strict';
const {spawnSync}=require('node:child_process');
const {mkdirSync,readFileSync,writeFileSync,existsSync,copyFileSync}=require('node:fs');
const {resolve,join}=require('node:path');
const {createHash}=require('node:crypto');
// No download, server mutation, installation, or business connection occurs here.
const options=Object.fromEntries(process.argv.slice(2).map(value=>{const i=value.indexOf('=');if(i<3)throw new Error('Expected --name=value');return[value.slice(2,i),value.slice(i+1)];}));
if(Object.keys(options).some(key=>!['sdk','compiler','output'].includes(key))||!options.sdk||!options.compiler||!options.output)throw new Error('Explicit --sdk, --compiler and --output are required');
const sdk=resolve(options.sdk),compiler=resolve(options.compiler),output=resolve(options.output);
if(existsSync(output))throw new Error('The build output must be a new directory');
const names=['guard.c','query.c','metadata.c','catalog.c'];
mkdirSync(join(output,'source'),{recursive:true});
for(const name of [...names,'guard.h'])copyFileSync(join(__dirname,'src',name),join(output,'source',name));
const inputs=names.map(name=>join(output,'source',name));
const argumentsList=['cc','-target','x86_64-windows-gnu','-DWIN32=1','-DPG_C_PRINTF_ATTRIBUTE=printf','-shared','-O2','-Wall','-Werror',
 '-I',join(sdk,'include/server'),'-I',join(sdk,'include/server/port/win32'),'-I',join(sdk,'include'),...inputs,join(sdk,'lib/postgres.lib'),'-o',join(output,'monsqlize_guard.dll')];
const result=spawnSync(compiler,argumentsList,{encoding:'utf8',windowsHide:true});
writeFileSync(join(output,'compile.log'),String(result.stdout??'')+String(result.stderr??'')+(result.error?'\n'+result.error.message:''));
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const manifest={status:result.status===0?'compiled-unverified':'compile-failed',exitCode:result.status,compiler,sdk,arguments:argumentsList,
 inputs:[...inputs,join(output,'source/guard.h')].map(path=>({path,sha256:hash(path)})),
 ...(result.status===0?{library:join(output,'monsqlize_guard.dll'),sha256:hash(join(output,'monsqlize_guard.dll'))}:{})};
writeFileSync(join(output,'build.json'),JSON.stringify(manifest,null,2)+'\n');
if(result.status!==0){process.stderr.write(readFileSync(join(output,'compile.log')));process.exitCode=1;}
else process.stdout.write(JSON.stringify({output,sha256:manifest.sha256,status:manifest.status})+'\n');
