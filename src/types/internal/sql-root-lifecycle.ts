/** Entry-owned lifecycle coordination. This carries no database authority or
 * caller configuration and does not replace backend source/unit ownership. */
export interface SqlRootLifecycle {
    beforeAdmission?(): void;
    closeRequested?(): void | Promise<void>;
}
