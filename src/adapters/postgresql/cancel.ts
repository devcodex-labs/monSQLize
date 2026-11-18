import * as net from 'node:net';
import * as tls from 'node:tls';
import type { NativeClient } from './driver-protocol';

export interface CancelDelivery { readonly sent: boolean; readonly closed: boolean; readonly reason?: string }
/** Separate CancelRequest transport; its closure is never cancellation acknowledgement. */
export function sendCancel(client: NativeClient, stillCurrent: () => boolean, timeoutMS = 500): Promise<CancelDelivery> {
    const original = client.connection.stream;
    const host = original.remoteAddress; const port = original.remotePort; const pid = client.processID; const secret = client.secretKey;
    if (!host || typeof port !== 'number' || !Number.isInteger(port) || typeof pid !== 'number' || !Number.isInteger(pid)
        || typeof secret !== 'number' || !Number.isInteger(secret)) return Promise.resolve({ sent: false, closed: false, reason: 'CANCEL_PEER_OR_PROTOCOL_UNPROVEN' });
    const payload = Buffer.alloc(16);
    payload.writeInt32BE(16, 0); payload.writeInt32BE(80877102, 4); payload.writeInt32BE(pid, 8); payload.writeInt32BE(secret, 12);
    return new Promise(resolve => {
        let stream: net.Socket;
        try { stream = net.createConnection({ host, port }); }
        catch { resolve({ sent: false, closed: false, reason: 'CANCEL_TRANSPORT_UNAVAILABLE' }); return; }
        let sent = false; let done = false; let timedOut = false; let transportFailure: string | undefined;
        const finish = (): void => {
            if (done) return;
            done = true; clearTimeout(timer);
            const reason = timedOut ? 'CANCEL_TRANSPORT_TIMEOUT' : transportFailure;
            resolve({ sent, closed: true, ...(reason ? { reason } : {}) });
        };
        const timer = setTimeout(() => { timedOut = true; stream.destroy(); }, timeoutMS);
        const send = (): void => { if (!stillCurrent()) { stream.destroy(); return; } sent = true; stream.end(payload); };
        const listen = (socket: net.Socket): void => { socket.on('error', () => {}); socket.once('close', finish); };
        listen(stream);
        stream.once('connect', () => {
            if (!original.encrypted) { send(); return; }
            const request = Buffer.alloc(8); request.writeInt32BE(8, 0); request.writeInt32BE(80877103, 4);
            stream.write(request);
            stream.once('data', (response: Buffer) => {
                if (response.length !== 1 || response[0] !== 0x53) { stream.destroy(); return; }
                const source = typeof client.ssl === 'object' ? client.ssl : {};
                try {
                    const secure = tls.connect({ socket: stream, rejectUnauthorized: true,
                        ...(source.ca === undefined ? {} : { ca: source.ca }), ...(source.cert === undefined ? {} : { cert: source.cert }),
                        ...(source.key === undefined ? {} : { key: source.key }), ...(net.isIP(client.host) ? {} : { servername: client.host }),
                        checkServerIdentity: (_name, certificate) => tls.checkServerIdentity(client.host, certificate) });
                    stream = secure; listen(secure); secure.once('secureConnect', send);
                } catch { transportFailure = 'CANCEL_TLS_UNAVAILABLE'; stream.destroy(); }
            });
        });
    });
}
