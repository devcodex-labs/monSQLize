import { createError } from '../../core/errors';
import type { SqlExecutionContext } from '../../core/runtime/sql-port';
import { sqlServerTransactionProfile } from '../../core/runtime/sql-server-transaction-options';
export function postgreSQLTransactionExpectation(context:SqlExecutionContext,sourceReadonly:boolean) {
    return sqlServerTransactionProfile('postgresql',context,sourceReadonly);
}
export function postgreSQLBegin(context:SqlExecutionContext,sourceReadonly:boolean):string {
    const expectation=postgreSQLTransactionExpectation(context,sourceReadonly),isolation=expectation?.isolation;
    const text=isolation==='read-committed'?' READ COMMITTED':isolation==='repeatable-read'?' REPEATABLE READ':isolation==='serializable'?' SERIALIZABLE':undefined;
    if(isolation!==undefined&&text===undefined)throw createError('INVALID_ARGUMENT','Unknown PostgreSQL isolation level');
    return 'BEGIN'+(text?' ISOLATION LEVEL'+text:'')+(sourceReadonly||context.readOnly?' READ ONLY':expectation?' READ WRITE':'');
}
