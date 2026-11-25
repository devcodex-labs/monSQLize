import { createError } from '../../core/errors';
import { installationDetails, installationApprovalFacts, authenticateInstalledSource, type LocalInstallation } from './catalog';
import type { Resource } from './resources';
export interface InstallationScope { readonly pool: string | null; readonly database: string }
function name(value:unknown,selection=false):asserts value is string{if(typeof value!=='string'||!value.length||!selection&&!value.trim()||value.includes('\0'))throw createError('INVALID_ARGUMENT','Invalid internal PostgreSQL installation scope');}
function key(scope:InstallationScope):string{name(scope.database,true);if(scope.pool!==null)name(scope.pool);return JSON.stringify([scope.pool,scope.database]);}
/** Internal installer/entry closure only. A locator key carries no proof. */
export class PostgreSQLInstallationRegistry {
    #entries=new Map<string,LocalInstallation>();
    registerAll(entries:readonly {readonly scope:InstallationScope;readonly receipt:LocalInstallation}[]):void{
        const next=new Map(this.#entries);
        for(const entry of entries){installationDetails(entry.receipt);const locator=key(entry.scope);if(next.has(locator))throw createError('MAPPING_INVALID','Approved PostgreSQL scope is already registered');next.set(locator,entry.receipt);}
        this.#entries=next;
    }
    assertSupportedPools(pools:readonly (string|null)[]):void{
        for(const locator of this.#entries.keys()){const [pool]=JSON.parse(locator) as [string|null,string];if(!pools.includes(pool))throw createError('MAPPING_INVALID','Approved PostgreSQL pool has no actual admission',{reason:'INSTALLATION_SCOPE_UNMATCHED'});}
    }
    assertPoolConsumed(pool:string|null,databases:ReadonlySet<string>):void{
        for(const locator of this.#entries.keys()){const [selected,database]=JSON.parse(locator) as [string|null,string];if(selected===pool&&!databases.has(database))throw createError('MAPPING_INVALID','Approved PostgreSQL database has no actual admission',{reason:'INSTALLATION_SCOPE_UNMATCHED'});}
    }
    register(scope:InstallationScope,receipt:LocalInstallation):void{
        installationDetails(receipt);const locator=key(scope);const old=this.#entries.get(locator);
        if(old&&old!==receipt)throw createError('INVALID_OPERATION','Approved PostgreSQL scope is already registered');this.#entries.set(locator,receipt);
    }
    revoke(scope:InstallationScope,receipt:LocalInstallation):void{const locator=key(scope);if(this.#entries.get(locator)!==receipt)throw createError('INVALID_OPERATION','Installation registration has no matching private receipt');this.#entries.delete(locator);}
    selected(pool:string|null,databases:readonly string[],schema:string):LocalInstallation|undefined{
        let selected:LocalInstallation|undefined;let identity:string|undefined;
        for(const database of databases){const current=this.#entries.get(key({pool,database}));if(!current)continue;const observed=installationDetails(current);if(observed.schema!==schema)throw createError('MAPPING_INVALID','Approved PostgreSQL registration belongs to another physical schema');const value=JSON.stringify(installationApprovalFacts(current));if(identity!==undefined&&identity!==value)throw createError('MAPPING_INVALID','One injected PostgreSQL lease has conflicting installation approvals');selected=current;identity=value;}
        return selected;
    }
    async authenticate(resource:Resource,pool:string|null,databases:readonly string[]){const receipt=this.selected(pool,databases,resource.info.schema);if(!receipt)return undefined;return{source:await authenticateInstalledSource(resource,receipt),authority:receipt};}
}
