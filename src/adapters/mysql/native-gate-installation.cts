import type {MySQLNativeGateInstallation} from '../../types/internal/mysql-native-gate';

const installations = new WeakMap<object, MySQLNativeGateInstallation<object>>();
const installing = new WeakSet<object>();

/** Coordinate the one real driver prototype without merging SQL authority.
 * An incomplete or reentrant installation never becomes an admitted record. */
function use<State extends object>(prototype: object, install: () => MySQLNativeGateInstallation<State>): MySQLNativeGateInstallation<State> | undefined {
    const current = installations.get(prototype);
    if (current) return current as MySQLNativeGateInstallation<State>;
    if (installing.has(prototype)) return undefined;
    installing.add(prototype);
    try {
        const result = Object.freeze(install());
        installations.set(prototype, result);
        return result;
    } finally { installing.delete(prototype); }
}

// Both formats resolve this exact CJS asset. No global/process registry and no
// Root, SourceBinding, business unit, or approval capabilities are stored here.
export = Object.freeze({use});
