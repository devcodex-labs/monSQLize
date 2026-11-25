import type MonSQLize from './monsqlize';
import type {PostgreSQLEndpoint} from './sql-server';

/** Explicit local PostgreSQL administration. These fields are not Root config. */
export interface InstallLocalPostgreSQLOptions {
    endpoint:PostgreSQLEndpoint;
    schema:string;
    businessRole:string;
    approvedDataDirectory:string;
    approvedExecutable:string;
    manifestPath:string;
    /** Default false. Grants only the separate installed-attestation marker. */
    grantInstalledAuthorization?:boolean;
    signal?:AbortSignal;
    /** One entire-call deadline; default 10000, integer 1..300000 milliseconds. */
    connectTimeoutMS?:number;
}
export interface ResumeLocalPostgreSQLOptions extends InstallLocalPostgreSQLOptions {
    installationId:string;
}
export interface LocalInstallationScope {readonly pool:string|null;readonly database:string}
export interface PostgreSQLBootstrapInstallation {
    readonly type:'postgresql';
    readonly manifestPath:string;
    readonly scopes:readonly LocalInstallationScope[];
}
export interface BootstrapLocalInstallationsOptions {
    readonly installations:readonly PostgreSQLBootstrapInstallation[];
    readonly signal?:AbortSignal;
    /** One entire-call deadline; default 10000, integer 1..300000 milliseconds. */
    readonly timeoutMS?:number;
}

/** Install an explicitly approved local catalog, retaining recovery intent on failure.
 * Server module deployment and business connection admission remain separate.
 * @param options Administrative endpoint, target and explicit local approvals.
 * @returns A promise fulfilled after confirmed commit, publication and cleanup.
 * @throws A standard SDK error with actual phase/outcome and recovery details.
 * @since v3.6.0
 */
export declare function installLocalPostgreSQL(options:InstallLocalPostgreSQLOptions):Promise<void>;
/** Recover the original installation using fresh native, OS and old-owner proof.
 * @param options Original target/approval plan and its installationId.
 * @returns A promise fulfilled after publication or a verified idempotent result.
 * @throws A standard SDK error; conflicting reserved objects are never adopted.
 * @since v3.6.0
 */
export declare function resumeLocalPostgreSQL(options:ResumeLocalPostgreSQLOptions):Promise<void>;
/** Bind explicit local approvals to this exact PostgreSQL Root before admission.
 * @param root Actual Root from the same package and module format.
 * @param options Complete approval files and logical scopes, published atomically.
 * @returns A promise fulfilled after complete validation and registration.
 * @throws A standard SDK error; failed explicit bootstrap cannot fall back silently.
 * @since v3.6.0
 */
export declare function bootstrapLocalInstallations(root:MonSQLize<'postgresql'>,options:BootstrapLocalInstallationsOptions):Promise<void>;
