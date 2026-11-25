import type { SqlExecution } from '../../core/runtime/sql-port';
export interface PostgreSQLGuardOperation {
    readonly opcode: string;
    readonly schema: string;
    readonly table: string | null;
    readonly key: string | null;
    readonly access: 'read' | 'write';
}
export interface PostgreSQLGuardExecution extends SqlExecution {
    readonly guard?: PostgreSQLGuardOperation;
    readonly ddlGuard?: boolean;
    readonly businessDispatch?: boolean;
    readonly cleanupControl?: boolean;
}
