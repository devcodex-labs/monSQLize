'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process');
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
async function hashFile(file){const hash=crypto.createHash('sha256');for await(const bytes of fs.createReadStream(file))hash.update(bytes);return hash.digest('hex');}
function options(args){
    const result=Object.create(null),names=['server','pdb','compiler','output'];
    for(const arg of args){const at=arg.indexOf('=');if(!arg.startsWith('--')||at<3)throw Error('Expected --name=value');const name=arg.slice(2,at),value=arg.slice(at+1);
        if(!names.includes(name)||name in result||!value)throw Error('Unknown, repeated or empty build option');result[name]=value;}
    if(names.some(name=>!result[name]))throw Error('Explicit --server, --pdb, --compiler and --output are required');return result;
}
async function build(args){
    const selected=options(args);if(process.platform!=='win32'||process.arch!=='x64')throw Error('Only the qualified Windows x64 build route is available');
    const profilePath='profiles/windows-x64-mysql-8.4.13.json',profileBytes=fs.readFileSync(path.join(__dirname,profilePath)),profile=JSON.parse(profileBytes);
    const server=fs.realpathSync(selected.server),pdb=fs.realpathSync(selected.pdb),compiler=fs.realpathSync(selected.compiler),output=path.resolve(selected.output);
    for(const file of [server,pdb,compiler])if(!fs.statSync(file).isFile())throw Error('Build inputs must be ordinary files');
    if(fs.existsSync(output))throw Error('The build output must be a new directory');
    if(await hashFile(server)!==profile.serverSHA256||await hashFile(pdb)!==profile.pdbSHA256)throw Error('Exact supported server and publisher PDB are required');
    const inputs=['build.cjs','tools/generate-layout.cjs','tools/generate-directory-layout.cjs','tools/layout-probe.c','tools/directory-symbols.c','src/guard.c','src/directory.inc','vendor/mysql-udf-types.h','vendor/LICENSE.mysql.txt','profiles/windows-x64-mysql-8.4.13.json','package.json','README.md','install.sql','THIRD_PARTY_NOTICES.md'];
    fs.mkdirSync(output,{recursive:true});
    const captured=inputs.map(relative=>{const file=path.join(__dirname,relative),bytes=relative===profilePath?profileBytes:fs.readFileSync(file),snapshot=path.join(output,'source',relative);fs.mkdirSync(path.dirname(snapshot),{recursive:true});fs.writeFileSync(snapshot,bytes,{flag:'wx'});return{file:relative,snapshot:path.relative(output,snapshot),bytes:bytes.length,sha256:sha(bytes)};});
    const receipt={status:'building',componentOnly:true,wholeProductAcceptance:false,profile:profile.id,platform:process.platform,arch:process.arch,node:process.version,
        server:{file:server,sha256:profile.serverSHA256},pdb:{file:pdb,sha256:profile.pdbSHA256},compiler:{file:compiler,sha256:await hashFile(compiler)},inputs:captured,commands:[]};
    const writeReceipt=()=>fs.writeFileSync(path.join(output,'build.json'),JSON.stringify(receipt,null,2)+'\n');
    function run(command,argv,label){
        const result=spawnSync(command,argv,{cwd:output,windowsHide:true,encoding:'utf8',timeout:60000,maxBuffer:8*1024*1024});
        fs.writeFileSync(path.join(output,label+'.stdout.log'),result.stdout??'',{flag:'wx'});fs.writeFileSync(path.join(output,label+'.stderr.log'),String(result.stderr??'')+(result.error?'\n'+result.error.message:''),{flag:'wx'});
        receipt.commands.push({command,args:argv,cwd:output,exitCode:result.status,signal:result.signal,error:result.error?.message,stdout:label+'.stdout.log',stderr:label+'.stderr.log'});writeReceipt();
        if(result.error||result.status!==0)throw Error('Build step failed: '+label);return result.stdout;
    }
    try{
        const probe=path.join(output,'layout-probe.exe');
        run(compiler,['cc','-target','x86_64-windows-gnu','-O2','-Wall','-Werror',path.join(output,'source/tools/layout-probe.c'),'-ldbghelp','-o',probe],'compile-probe');
        const extracted=run(probe,[server,path.dirname(pdb)],'extract-layout'),layout=JSON.parse(extracted);
        if(fs.realpathSync(layout.loadedPdb).toLowerCase()!==pdb.toLowerCase()||layout.pdbGuid!==profile.pdbGuid||layout.pdbAge!==profile.pdbAge)throw Error('Loaded PDB does not match the explicit supported input');
        const layoutFile=path.join(output,'layout.json');fs.writeFileSync(layoutFile,JSON.stringify(layout,null,2)+'\n',{flag:'wx'});
        const include=path.join(output,'include');fs.mkdirSync(include);
        const {generateLayout}=require(path.join(output,'source/tools/generate-layout.cjs'));
        const provenance=generateLayout({server,layoutFile,pdb:receipt.pdb,output:path.join(include,'mysql-observer-layout.h')});
        if(provenance.header.sha256!==profile.generatedHeaderSHA256)throw Error('Generated ABI layout differs from the reviewed profile');
        const directoryProbe=path.join(output,'directory-symbols.exe');
        run(compiler,['cc','-target','x86_64-windows-gnu','-O2','-Wall','-Werror',path.join(output,'source/tools/directory-symbols.c'),'-ldbghelp','-o',directoryProbe],'compile-directory-symbols');
        const directorySymbols=run(directoryProbe,[server,path.dirname(pdb)],'extract-directory-symbols'),symbolsFile=path.join(output,'directory-symbols.json');fs.writeFileSync(symbolsFile,directorySymbols,{flag:'wx'});
        const {generateDirectoryLayout}=require(path.join(output,'source/tools/generate-directory-layout.cjs'));
        const directory=generateDirectoryLayout({server,layoutFile,symbolsFile,output:path.join(include,'mysql-directory-layout.h'),baseValues:provenance.values});
        if(directory.headerSHA256!==profile.generatedDirectoryHeaderSHA256)throw Error('Generated directory ABI differs from the reviewed profile');
        fs.copyFileSync(path.join(output,'source/vendor/mysql-udf-types.h'),path.join(include,'mysql-udf-types.h'),fs.constants.COPYFILE_EXCL);
        const library=path.join(output,'monsqlize_mysql_guard_v1.dll');
        run(compiler,['cc','-target','x86_64-windows-gnu','-shared','-O2','-Wall','-Werror','-I',include,path.join(output,'source/src/guard.c'),'-lbcrypt','-o',library],'compile-guard');
        if(await hashFile(server)!==profile.serverSHA256||await hashFile(pdb)!==profile.pdbSHA256)throw Error('Build inputs changed while building');
        Object.assign(receipt,{status:'compiled-unverified',library:{file:library,sha256:await hashFile(library)},layout:provenance,directory});writeReceipt();
        process.stdout.write(JSON.stringify({output,status:receipt.status,library:receipt.library})+'\n');return receipt;
    }catch(error){receipt.status='build-failed';receipt.error=error instanceof Error?error.message:String(error);writeReceipt();throw error;}
}
if(require.main===module)build(process.argv.slice(2)).catch(error=>{process.stderr.write(error.message+'\n');process.exitCode=1;});
module.exports={build};
