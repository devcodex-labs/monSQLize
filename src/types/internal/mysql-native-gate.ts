/** Shared only across the two formats of one installed package. Source,
 * transaction and installation approval registries are deliberately absent. */
export interface MySQLNativeGateInstallation<State extends object> {
    readonly records: WeakMap<object, State>;
    readonly originals: Readonly<Record<string, (...args: any[]) => any>>;
    readonly addCommandHook: (...args: any[]) => any;
    readonly packetHook: (...args: any[]) => any;
}
