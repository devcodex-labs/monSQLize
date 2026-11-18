// This build-time replacement runs only inside the isolated codec VM.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function isDate(value: unknown): value is Date {
    try { Date.prototype.getTime.call(value); return true; }
    catch { return false; }
}

export function isBytes(value: unknown): value is Uint8Array { return value instanceof Uint8Array; }
export function isRegExp(value: unknown): value is RegExp { return value instanceof RegExp; }
export function isCodecResourceFailure(error: unknown): boolean {
    return error instanceof Error && (error.message === 'out of memory' || error.message === 'stack overflow');
}
export function isPlainObject(value: object): boolean {
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === null || prototype === Object.prototype;
}

export function encodeBase64(bytes: Uint8Array): string {
    const output: string[] = [];
    for (let index = 0; index < bytes.length; index += 3) {
        const first = bytes[index];
        const second = bytes[index + 1];
        const third = bytes[index + 2];
        output.push(alphabet[first >> 2], alphabet[((first & 3) << 4) | ((second ?? 0) >> 4)],
            second === undefined ? '=' : alphabet[((second & 15) << 2) | ((third ?? 0) >> 6)],
            third === undefined ? '=' : alphabet[third & 63]);
    }
    return output.join('');
}

export function decodeBase64(value: string): Uint8Array {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
        throw new TypeError('Invalid base64 input');
    }
    const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
    const bytes = new Uint8Array(value.length / 4 * 3 - padding);
    let offset = 0;
    for (let index = 0; index < value.length; index += 4) {
        const bits = (alphabet.indexOf(value[index]) << 18) | (alphabet.indexOf(value[index + 1]) << 12)
            | (Math.max(0, alphabet.indexOf(value[index + 2])) << 6) | Math.max(0, alphabet.indexOf(value[index + 3]));
        bytes[offset++] = bits >> 16;
        if (offset < bytes.length) bytes[offset++] = bits >> 8;
        if (offset < bytes.length) bytes[offset++] = bits;
    }
    if (encodeBase64(bytes) !== value) throw new TypeError('Noncanonical base64 input');
    return bytes;
}

function utf8(value: string): Uint8Array {
    const bytes: number[] = [];
    for (let index = 0; index < value.length; index++) {
        let code = value.codePointAt(index)!;
        if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
        if (code > 0xffff) index++;
        if (code < 0x80) bytes.push(code);
        else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
        else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
        else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
    return new Uint8Array(bytes);
}

export function identityText(value: string): string {
    return encodeBase64(utf8(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// BSON's browser entry uses these two web primitives for binary EJSON payloads.
Object.assign(globalThis, {
    atob(value: string): string {
        const characters: string[] = [];
        for (const byte of decodeBase64(value)) characters.push(String.fromCharCode(byte));
        return characters.join('');
    },
    btoa(value: string): string {
        const bytes = new Uint8Array(value.length);
        for (let index = 0; index < value.length; index++) {
            const code = value.charCodeAt(index);
            if (code > 255) throw new TypeError('Invalid binary string');
            bytes[index] = code;
        }
        return encodeBase64(bytes);
    },
});
