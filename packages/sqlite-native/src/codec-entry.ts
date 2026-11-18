import './codec-platform';
import { decodeLogicalValue, logicalIdentity } from '../../../src/core/runtime/value-codec';

function rejectDuplicateKeys(text: string): void {
    // JSON syntax has already been validated by the shared decoder. Inspect object keys
    // before accepting a value whose duplicate keys JSON.parse would silently collapse.
    const containers: Array<Set<string> | undefined> = [];
    for (let index = 0; index < text.length; index++) {
        const character = text[index];
        if (character === '{') containers.push(new Set());
        else if (character === '[') containers.push(undefined);
        else if (character === '}' || character === ']') containers.pop();
        else if (character === '"') {
            const start = index;
            while (++index < text.length && text[index] !== '"') {
                if (text[index] === '\\') index++;
            }
            let next = index + 1;
            while (/\s/.test(text[next] ?? '') && next < text.length) next++;
            if (text[next] !== ':') continue;
            const key = JSON.parse(text.slice(start, index + 1)) as string;
            const keys = containers[containers.length - 1]!;
            if (keys.has(key)) throw Object.assign(new Error('Duplicate document key'), { code: 'VALUE_DECODE_FAILED' });
            keys.add(key);
        }
    }
}

function documentIdentity(text: string): string {
    const document = decodeLogicalValue(text);
    rejectDuplicateKeys(text);
    if (!document || typeof document !== 'object' || Array.isArray(document)
        || Object.getPrototypeOf(document) !== Object.prototype
        || !Object.prototype.hasOwnProperty.call(document, '_id')) {
        throw Object.assign(new Error('Document identity is required'), { code: 'VALUE_DECODE_FAILED' });
    }
    return logicalIdentity((document as { _id: unknown })._id);
}

Object.defineProperty(globalThis, '__msqCodec', {
    value: Object.freeze({ documentIdentity }),
});
