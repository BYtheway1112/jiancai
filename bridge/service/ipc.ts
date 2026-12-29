import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type { Method } from '../contracts/index.js';
import { ipcRequestSchema, methodSchemas } from './schemas.js';
import { BridgeError, safeError } from './security.js';

const MAX_IPC_LINE_BYTES = 1024 * 1024; // 1 MiB

function isNamedPipePath(value: string): boolean {
    return value.startsWith('\\\\.\\pipe\\');
}

export type IpcHandler = (method: Method, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

export type IpcResponseEnvelope =
    | { id: string; ok: true; result: unknown }
    | { id: string; ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

export class IpcServer {
    private server: net.Server | null = null;
    private readonly sockets = new Set<net.Socket>();
    private readonly socketPath: string;
    private readonly handler: IpcHandler;

    constructor(socketPath: string, handler: IpcHandler) {
        this.socketPath = socketPath;
        this.handler = handler;
    }

    async listen(): Promise<void> {
        const namedPipe = isNamedPipePath(this.socketPath);
        if (!namedPipe) await fsp.mkdir(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
        await this.cleanupStaleSocket();

        this.server = net.createServer(socket => {
            this.sockets.add(socket);
            let buffer = '';

            socket.setEncoding('utf8');
            socket.on('data', (chunk: string) => {
                buffer += chunk;
                if (Buffer.byteLength(buffer, 'utf8') > MAX_IPC_LINE_BYTES) {
                    this.writeResponse(socket, {
                        id: '',
                        ok: false,
                        error: { code: 'payload_too_large', message: 'IPC request exceeds size limit' },
                    });
                    socket.destroy();
                    return;
                }
                let idx: number;
                while ((idx = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;
                    void this.handleLine(socket, line);
                }
            });

            socket.on('close', () => {
                this.sockets.delete(socket);
            });
            socket.on('error', () => {
                this.sockets.delete(socket);
            });
        });

        await new Promise<void>((resolve, reject) => {
            const onError = (err: Error) => {
                this.server?.off('listening', onListening);
                reject(err);
            };
            const onListening = () => {
                this.server?.off('error', onError);
                resolve();
            };
            this.server!.once('error', onError);
            this.server!.once('listening', onListening);
            this.server!.listen(this.socketPath);
        });

        if (!namedPipe) {
            try {
                await fsp.chmod(this.socketPath, 0o600);
            } catch { /* ignore */ }
        }
    }

    private async cleanupStaleSocket(): Promise<void> {
        if (isNamedPipePath(this.socketPath)) {
            const alive = await this.probeEndpoint();
            if (alive) throw new BridgeError('already_running', 'Another jiancai service instance is already listening');
            return;
        }
        try {
            if (!(await fsp.lstat(this.socketPath)).isSocket()) throw new BridgeError('ipc_conflict','IPC path is occupied by another file');
        } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
            throw err;
        }
        // Probe if another daemon is actively listening.
        const alive = await this.probeEndpoint();
        if (alive) {
            throw new BridgeError('already_running', 'Another jiancai service instance is already listening');
        }
        try {
            await fsp.unlink(this.socketPath);
        } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        }
    }

    private probeEndpoint(): Promise<boolean> {
        return new Promise<boolean>(resolve => {
            const client = net.createConnection(this.socketPath);
            const timer = setTimeout(() => {
                client.destroy();
                resolve(false);
            }, 500);
            client.once('connect', () => {
                clearTimeout(timer);
                client.destroy();
                resolve(true);
            });
            client.once('error', () => {
                clearTimeout(timer);
                resolve(false);
            });
        });
    }

    private async handleLine(socket: net.Socket, line: string): Promise<void> {
        let reqId = '';
        try {
            let parsedJson: unknown;
            try {
                parsedJson = JSON.parse(line);
            } catch {
                throw new BridgeError('invalid_json', 'IPC payload is not valid JSON');
            }
            const envelope = ipcRequestSchema.safeParse(parsedJson);
            if (!envelope.success) {
                throw new BridgeError('invalid_request', 'Invalid IPC request envelope');
            }
            reqId = envelope.data.id;
            const method = envelope.data.method as Method;
            const argSchema = methodSchemas[method];
            const validated = argSchema.safeParse(envelope.data.args ?? {});
            if (!validated.success) {
                const issue = validated.error.issues[0];
                const field = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
                throw new BridgeError('invalid_args', `${field}${issue?.message ?? 'Invalid arguments'}`);
            }
            const controller = new AbortController();
            const cancel = () => controller.abort();
            socket.once('close', cancel);
            try {
                const result = await this.handler(method, validated.data as Record<string, unknown>, controller.signal);
                this.writeResponse(socket, { id: reqId, ok: true, result });
            } finally {
                socket.off('close', cancel);
            }
        } catch (err: unknown) {
            this.writeResponse(socket, { id: reqId, ok: false, error: safeError(err) });
        }
    }

    private writeResponse(socket: net.Socket, payload: IpcResponseEnvelope): void {
        if (socket.destroyed || !socket.writable) return;
        try {
            socket.write(JSON.stringify(payload) + '\n');
        } catch { /* ignore broken pipe */ }
    }

    async close(): Promise<void> {
        for (const s of this.sockets) {
            s.destroy();
        }
        this.sockets.clear();
        if (this.server) {
            const srv = this.server;
            this.server = null;
            await new Promise<void>(resolve => srv.close(() => resolve()));
        }
        if (!isNamedPipePath(this.socketPath)) {
            try {
                await fsp.unlink(this.socketPath);
            } catch { /* ignore */ }
        }
    }
}
