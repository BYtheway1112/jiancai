import crypto from 'node:crypto';
import net from 'node:net';
import type { Method } from '../contracts/index.js';
import type { IpcResponseEnvelope } from './ipc.js';
import { BridgeError, getHome, getSocketPath } from './security.js';

export type CallOptions = {
    home?: string;
    socketPath?: string;
    timeoutMs?: number;
};

export async function call(
    method: Method,
    args: Record<string, unknown> = {},
    options?: CallOptions,
): Promise<any> {
    const home = getHome(options?.home);
    const socketPath = options?.socketPath ?? getSocketPath(home);
    const waitMs = typeof args?.waitMs === 'number' && Number.isFinite(args.waitMs) ? args.waitMs : 0;
    const timeoutMs = options?.timeoutMs ?? Math.max(30_000, waitMs + 15_000);
    const id = crypto.randomUUID();

    return new Promise((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        let settled = false;
        let buffer = '';

        const finish = (err: unknown, value?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            if (err) reject(err);
            else resolve(value);
        };

        const timer = setTimeout(() => {
            finish(new BridgeError('ipc_timeout', `IPC call "${method}" timed out`));
        }, timeoutMs);
        timer.unref?.();

        socket.setEncoding('utf8');

        socket.once('connect', () => {
            const payload = JSON.stringify({ id, method, args }) + '\n';
            socket.write(payload);
        });

        socket.on('data', (chunk: string) => {
            buffer += chunk;
            const nl = buffer.indexOf('\n');
            if (nl === -1) return;
            const line = buffer.slice(0, nl).trim();
            if (!line) return;
            try {
                const resp = JSON.parse(line) as IpcResponseEnvelope;
                if (resp.ok) {
                    finish(null, resp.result);
                } else {
                    finish(new BridgeError(
                        resp.error?.code || 'ipc_error',
                        resp.error?.message || 'Service returned an error',
                        resp.error?.details,
                    ));
                }
            } catch {
                finish(new BridgeError('invalid_response', 'Malformed IPC response from service'));
            }
        });

        socket.once('error', (err: NodeJS.ErrnoException) => {
            if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
                finish(new BridgeError('service_unavailable', 'jiancai service is not running'));
            } else {
                finish(new BridgeError('ipc_error', `IPC connection failed: ${err.code || err.message}`));
            }
        });

        socket.once('close', () => {
            if (!settled) {
                finish(new BridgeError('ipc_closed', 'IPC connection closed before receiving a response'));
            }
        });
    });
}
