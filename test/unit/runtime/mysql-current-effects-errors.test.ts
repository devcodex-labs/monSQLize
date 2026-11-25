import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createError} from '../../../src/core/errors';
import {mySQLEffectsMetadataError} from '../../../src/adapters/mysql/current-effects';

test('local metadata decoding failure reports unresolved validation and preserves its cause',()=>{
    const original=createError('VALUE_DECODE_FAILED','Invalid metadata UTF-8'),context={operationId:'metadata-operation',transactionId:'metadata-transaction'};
    const result=mySQLEffectsMetadataError(context,original) as any;
    assert.equal(result.code,'SQL_POLICY_UNRESOLVED');assert.equal(result.details.reason,'MYSQL_EFFECTS_METADATA_MALFORMED');
    assert.deepEqual(result.context,{backend:'mysql',phase:'validate',outcome:'not-started',...context});assert.equal(result.cause,original);
});

test('metadata error mapping leaves an existing delivered cause context unchanged',()=>{
    const original=createError('VALUE_DECODE_FAILED','Invalid proof value'),prior=Object.freeze({backend:'mysql' as const,phase:'execute' as const,outcome:'unknown' as const,operationId:'prior'});original.context=prior;
    const result=mySQLEffectsMetadataError({operationId:'current'},original) as any;
    assert.equal(result.cause,original);assert.equal(original.context,prior);assert.equal(result.context.operationId,'current');assert.equal(result.context.phase,'validate');
});

test('control, transport, resource and unrelated errors are not retagged as metadata policy failures',()=>{
    for(const code of ['OPERATION_CANCELLED','QUERY_TIMEOUT','RESOURCE_LIMIT','DATABASE_ERROR','DUPLICATE_KEY']){
        const error=createError(code,'Original failure');assert.equal(mySQLEffectsMetadataError({operationId:'metadata'},error),undefined);assert.equal(error.code,code);
    }
    for(const error of [null,'error',new Error('No metadata code')])assert.equal(mySQLEffectsMetadataError({operationId:'metadata'},error),undefined);
});

test('classifying a metadata error does not execute a caller code getter',()=>{
    let calls=0;const error=new Error('Accessor');Object.defineProperty(error,'code',{get(){calls++;return'VALUE_DECODE_FAILED';}});
    assert.equal(mySQLEffectsMetadataError({operationId:'metadata'},error),undefined);assert.equal(calls,0);
});
