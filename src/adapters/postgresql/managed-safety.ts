import { createError } from '../../core/errors';

function stale(): never { throw createError('MAPPING_STALE', 'PostgreSQL managed relation has unqualified native dependencies'); }
function rows(value: unknown, width: number): string[][] {
    if (!Array.isArray(value) || value.some(row => !Array.isArray(row) || row.length !== width || row.some(cell => cell !== null && typeof cell !== 'string'))) stale();
    return value as string[][];
}
/** Metadata originates from the fixed native path, after real namespace and
 * relation protection. Do not evaluate or deparse unknown application code. */
export function checkPostgreSQLManagedSafety(raw: unknown): void {
    let value: unknown; try { value = typeof raw === 'string' ? JSON.parse(raw) : undefined; } catch { stale(); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) stale();
    const detail = value as Record<string, unknown>, base = rows(detail.base, 10), attributes = rows(detail.attributes, 13);
    const constraints = rows(detail.constraints, 10), indexes = rows(detail.indexes, 17), opclasses = rows(detail.opclasses, 4);
    const relation = base[0];
    if (base.length !== 1 || !relation || relation[1] !== 'r' || relation[2] !== 'p' || relation[3] !== 'f' || relation[4] !== 'f'
        || relation[5] !== 'f' || relation[6] !== '2' || relation[7] !== 'f' || relation[8] !== 'f' || relation[9] !== '0' || !indexes.length) stale();
    if (attributes.some((column, index) => column[0] !== String(index + 1) || column[3] !== 't' || column[4] !== 'f' || column[5] !== ''
        || column[6] !== 'f' || column[7] !== '' || column[8] !== '-1' || !['0','100','950','951'].includes(column[9]!) || column[10] !== '0'
        || column[11] !== 'f' || column[12] !== 't' || column[1] === 'physical_name' && column[9] !== '950')) stale();
    if (constraints.some(constraint => constraint[2] !== 't' || constraint[3] !== 'f' || constraint[4] !== 'f' || constraint[5] !== 't'
        || constraint[6] !== 't' || constraint[7] !== '0' || constraint[1] === 'UNQUALIFIED CONSTRAINT')) stale();
    for (const index of indexes) {
        if (index[1] !== '403' || index[2] !== 't' || index[3] !== 't' || index[4] !== 't' || index[7] !== 't' || index[8] !== 't'
            || index[9] !== 'f' || index[10] !== 't' || !/^[1-9][0-9]*(?: [1-9][0-9]*)*$/.test(index[13]!)
            || index[13]!.split(' ').some(key => Number(key) > attributes.length) || !index[15]
            || index[15].split(' ').some(collation => !['0','100','950','951'].includes(collation))) stale();
    }
    if (!opclasses.length || opclasses.some(opclass => opclass[1] == null || !/^[0-9]+$/.test(opclass[1]) || BigInt(opclass[1]) >= 16384n || opclass[2] !== '11')) stale();
}
