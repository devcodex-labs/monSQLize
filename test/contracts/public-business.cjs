'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');

const CASE_IDS=Object.freeze(['public.document-roundtrip','public.transaction-abort','public.transaction-commit','public.with-transaction','public.transaction-opaque','public.statement-opaque']);
function hidden(object,fields){for(const field of fields)assert.equal(object[field],undefined,`Public handle exposes ${field}`);}
function readonly(object,fields){for(const field of fields)assert.equal(Reflect.set(object,field,object[field]),false,`Public handle ${field} is writable`);}

/** One public business implementation for all registered backends. Native
 * installation/HostFactory/independent oracle setup belongs to the real caller.
 * No fake runtime factory, driver port, assertion or SourceBinding is accepted.
 */
async function runPublicBusiness({Constructor,config,caseId,names={},transactionOptions}){
    assert.equal(typeof Constructor,'function','Actual public constructor is required');
    assert(CASE_IDS.includes(caseId),'Unknown shared business case');
    assert(config&&typeof config==='object'&&typeof config.type==='string','Explicit actual backend config is required');
    const collectionName=names.collection??'w10_public_items';
    const document={_id:'w10_'+randomUUID(),title:'Shared order \u4e2d😀',count:7,active:true,nested:{z:1,a:2}};
    const runtime=new Constructor(config);let primary,result;
    try{
        const access=await runtime.connect();
        const database=names.database===undefined?access.db():access.db(names.database);
        const collection=database.collection(collectionName);
        const namespace=collection.getNamespace();
        assert.equal(namespace.type,config.type,'Public collection must retain its actual backend');
        if(caseId==='public.document-roundtrip'){
            const inserted=await collection.insertOne(document);
            assert.equal(inserted.acknowledged,true);assert.equal(inserted.insertedId,document._id);
            assert.deepEqual(await collection.findOne({_id:document._id}),document);
            assert.deepEqual(await collection.findOne({title:document.title,_id:document._id}),document);
        }else if(caseId==='public.with-transaction'){
            const marker=Object.freeze({value:'same-callback-reference'});let calls=0;
            const returned=await runtime.withTransaction(async transaction=>{
                calls++;assert.equal(transaction.state,'active');
                await collection.insertOne(document,{session:transaction.session});
                assert.deepEqual(await collection.findOne({_id:document._id},{session:transaction.session}),document);
                return marker;
            },transactionOptions);
            assert.strictEqual(returned,marker);assert.equal(calls,1);
            assert.deepEqual(await collection.findOne({_id:document._id}),document);
        }else if(caseId==='public.statement-opaque'){
            const statement=await database.prepare('SELECT 1 AS value');
            try{
                hidden(statement,['runtime','source','base','text','defaults','plan','unit','context','owner']);
                assert.deepEqual((await statement.execute()).rows,[{value:1}]);
            }finally{await statement.finalize();}
            assert.equal(statement.closed,true);
        }else{
            const transaction=await runtime.startSession(transactionOptions);
            try{
                assert.equal(transaction.state,'pending');
                if(caseId==='public.transaction-opaque'){
                    hidden(transaction,['owner','source','unit','context','timeout','settled']);
                    readonly(transaction,['id','session','backend']);
                }else{
                    await transaction.start();assert.equal(transaction.state,'active');
                    await collection.insertOne(document,{session:transaction.session});
                    assert.deepEqual(await collection.findOne({_id:document._id},{session:transaction.session}),document);
                    if(caseId==='public.transaction-abort'){
                        await transaction.abort();assert.equal(transaction.state,'aborted');
                        assert.equal(await collection.findOne({_id:document._id}),null);
                    }else{
                        await transaction.commit();assert.equal(transaction.state,'committed');
                        assert.deepEqual(await collection.findOne({_id:document._id}),document);
                    }
                }
            }finally{await transaction.end();}
        }
        result={caseId,documentId:document._id,document,namespace,
            visibility:caseId==='public.transaction-abort'?'absent':caseId==='public.transaction-opaque'||caseId==='public.statement-opaque'?'none':'present',
            observed:'actual-public-business-returned'};
    }catch(error){primary=error;}
    try{await runtime.close();}catch(cleanup){if(primary)throw new AggregateError([primary,cleanup],'Public business and runtime cleanup failed');throw cleanup;}
    if(primary)throw primary;return result;
}
module.exports={CASE_IDS,runPublicBusiness};
