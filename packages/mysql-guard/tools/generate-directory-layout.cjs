'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const base=(value,kind,bytes)=>{assert.equal(value.tag,16);assert.equal(value.base,kind);assert.equal(value.bytes,bytes);};
const pointer=(value,label,bytes)=>{assert.equal(value.tag,14);assert.equal(value.bytes,8);assert.equal(value.target.tag,11);assert.equal(value.target.name,label);if(bytes!==undefined)assert.equal(value.target.bytes,bytes);};
const character=value=>{assert.equal(value.tag,14);assert.equal(value.bytes,8);base(value.target,2,1);};
function generateDirectoryLayout({server,layoutFile,symbolsFile,output,baseValues}){
    const image=fs.readFileSync(server),layout=JSON.parse(fs.readFileSync(layoutFile)),symbols=JSON.parse(fs.readFileSync(symbolsFile));
    assert.equal(sha(image),'7a976874ef3974d612081960b1c193c663b4434692b6257382352c587e367ad6');
    const type=name=>{const matches=layout.types.filter(value=>value.name===name);assert.equal(matches.length,1);assert.ok(matches[0].bytes>0&&!matches[0].error);return matches[0];};
    const field=(name,label,bytes)=>{const owner=type(name),matches=owner.members.filter(member=>member.tag===7&&member.name===label);assert.equal(matches.length,1);const value=matches[0];assert.equal(value.bitPosition,null);assert.equal(value.bytes,bytes);assert.ok(Number.isSafeInteger(value.offset)&&value.offset>=0&&value.offset+bytes<=owner.bytes);return value.offset;};
    const func=(name,count,args,owner)=>{const matches=symbols.functions.filter(value=>value.name===name);assert.equal(matches.length,1);const value=matches[0];assert.equal(value.error,undefined);assert.equal(value.tag,13);assert.equal(value.callingConvention,0);assert.equal(value.count,count);assert.equal(value.arguments.length,args);assert.equal(value.className,owner);assert.ok(value.rva>=baseValues.VENDOR_TEXT_RVA&&value.bytes>0&&value.rva+value.bytes<=baseValues.VENDOR_TEXT_RVA+baseValues.VENDOR_TEXT_BYTES);return value;};
    const exists=func('dd::table_exists',4,4,null);base(exists.result,10,1);pointer(exists.arguments[0],'dd::cache::Dictionary_client');character(exists.arguments[1]);character(exists.arguments[2]);assert.equal(exists.arguments[3].tag,14);assert.equal(exists.arguments[3].bytes,8);base(exists.arguments[3].target,10,1);
    const schema=func('dd::schema_exists',3,3,null);base(schema.result,10,1);pointer(schema.arguments[0],'THD',type('THD').bytes);character(schema.arguments[1]);assert.equal(schema.arguments[2].tag,14);assert.equal(schema.arguments[2].bytes,8);base(schema.arguments[2].target,10,1);
    const initialize=func('MDL_request::init_with_source',8,7,'MDL_request');base(initialize.result,1,0);character(initialize.arguments[1]);character(initialize.arguments[2]);character(initialize.arguments[5]);base(initialize.arguments[6],7,4);
    const enumeration=(value,name,key)=>{assert.equal(value.tag,12);assert.equal(value.bytes,4);assert.equal(value.name,name);const number=value.values[key];assert.ok(Number.isInteger(number)&&number>=0);return number;};
    const tryLock=func('MDL_context::try_acquire_lock',2,1,'MDL_context');base(tryLock.result,10,1);pointer(tryLock.arguments[0],'MDL_request',type('MDL_request').bytes);
    const client=func('THD::dd_client',1,0,'THD');pointer(client.result,'dd::cache::Dictionary_client');
    const database=func('THD::db',1,0,'THD');pointer(database.result,'MYSQL_LEX_CSTRING',type('LEX_CSTRING').bytes);
    const lowerCase=symbols.lowerCaseTableNames;assert.equal(lowerCase.name,'lower_case_table_names');assert.equal(lowerCase.error,undefined);base(lowerCase.type,7,4);assert.ok(Number.isSafeInteger(lowerCase.rva)&&lowerCase.rva>0);
    const parents=type('THD').members.filter(value=>value.tag===18&&value.name==='Open_tables_state');assert.equal(parents.length,1);
    const values={LOWER_CASE_TABLE_NAMES_RVA:lowerCase.rva,THD_MDL_CONTEXT:field('THD','mdl_context',type('MDL_context').bytes),MDL_CONTEXT_SIZE:type('MDL_context').bytes,THD_SERVER_STATUS:field('THD','server_status',4),
        THD_TEMPORARY_TABLES:parents[0].offset+field('Open_tables_state','temporary_tables',8),MDL_REQUEST_SIZE:type('MDL_request').bytes,MDL_REQUEST_TICKET:field('MDL_request','ticket',8),
        MAX_DB_BYTES:(type('MDL_key').members.find(member=>member.name==='m_ptr').bytes-3)/2,
        NAMESPACE_SCHEMA:enumeration(initialize.arguments[0],'MDL_key::enum_mdl_namespace','SCHEMA'),NAMESPACE_TABLE:enumeration(initialize.arguments[0],'MDL_key::enum_mdl_namespace','TABLE'),
        TYPE_IX:enumeration(initialize.arguments[3],'enum_mdl_type','MDL_INTENTION_EXCLUSIVE'),TYPE_SHARED:enumeration(initialize.arguments[3],'enum_mdl_type','MDL_SHARED'),
        DURATION_TRANSACTION:enumeration(initialize.arguments[4],'enum_mdl_duration','MDL_TRANSACTION')};
    assert.ok(Number.isInteger(values.MAX_DB_BYTES)&&values.MAX_DB_BYTES>0&&values.MAX_DB_BYTES<=256);
    const pe=image.readUInt32LE(0x3c),optional=pe+24,sections=optional+image.readUInt16LE(pe+20),number=image.readUInt16LE(pe+6);
    const offset=rva=>{for(let index=0;index<number;index++){const at=sections+index*40,virtual=image.readUInt32LE(at+12),bytes=image.readUInt32LE(at+16);if(rva>=virtual&&rva<virtual+bytes)return image.readUInt32LE(at+20)+rva-virtual;}throw Error('Function RVA is not in raw image');};
    const names={EXISTS:exists,SCHEMA:schema,INITIALIZE:initialize,TRY_LOCK:tryLock,CLIENT:client,DATABASE:database};
    const array=hex=>'{'+[...Buffer.from(hex,'hex')].map(value=>'0x'+value.toString(16).padStart(2,'0')).join(',')+'}';
    const functions=Object.entries(names).map(([key,value])=>{const bytes=image.subarray(offset(value.rva),offset(value.rva)+value.bytes);assert.equal(bytes.length,value.bytes);return{key,name:value.name,rva:value.rva,bytes:value.bytes,sha256:sha(bytes)};});
    const header=['/* Exact publisher PDB function ABI and byte fingerprints. */','#ifndef MSQ_DIRECTORY_LAYOUT_H','#define MSQ_DIRECTORY_LAYOUT_H',...Object.entries(values).map(([name,value])=>'#define MSQ_DIRECTORY_'+name+' '+value+'u'),
        ...functions.flatMap(value=>['#define MSQ_DIRECTORY_'+value.key+'_RVA '+value.rva+'u','#define MSQ_DIRECTORY_'+value.key+'_BYTES '+value.bytes+'u','static const unsigned char msq_directory_'+value.key.toLowerCase()+'_sha256[32]='+array(value.sha256)+';']),'#endif',''].join('\n');
    fs.writeFileSync(output,header,{flag:'wx'});const proof={scope:'Private exact-build directory ABI only; no runtime qualification',values,functions,symbolsSHA256:sha(fs.readFileSync(symbolsFile)),layoutSHA256:sha(fs.readFileSync(layoutFile)),headerSHA256:sha(Buffer.from(header))};
    fs.writeFileSync(output+'.json',JSON.stringify(proof,null,2)+'\n',{flag:'wx'});return proof;
}
module.exports={generateDirectoryLayout};
