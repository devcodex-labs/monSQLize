import type { SqlExecutionContext, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { validateLockedCatalog, type LocalInstallation } from './catalog';
import { isConnectionLocalCatalog, validateConnectionLocalCatalog, type ConnectionLocalCatalog } from './local-catalog';
import type { Resource } from './resources';
export type CatalogAuthority = LocalInstallation | ConnectionLocalCatalog;
export async function validateCatalogAuthority(resource: Resource, unit: SqlUnitOfWork, context: SqlExecutionContext, authority: CatalogAuthority, write: boolean, target?: string): Promise<boolean> {
    if (isConnectionLocalCatalog(authority)) return validateConnectionLocalCatalog(resource,unit,context,authority,write,target);
    await validateLockedCatalog(resource,unit,context,authority as LocalInstallation,write); return true;
}
