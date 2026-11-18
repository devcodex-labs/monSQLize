import { decodeLogicalValue, encodeLogicalValue } from '../runtime/value-codec';

export interface LogicalEqualityCriterion {
    readonly path: readonly string[];
    readonly encoded: string;
}

/** Exact-value primitive shared by the document and table vertical slices. Operator compilation is separate. */
export function snapshotLogicalEquality(query: Readonly<Record<string, unknown>>): readonly LogicalEqualityCriterion[] {
    const snapshot = decodeLogicalValue(encodeLogicalValue(query)) as Record<string, unknown>;
    return Object.freeze(Object.entries(snapshot).map(([name, value]) => Object.freeze({ path: Object.freeze(name.split('.')), encoded: encodeLogicalValue(value) })));
}

export function matchesLogicalEquality(document: Record<string, unknown>, criteria: readonly LogicalEqualityCriterion[]): boolean {
    return criteria.every(criterion => {
        let value: unknown = document;
        for (const field of criterion.path) {
            if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, field)) { value = undefined; break; }
            value = (value as Record<string, unknown>)[field];
        }
        return encodeLogicalValue(value) === criterion.encoded;
    });
}
