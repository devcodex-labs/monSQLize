'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
function generateLayout({server,layoutFile,pdb,output}) {
const layout=JSON.parse(fs.readFileSync(layoutFile)),receipt=pdb;
const executable=server,image=fs.readFileSync(executable);
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');assert.equal(sha(image),'7a976874ef3974d612081960b1c193c663b4434692b6257382352c587e367ad6');
const type=name=>{const t=layout.types.find(t=>t.name===name);assert.ok(t&&!t.error&&t.bytes>0);return t;};
const field=(name,member,bytes)=>{const t=type(name),matches=t.members.filter(m=>m.tag===7&&m.name===member);assert.equal(matches.length,1);const f=matches[0];assert.equal(f.bytes,bytes);assert.equal(f.bitPosition,null);assert.ok(f.offset>=0&&f.offset+bytes<=t.bytes);return f.offset;};
const bases=type('THD').members.filter(m=>m.tag===18&&m.name==='Open_tables_state');assert.equal(bases.length,1);assert.ok(Number.isSafeInteger(bases[0].offset)&&bases[0].offset>=0);
const values={THD_SIZE:type('THD').bytes,THD_OPEN_TABLES:bases[0].offset+field('Open_tables_state','open_tables',8),THD_IN_SUB_STMT:field('THD','in_sub_stmt',4),THD_LOCKED_TABLES:bases[0].offset+field('Open_tables_state','locked_tables_mode',4),THD_OPEN_STATE_FLAGS:bases[0].offset+field('Open_tables_state','state_flags',4),TABLE_SIZE:type('TABLE').bytes,
    TABLE_SHARE:field('TABLE','s',8),TABLE_NEXT:field('TABLE','next',8),TABLE_THREAD:field('TABLE','in_use',8),TABLE_TRIGGERS:field('TABLE','triggers',8),TABLE_DB_STAT:field('TABLE','db_stat',4),TABLE_INVALID:field('TABLE','m_invalid_dict',1),
    SHARE_SIZE:type('TABLE_SHARE').bytes,SHARE_DB:field('TABLE_SHARE','db',16),SHARE_TABLE:field('TABLE_SHARE','table_name',16),SHARE_TEMP:field('TABLE_SHARE','tmp_table',4),SHARE_VIEW:field('TABLE_SHARE','is_view',1),
    LEX_SIZE:type('LEX_CSTRING').bytes,LEX_STRING:field('LEX_CSTRING','str',8),LEX_LENGTH:field('LEX_CSTRING','length',8)};
const pe=image.readUInt32LE(0x3c),optional=pe+24;assert.equal(image.readUInt32LE(pe),0x4550);assert.equal(image.readUInt16LE(pe+4),0x8664);assert.equal(image.readUInt16LE(optional),0x20b);
const number=image.readUInt16LE(pe+6),start=optional+image.readUInt16LE(pe+20),sections=Array.from({length:number},(_,index)=>{const at=start+index*40;return{name:image.toString('ascii',at,at+8).replace(/\0.*$/,''),rva:image.readUInt32LE(at+12),virtual:image.readUInt32LE(at+8),size:image.readUInt32LE(at+16),raw:image.readUInt32LE(at+20)};});
const offset=rva=>{const section=sections.find(s=>rva>=s.rva&&rva<s.rva+Math.max(s.virtual,s.size));assert.ok(section);return section.raw+rva-section.rva;};
const text=sections.find(s=>s.name==='.text');assert.ok(text);const textBytes=Math.min(text.size,text.virtual),textHash=sha(image.subarray(text.raw,text.raw+textBytes));
const data=optional+112,debugRva=image.readUInt32LE(data+6*8),debugBytes=image.readUInt32LE(data+6*8+4);assert.ok(debugRva&&debugBytes&&debugBytes%28===0);let cv;
for(let index=0;index<debugBytes;index+=28){const at=offset(debugRva)+index;if(image.readUInt32LE(at+12)===2){const rva=image.readUInt32LE(at+20),raw=offset(rva);if(image.toString('ascii',raw,raw+4)==='RSDS'){assert.equal(cv,undefined);cv={rva,guid:Buffer.from(image.subarray(raw+4,raw+20)),age:image.readUInt32LE(raw+20)};}}}
assert.ok(cv);const h=cv.guid.toString('hex'),guid=[Buffer.from(cv.guid.subarray(0,4)).reverse().toString('hex'),Buffer.from(cv.guid.subarray(4,6)).reverse().toString('hex'),Buffer.from(cv.guid.subarray(6,8)).reverse().toString('hex'),h.slice(16,20),h.slice(20)].join('-');assert.equal(guid,layout.pdbGuid);assert.equal(cv.age,layout.pdbAge);
const relocRva=image.readUInt32LE(data+5*8),relocBytes=image.readUInt32LE(data+5*8+4);let relocationsInText=0;
if(relocRva){let cursor=0;while(cursor<relocBytes){const at=offset(relocRva)+cursor,page=image.readUInt32LE(at),size=image.readUInt32LE(at+4);assert.ok(size>=8&&size%2===0&&cursor+size<=relocBytes);for(let i=8;i<size;i+=2){const entry=image.readUInt16LE(at+i),rva=page+(entry&4095);if(entry>>>12&&rva>=text.rva&&rva<text.rva+textBytes)relocationsInText++;}cursor+=size;}}
assert.equal(relocationsInText,0,'Loaded text verification needs relocation normalization for this build');
const exportRva=image.readUInt32LE(data),exportBytes=image.readUInt32LE(data+4),exportAt=offset(exportRva),count=image.readUInt32LE(exportAt+24),functions=offset(image.readUInt32LE(exportAt+28)),names=offset(image.readUInt32LE(exportAt+32)),ordinals=offset(image.readUInt32LE(exportAt+36));let currentThreadRva;
assert.ok(count>0&&count<100000);
for(let index=0;index<count;index++){const at=offset(image.readUInt32LE(names+index*4)),end=image.indexOf(0,at);assert.ok(end>=at&&end-at<10000);if(image.toString('ascii',at,end)==='_current_thd_noinline'){assert.equal(currentThreadRva,undefined);currentThreadRva=image.readUInt32LE(functions+4*image.readUInt16LE(ordinals+index*2));}}
assert.ok(currentThreadRva>=text.rva&&currentThreadRva<text.rva+textBytes&&!(currentThreadRva>=exportRva&&currentThreadRva<exportRva+exportBytes));
Object.assign(values,{VENDOR_TIMESTAMP:image.readUInt32LE(pe+8),VENDOR_IMAGE_SIZE:image.readUInt32LE(optional+56),VENDOR_TEXT_RVA:text.rva,VENDOR_TEXT_BYTES:textBytes,VENDOR_CODEVIEW_RVA:cv.rva,VENDOR_PDB_AGE:cv.age});
values.VENDOR_CURRENT_THD_RVA=currentThreadRva;
const array=hex=>'{'+[...Buffer.from(hex,'hex')].map(byte=>'0x'+byte.toString(16).padStart(2,'0')).join(',')+'}';
const header=['/* Generated from exact vendor PDB + PE; no guessed offsets. */','#ifndef MSQ_MYSQL_OBSERVER_LAYOUT_H','#define MSQ_MYSQL_OBSERVER_LAYOUT_H',...Object.entries(values).map(([key,value])=>'#define MSQ_'+key+' '+value+'u'),'static const unsigned char msq_vendor_guid[16]='+array(cv.guid.toString('hex'))+';','static const unsigned char msq_vendor_text_sha256[32]='+array(textHash)+';','#endif',''].join('\n');
fs.writeFileSync(output,header,{flag:'wx'});
const provenance={scope:'Build-only field and exact loaded-image checks; no native runtime acceptance',server:{file:executable,sha256:sha(image),textSHA256:textHash,relocationsInText},pdb:receipt,layout:{file:path.basename(layoutFile),sha256:sha(fs.readFileSync(layoutFile)),guid,age:cv.age},values,header:{file:path.basename(output),sha256:sha(Buffer.from(header))}};
fs.writeFileSync(output+'.json',JSON.stringify(provenance,null,2)+'\n',{flag:'wx'});return provenance;
}
module.exports={generateLayout};
