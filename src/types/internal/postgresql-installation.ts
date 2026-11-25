import type {WindowsLocalApprovalRecord} from '../../core/platform/windows-local-peer';
export interface PostgreSQLInstallationManifest {
    readonly version:2;readonly dataDirectory:string;readonly anchor:string;readonly systemId:string;
    readonly databaseOid:string;readonly schemaOid:string;readonly sourceGeneration:string;
    readonly sourceOid:string;readonly catalogOid:string;readonly functionOid:string;readonly functionOwner:string;readonly schema:string;
    readonly localApproval:WindowsLocalApprovalRecord;
}
export interface PostgreSQLInstallationSession{readonly kind:'postgresql-installation-session'}
