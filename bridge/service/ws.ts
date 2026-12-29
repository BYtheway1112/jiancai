import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { Binding, CommentReadResult, DiscoverBinding, DiscoverReadResult, Failure, FromChrome, FromService, Platform, TabTakenDetail, WorkMetadata } from '../contracts/index.js';
import { PORT } from '../contracts/index.js';
import { fromChromeSchema } from './schemas.js';
import {
    BridgeError,
    checkDirWritableAndSpace,
    computeHmacProof,
    generateNonce,
    isAllowedMediaUrl,
    isAllowedPageUrl,
    parseExtensionOrigin,
    redactSecrets,
    verifyHmacProof,
    writeAll,
    type PairingState,
} from './security.js';

export const MAX_BINARY_CHUNK_BYTES = 64 * 1024; // 64 KiB per protocol.md
const DEFAULT_RESOLVE_TIMEOUT_MS = 45_000;
const DEFAULT_FETCH_TIMEOUT_MS = 180_000;
const DEFAULT_FETCH_IDLE_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 65_000;
const DEFAULT_MIN_FREE_BYTES = 50 * 1024 * 1024;
const SPACE_CHECK_INTERVAL_BYTES = 4 * 1024 * 1024;
const BACKPRESSURE_HIGH_WATER_BYTES = 512 * 1024;
const BACKPRESSURE_LOW_WATER_BYTES = 128 * 1024;

export class ChromeRequestError extends BridgeError {
    readonly reason: Failure;
    readonly retryAfter?: number;
    readonly tabId?: number;
    readonly detail?: TabTakenDetail;

    constructor(
        reason: Failure,
        message: string,
        options?: { retryAfter?: number; tabId?: number; detail?: TabTakenDetail },
    ) {
        super(reason, message);
        this.name = 'ChromeRequestError';
        this.reason = reason;
        if (options?.retryAfter !== undefined) this.retryAfter = options.retryAfter;
        if (options?.tabId !== undefined) this.tabId = options.tabId;
        if (options?.detail !== undefined) this.detail = options.detail;
    }
}

export type ResolvedSources = {
    binding: Binding;
    tabId: number;
    id: string;
    urls: string[];
    candidates: Array<{ index: number; url: string }>;
    title: string;
    author: string;
    duration?: number;
    mediaType?: 'video'|'image_gallery'|'unknown';
    workMetadata?: WorkMetadata;
    imageUrls?: string[];
};

export type ChromeBridgeOptions = {
    port?: number;
    getPairing: () => PairingState | undefined;
    onPinExtension: (extensionId: string) => Promise<void>;
    resolveTimeoutMs?: number;
    fetchTimeoutMs?: number;
    fetchIdleTimeoutMs?: number;
    heartbeatTimeoutMs?: number;
    minFreeBytes?: number;
};

type ActiveResolve = {
    binding: Binding;
    timer: NodeJS.Timeout;
    resolve: (result: ResolvedSources) => void;
    reject: (err: Error) => void;
};

type ActiveComments = {
    binding: Binding;
    timer: NodeJS.Timeout;
    result: CommentReadResult;
    resolve: (result: CommentReadResult) => void;
    reject: (err: Error) => void;
};

type ActiveDiscovery = {
    binding: DiscoverBinding;
    timer: NodeJS.Timeout;
    result: DiscoverReadResult;
    resolve: (result: DiscoverReadResult) => void;
    reject: (err: Error) => void;
};

type ActiveSync = {
    binding: DiscoverBinding;
    timer: NodeJS.Timeout;
    resolve: (result: Record<string, unknown>) => void;
    reject: (err: Error) => void;
};

export type DiscoverArchiveParams = {
    taskId: string;
    platform: Platform;
    page: string;
    sourcePage?: string;
    mixId?: string;
    kind: 'creator'|'collection'|'series'|'mixed';
    limit: number;
    since?: number;
    until?: number;
    afterWorkId?: string;
    beforeWorkId?: string;
    keyword?: string;
    excludeIds?: string[];
    keywords?: string[];
    contentType?: 'video'|'image';
};

export function buildDiscoverMessage(binding: DiscoverBinding, params: Omit<DiscoverArchiveParams, 'taskId'|'platform'>): Extract<FromService, {type:'discover'}> {
    return {
        ...binding,
        type: 'discover',
        page: params.page,
        ...(params.sourcePage ? {sourcePage: params.sourcePage} : {}),
        ...(params.mixId ? {mixId: params.mixId} : {}),
        kind: params.kind,
        limit: Math.max(1, Math.min(5000, Math.floor(params.limit))),
        ...(params.since !== undefined ? {since: params.since} : {}),
        ...(params.until !== undefined ? {until: params.until} : {}),
        ...(params.afterWorkId ? {afterWorkId: params.afterWorkId} : {}),
        ...(params.beforeWorkId ? {beforeWorkId: params.beforeWorkId} : {}),
        ...(params.keyword ? {keyword: params.keyword} : {}),
        ...(params.excludeIds?.length ? {excludeIds: params.excludeIds.slice(0, 5000)} : {}),
        ...(params.keywords?.length ? {keywords: params.keywords.slice(0, 32)} : {}),
        ...(params.contentType ? {contentType: params.contentType} : {}),
    };
}

type ActiveFetch = {
    binding: Binding;
    tabId: number;
    ws: WebSocket;
    fileHandle: fsp.FileHandle;
    partPath: string;
    partDir: string;
    started: boolean;
    expectedBytes?: number;
    receivedBytes: number;
    inFlightBytes: number;
    sinceSpaceCheck: number;
    pausedForBackpressure: boolean;
    writeChain: Promise<void>;
    aborted: boolean;
    totalTimer: NodeJS.Timeout;
    idleTimer: NodeJS.Timeout;
    resolve: (bytes: number) => void;
    reject: (err: Error) => void;
};

type AuthSession = {
    ws: WebSocket;
    extensionId: string;
    version: string;
    lastSeen: number;
    livenessTimer: NodeJS.Timeout;
    closeReason?: string;
};

function sanitizeDisconnectReason(raw: string | undefined, fallback: string): string {
    const cleaned = redactSecrets(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
    if (!cleaned) return fallback;
    return cleaned.length <= 64 ? cleaned : cleaned.slice(0, 64);
}

function closeCodeReason(code: number, rawReason?: Buffer): string {
    const text = rawReason && rawReason.length > 0 ? rawReason.toString('utf8') : '';
    const sanitized = sanitizeDisconnectReason(text, '');
    if (sanitized) return sanitized;
    switch (code) {
        case 1000: return 'normal_close';
        case 1001: return 'going_away';
        case 1006: return 'abnormal_close';
        default: return `close_${code}`;
    }
}

function bindingMatches(a: Binding, b: Binding): boolean {
    return (
        a.requestId === b.requestId &&
        a.taskId === b.taskId &&
        a.platform === b.platform &&
        a.expectedId === b.expectedId &&
        a.generation === b.generation
    );
}

function matchesDiscovery(a: DiscoverBinding, b: {requestId:string; taskId:string; platform:Platform; generation:number}): boolean {
    return a.requestId === b.requestId && a.taskId === b.taskId && a.platform === b.platform && a.generation === b.generation;
}

function isLoopbackAddress(addr: string | undefined): boolean {
    return addr === '127.0.0.1' || addr === '::ffff:127.0.0.1';
}

export class ChromeBridgeServer extends EventEmitter {
    private httpServer: http.Server | null = null;
    private wss: WebSocketServer | null = null;
    private session: AuthSession | null = null;
    private readonly pendingSockets = new Set<WebSocket>();
    private activeResolve: ActiveResolve | null = null;
    private activeComments: ActiveComments | null = null;
    private activeDiscovery: ActiveDiscovery | null = null;
    private activeSync: ActiveSync | null = null;
    private activeFetch: ActiveFetch | null = null;
    private busy = false;
    private generation = 0;
    private actualPort: number;
    private readonly options: ChromeBridgeOptions;

    constructor(options: ChromeBridgeOptions) {
        super();
        this.options = options;
        this.actualPort = options.port ?? PORT;
    }

    get port(): number {
        return this.actualPort;
    }

    get connected(): boolean {
        return this.session !== null && this.session.ws.readyState === WebSocket.OPEN;
    }

    get extensionInfo(): { connected: boolean; extensionId?: string; version?: string } {
        if (!this.connected || !this.session) {
            return { connected: false };
        }
        return {
            connected: true,
            extensionId: this.session.extensionId,
            version: this.session.version,
        };
    }

    async listen(): Promise<number> {
        this.httpServer = http.createServer((_req, res) => {
            res.statusCode = 404;
            res.end();
        });

        this.wss = new WebSocketServer({
            noServer: true,
            maxPayload: MAX_BINARY_CHUNK_BYTES + 16 * 1024,
        });

        this.httpServer.on('upgrade', (req, socket, head) => {
            const rejectUpgrade = (status: number, reason: string) => {
                socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
                socket.destroy();
            };

            if (!isLoopbackAddress(req.socket.remoteAddress)) {
                rejectUpgrade(403, 'Forbidden');
                return;
            }
            if (req.url !== '/') {
                rejectUpgrade(404, 'Not Found');
                return;
            }
            const pairing = this.options.getPairing();
            if (!pairing) {
                rejectUpgrade(403, 'Not Paired');
                return;
            }
            const extensionId = parseExtensionOrigin(req.headers.origin);
            if (!extensionId) {
                rejectUpgrade(403, 'Invalid Origin');
                return;
            }
            if (pairing.extensionId && pairing.extensionId !== extensionId) {
                rejectUpgrade(403, 'Extension Mismatch');
                return;
            }

            this.wss!.handleUpgrade(req, socket, head, ws => {
                this.handleConnection(ws, extensionId);
            });
        });

        await new Promise<void>((resolve, reject) => {
            this.httpServer!.once('error', reject);
            this.httpServer!.listen(this.actualPort, '127.0.0.1', () => {
                const addr = this.httpServer!.address();
                if (addr && typeof addr === 'object') {
                    this.actualPort = addr.port;
                }
                resolve();
            });
        });

        return this.actualPort;
    }

    disconnectClient(code = 1000, reason = 'unpaired'): void {
        for (const ws of this.pendingSockets) {
            try { ws.close(code, reason); } catch { /* ignore */ }
        }
        this.pendingSockets.clear();
        if (this.session) {
            const ws = this.session.ws;
            this.session.closeReason = reason;
            this.cleanupSession(this.session, new ChromeRequestError('offline', 'Chrome extension disconnected'), reason);
            try { ws.close(code, reason); } catch { /* ignore */ }
        }
    }

    async close(): Promise<void> {
        this.disconnectClient(1001, 'service_stopping');
        if (this.wss) {
            const w = this.wss;
            this.wss = null;
            await new Promise<void>(resolve => w.close(() => resolve()));
        }
        if (this.httpServer) {
            const srv = this.httpServer;
            this.httpServer = null;
            await new Promise<void>(resolve => srv.close(() => resolve()));
        }
    }

    private handleConnection(ws: WebSocket, extensionId: string): void {
        this.pendingSockets.add(ws);
        let stage: 'await_hello' | 'await_auth' | 'ready' = 'await_hello';
        let clientNonce = '';
        let serverNonce = '';
        let version = '';

        const handshakeTimer = setTimeout(() => {
            if (stage !== 'ready') {
                ws.close(1008, 'handshake_timeout');
            }
        }, HANDSHAKE_TIMEOUT_MS);
        handshakeTimer.unref?.();

        ws.on('message', (data: RawData, isBinary: boolean) => {
            if (stage !== 'ready') {
                if (isBinary) {
                    ws.close(1008, 'unexpected_binary');
                    return;
                }
                const msg = this.parseTextMessage(data);
                if (!msg) {
                    ws.close(1008, 'invalid_frame');
                    return;
                }
                if (stage === 'await_hello') {
                    if (msg.type !== 'hello') {
                        ws.close(1008, 'expected_hello');
                        return;
                    }
                    const pairing = this.options.getPairing();
                    if (!pairing || (pairing.extensionId && pairing.extensionId !== extensionId)) {
                        ws.close(1008, 'unpaired');
                        return;
                    }
                    clientNonce = msg.nonce;
                    version = msg.version;
                    do {
                        serverNonce = generateNonce();
                    } while (serverNonce === clientNonce);
                    const proof = computeHmacProof(pairing.secret, 'server', clientNonce, serverNonce, extensionId);
                    stage = 'await_auth';
                    this.sendJson(ws, { type: 'challenge', nonce: serverNonce, proof });
                    return;
                }
                if (stage === 'await_auth') {
                    if (msg.type !== 'auth') {
                        ws.close(1008, 'expected_auth');
                        return;
                    }
                    const pairing = this.options.getPairing();
                    if (!pairing || (pairing.extensionId && pairing.extensionId !== extensionId)) {
                        ws.close(1008, 'unpaired');
                        return;
                    }
                    const expected = computeHmacProof(pairing.secret, 'client', clientNonce, serverNonce, extensionId);
                    if (!verifyHmacProof(expected, msg.proof)) {
                        ws.close(1008, 'auth_failed');
                        return;
                    }
                    clearTimeout(handshakeTimer);
                    stage = 'ready';
                    this.pendingSockets.delete(ws);
                    void this.promoteSession(ws, extensionId, version);
                    return;
                }
                return;
            }

            if (!this.session || this.session.ws !== ws) {
                ws.close(1008, 'superseded');
                return;
            }
            this.session.lastSeen = Date.now();

            if (isBinary) {
                this.handleBinaryFrame(data);
                return;
            }
            const msg = this.parseTextMessage(data);
            if (!msg) {
                this.abortActiveFetch(new ChromeRequestError('blocked_download', 'Unexpected invalid JSON frame from Chrome'));
                return;
            }
            this.handleAuthenticatedMessage(ws, msg);
        });

        ws.on('close', (code: number, reasonBuf: Buffer) => {
            clearTimeout(handshakeTimer);
            this.pendingSockets.delete(ws);
            if (this.session && this.session.ws === ws) {
                const reason = this.session.closeReason ?? closeCodeReason(code, reasonBuf);
                this.cleanupSession(this.session, new ChromeRequestError('offline', 'Chrome extension disconnected'), reason);
            }
        });

        ws.on('error', () => {
            clearTimeout(handshakeTimer);
            this.pendingSockets.delete(ws);
            if (this.session && this.session.ws === ws) {
                const reason = this.session.closeReason ?? 'socket_error';
                this.cleanupSession(this.session, new ChromeRequestError('offline', 'Chrome WebSocket error'), reason);
            }
        });
    }

    private async promoteSession(ws: WebSocket, extensionId: string, version: string): Promise<void> {
        const pairing = this.options.getPairing();
        if (!pairing) {
            ws.close(1008, 'unpaired');
            return;
        }
        if (!pairing.extensionId) {
            try {
                await this.options.onPinExtension(extensionId);
            } catch {
                ws.close(1011, 'pin_failed');
                return;
            }
        } else if (pairing.extensionId !== extensionId) {
            ws.close(1008, 'extension_mismatch');
            return;
        }
        if (ws.readyState !== WebSocket.OPEN) return;

        if (this.session && this.session.ws !== ws) {
            const old = this.session;
            old.closeReason = 'replaced';
            this.cleanupSession(old, new ChromeRequestError('offline', 'Replaced by reconnected Chrome session'), 'replaced');
            try { old.ws.close(1000, 'replaced'); } catch { /* ignore */ }
        }

        const heartbeatTimeoutMs = this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
        const livenessTimer = setInterval(() => {
            if (!this.session || this.session.ws !== ws) return;
            if (Date.now() - this.session.lastSeen > heartbeatTimeoutMs) {
                this.session.closeReason = 'heartbeat_timeout';
                ws.terminate();
            }
        }, Math.min(20_000, Math.max(1_000, Math.floor(heartbeatTimeoutMs / 3))));
        livenessTimer.unref?.();

        this.session = {
            ws,
            extensionId,
            version,
            lastSeen: Date.now(),
            livenessTimer,
        };
        this.sendJson(ws, { type: 'ready' });
        this.emit('connected', { extensionId, version, connectedAt: new Date().toISOString() });
    }

    private cleanupSession(session: AuthSession, err: Error, disconnectReason = 'disconnected'): void {
        clearInterval(session.livenessTimer);
        if (this.session !== session) {
            return;
        }
        this.session = null;
        if (this.activeResolve) {
            const pending = this.activeResolve;
            this.activeResolve = null;
            clearTimeout(pending.timer);
            pending.reject(err);
        }
        if (this.activeComments) {
            const pending = this.activeComments;
            this.activeComments = null;
            clearTimeout(pending.timer);
            pending.reject(err);
        }
        if (this.activeDiscovery) {
            const pending = this.activeDiscovery;
            this.activeDiscovery = null;
            clearTimeout(pending.timer);
            pending.reject(err);
        }
        if (this.activeFetch) {
            this.abortActiveFetch(err);
        }
        this.emit('disconnected', {
            reason: sanitizeDisconnectReason(disconnectReason, 'disconnected'),
            disconnectedAt: new Date().toISOString(),
        });
    }

    private parseTextMessage(data: RawData): FromChrome | undefined {
        try {
            const text = typeof data === 'string'
                ? data
                : Buffer.isBuffer(data)
                    ? data.toString('utf8')
                    : Buffer.concat(data as Buffer[]).toString('utf8');
            const parsed = JSON.parse(text);
            const validated = fromChromeSchema.safeParse(parsed);
            if (!validated.success) return undefined;
            return validated.data;
        } catch {
            return undefined;
        }
    }

    private sendJson(ws: WebSocket, msg: FromService): void {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify(msg));
    }

    private resetFetchIdleTimer(fetchState: ActiveFetch): void {
        clearTimeout(fetchState.idleTimer);
        const idleMs = Math.min(
            this.options.fetchIdleTimeoutMs ?? DEFAULT_FETCH_IDLE_TIMEOUT_MS,
            this.options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
        );
        fetchState.idleTimer = setTimeout(() => {
            if (this.activeFetch === fetchState) {
                this.abortActiveFetch(new ChromeRequestError('blocked_download', 'Chrome fetch stalled (idle timeout)'));
            }
        }, idleMs);
        fetchState.idleTimer.unref?.();
    }

    private handleAuthenticatedMessage(ws: WebSocket, msg: FromChrome): void {
        if (msg.type === 'ping') {
            this.sendJson(ws, { type: 'pong' });
            return;
        }
        if (msg.type === 'hello' || msg.type === 'auth') {
            if (this.activeFetch) {
                this.abortActiveFetch(new ChromeRequestError('blocked_download', 'Unexpected handshake frame during fetch'));
            }
            return;
        }

        if (msg.type === 'sources') {
            if (!this.activeResolve || !bindingMatches(this.activeResolve.binding, msg)) {
                return;
            }
            const req = this.activeResolve;
            this.activeResolve = null;
            clearTimeout(req.timer);

            const candidates: Array<{ index: number; url: string }> = [];
            msg.urls.forEach((u, index) => {
                if (isAllowedMediaUrl(u, req.binding.platform)) {
                    candidates.push({ index, url: u });
                }
            });
            req.resolve({
                binding: req.binding,
                tabId: msg.tabId,
                id: msg.id,
                urls: candidates.map(c => c.url),
                candidates,
                title: msg.title,
                author: msg.author,
                ...(msg.duration !== undefined ? { duration: msg.duration } : {}),
                ...(msg.mediaType ? {mediaType: msg.mediaType} : {}),
                ...(msg.workMetadata ? {workMetadata: msg.workMetadata as WorkMetadata} : {}),
                ...(msg.imageUrls ? {imageUrls: msg.imageUrls} : {}),
            });
            return;
        }

        if (msg.type === 'comment_chunk') {
            if (!this.activeComments || !bindingMatches(this.activeComments.binding, msg)) return;
            this.activeComments.result.id = msg.id;
            this.activeComments.result.title = msg.title;
            this.activeComments.result.author = msg.author;
            this.activeComments.result.comments.push(...msg.comments);
            this.activeComments.result.truncated = msg.truncated;
            if (msg.pages !== undefined) this.activeComments.result.pages = msg.pages;
            if (msg.fetchedCount !== undefined) this.activeComments.result.fetchedCount = msg.fetchedCount;
            if (msg.hasMore !== undefined) this.activeComments.result.hasMore = msg.hasMore;
            if (msg.partial !== undefined) this.activeComments.result.partial = msg.partial;
            if (msg.partialReason !== undefined) this.activeComments.result.partialReason = msg.partialReason;
            if (msg.duplicatesRemoved !== undefined) this.activeComments.result.duplicatesRemoved = msg.duplicatesRemoved;
            if (msg.done) {
                const pending = this.activeComments;
                this.activeComments = null;
                clearTimeout(pending.timer);
                pending.resolve(pending.result);
            }
            return;
        }

        if (msg.type === 'discover_chunk') {
            if (!this.activeDiscovery || !matchesDiscovery(this.activeDiscovery.binding, msg)) return;
            this.activeDiscovery.result.sourcePage = msg.sourcePage;
            this.activeDiscovery.result.platform = msg.platform;
            this.activeDiscovery.result.entries.push(...msg.entries);
            this.activeDiscovery.result.pages = msg.pages;
            this.activeDiscovery.result.truncated = msg.truncated;
            if (msg.partial !== undefined) this.activeDiscovery.result.partial = msg.partial;
            if (msg.partialReason !== undefined) this.activeDiscovery.result.partialReason = msg.partialReason;
            if (msg.done) {
                const pending = this.activeDiscovery;
                this.activeDiscovery = null;
                clearTimeout(pending.timer);
                pending.resolve(pending.result);
            }
            return;
        }

        if (msg.type === 'sync_result') {
            if (!this.activeSync || !matchesDiscovery(this.activeSync.binding, msg)) return;
            const pending = this.activeSync;
            this.activeSync = null;
            clearTimeout(pending.timer);
            if (msg.ok) pending.resolve(msg.result || {});
            else pending.reject(new BridgeError('feishu_sync_failed', msg.error || 'Feishu comment sync failed'));
            return;
        }

        if (msg.type === 'error') {
            if (this.activeFetch && bindingMatches(this.activeFetch.binding, msg) && this.activeFetch.tabId === msg.tabId) {
                this.abortActiveFetch(new ChromeRequestError(msg.reason, `Chrome fetch error: ${msg.reason}`, {
                    retryAfter: msg.retryAfter,
                    tabId: msg.tabId,
                    detail: msg.detail,
                }));
                return;
            }
            if (this.activeResolve && bindingMatches(this.activeResolve.binding, msg)) {
                const req = this.activeResolve;
                this.activeResolve = null;
                clearTimeout(req.timer);
                req.reject(new ChromeRequestError(msg.reason, `Chrome resolve error: ${msg.reason}`, {
                    retryAfter: msg.retryAfter,
                    tabId: msg.tabId,
                    detail: msg.detail,
                }));
                return;
            }
            if (this.activeDiscovery && matchesDiscovery(this.activeDiscovery.binding, msg)) {
                this.activeDiscovery.reject(new ChromeRequestError(msg.reason, 'Chrome archive discovery failed'));
                return;
            }
            if (this.activeComments && bindingMatches(this.activeComments.binding, msg)) {
                const pending = this.activeComments;
                this.activeComments = null;
                clearTimeout(pending.timer);
                pending.reject(new ChromeRequestError(msg.reason, `Chrome comment extraction error: ${msg.reason}`, {
                    retryAfter: msg.retryAfter,
                    tabId: msg.tabId,
                    detail: msg.detail,
                }));
                return;
            }
            return;
        }

        if (msg.type === 'begin') {
            if (!this.activeFetch || !bindingMatches(this.activeFetch.binding, msg) || this.activeFetch.tabId !== msg.tabId) {
                return;
            }
            if (this.activeFetch.started) {
                this.abortActiveFetch(new ChromeRequestError('blocked_download', 'Duplicate begin frame during fetch'));
                return;
            }
            this.activeFetch.started = true;
            if (msg.bytes !== undefined) {
                this.activeFetch.expectedBytes = msg.bytes;
            }
            this.resetFetchIdleTimer(this.activeFetch);
            return;
        }

        if (msg.type === 'end') {
            if (!this.activeFetch || !bindingMatches(this.activeFetch.binding, msg) || this.activeFetch.tabId !== msg.tabId) {
                return;
            }
            const fetchState = this.activeFetch;
            if (!fetchState.started) {
                this.abortActiveFetch(new ChromeRequestError('blocked_download', 'Received end frame before begin'));
                return;
            }
            this.activeFetch = null;
            clearTimeout(fetchState.totalTimer);
            clearTimeout(fetchState.idleTimer);
            if (fetchState.pausedForBackpressure) {
                fetchState.pausedForBackpressure = false;
                try { fetchState.ws.resume(); } catch { /* ignore */ }
            }
            void fetchState.writeChain.then(async () => {
                if (fetchState.aborted) return;
                await fetchState.fileHandle.close();
                if (fetchState.receivedBytes === 0 || fetchState.receivedBytes !== msg.bytes) {
                    await fsp.unlink(fetchState.partPath).catch(() => {});
                    fetchState.reject(new ChromeRequestError('blocked_download', 'Browser fetch byte count mismatch'));
                    return;
                }
                if (fetchState.expectedBytes !== undefined && fetchState.expectedBytes !== fetchState.receivedBytes) {
                    await fsp.unlink(fetchState.partPath).catch(() => {});
                    fetchState.reject(new ChromeRequestError('blocked_download', 'Browser fetch truncated relative to begin bytes'));
                    return;
                }
                fetchState.resolve(fetchState.receivedBytes);
            }).catch(async err => {
                await fetchState.fileHandle.close().catch(() => {});
                await fsp.unlink(fetchState.partPath).catch(() => {});
                fetchState.reject(err instanceof Error ? err : new ChromeRequestError('blocked_download', 'Browser fetch write failed'));
            });
        }
    }

    private handleBinaryFrame(data: RawData): void {
        if (!this.activeFetch) {
            return;
        }
        const fetchState = this.activeFetch;
        if (!fetchState.started) {
            this.abortActiveFetch(new ChromeRequestError('blocked_download', 'Unexpected binary frame before begin'));
            return;
        }
        const buf = Buffer.isBuffer(data)
            ? data
            : Array.isArray(data)
                ? Buffer.concat(data)
                : Buffer.from(data);
        if (buf.length > MAX_BINARY_CHUNK_BYTES) {
            this.abortActiveFetch(new ChromeRequestError('blocked_download', 'Binary chunk exceeded 64 KiB limit'));
            return;
        }

        this.resetFetchIdleTimer(fetchState);
        fetchState.receivedBytes += buf.length;
        fetchState.inFlightBytes += buf.length;

        // Apply WS socket backpressure when disk write queue exceeds high-water mark.
        if (!fetchState.pausedForBackpressure && fetchState.inFlightBytes >= BACKPRESSURE_HIGH_WATER_BYTES) {
            fetchState.pausedForBackpressure = true;
            try { fetchState.ws.pause(); } catch { /* ignore */ }
        }

        const minFreeBytes = this.options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
        fetchState.writeChain = fetchState.writeChain.then(async () => {
            if (fetchState.aborted) return;
            fetchState.sinceSpaceCheck += buf.length;
            if (fetchState.sinceSpaceCheck >= SPACE_CHECK_INTERVAL_BYTES) {
                fetchState.sinceSpaceCheck = 0;
                const space = await checkDirWritableAndSpace(fetchState.partDir);
                if (space.freeBytes !== null && space.freeBytes < minFreeBytes) {
                    throw new BridgeError('insufficient_space', 'Insufficient disk space during browser fetch');
                }
            }
            await writeAll(fetchState.fileHandle, buf);
            fetchState.inFlightBytes = Math.max(0, fetchState.inFlightBytes - buf.length);
            if (fetchState.pausedForBackpressure && fetchState.inFlightBytes <= BACKPRESSURE_LOW_WATER_BYTES && !fetchState.aborted) {
                fetchState.pausedForBackpressure = false;
                try { fetchState.ws.resume(); } catch { /* ignore */ }
            }
        }).catch(err => {
            this.abortActiveFetch(err instanceof Error ? err : new ChromeRequestError('blocked_download', 'Disk write error during browser fetch'));
        });
    }

    private abortActiveFetch(err: Error): void {
        const fetchState = this.activeFetch;
        if (!fetchState) return;
        this.activeFetch = null;
        fetchState.aborted = true;
        clearTimeout(fetchState.totalTimer);
        clearTimeout(fetchState.idleTimer);
        if (fetchState.pausedForBackpressure) {
            fetchState.pausedForBackpressure = false;
            try { fetchState.ws.resume(); } catch { /* ignore */ }
        }
        void fetchState.writeChain.finally(async () => {
            await fetchState.fileHandle.close().catch(() => {});
            await fsp.unlink(fetchState.partPath).catch(() => {});
            fetchState.reject(err);
        });
    }

    sendRelease(binding: Binding | DiscoverBinding): void {
        if (this.session && this.session.ws.readyState === WebSocket.OPEN) {
            this.sendJson(this.session.ws, { ...binding, type: 'release' });
        }
    }

    async withBoundSession<T>(
        params: { taskId: string; platform: Platform; expectedId: string; page: string },
        fn: (resolved: ResolvedSources, fetchIndexToPart: (index: number, partPath: string) => Promise<number>) => Promise<T>,
    ): Promise<T> {
        if (!isAllowedPageUrl(params.page, params.platform)) {
            throw new BridgeError('invalid_page', 'Page URL is outside allowed platform boundaries');
        }
        if (!this.connected || !this.session) {
            throw new ChromeRequestError('offline', 'Chrome extension is offline');
        }
        if (this.busy) {
            throw new BridgeError('chrome_busy', 'Another Chrome request is already in progress');
        }

        this.busy = true;
        this.generation += 1;
        const binding: Binding = {
            requestId: crypto.randomUUID(),
            taskId: params.taskId,
            platform: params.platform,
            expectedId: params.expectedId,
            generation: this.generation,
        };

        try {
            const resolved = await this.performResolve(binding, params.page);
            const fetchIndexToPart = async (index: number, partPath: string): Promise<number> => {
                return this.performFetch(binding, resolved.tabId, index, partPath);
            };
            return await fn(resolved, fetchIndexToPart);
        } finally {
            this.sendRelease(binding);
            this.busy = false;
        }
    }

    async inspectWork(params: {taskId: string; platform: Platform; expectedId: string; page: string; signal?: AbortSignal}): Promise<WorkMetadata> {
        params.signal?.throwIfAborted();
        if (!isAllowedPageUrl(params.page, params.platform)) throw new BridgeError('invalid_page', 'Page URL is outside allowed platform boundaries');
        if (!this.connected || !this.session) throw new ChromeRequestError('offline', 'Chrome extension is offline');
        if (this.busy) throw new BridgeError('chrome_busy', 'Another Chrome request is already in progress');
        this.busy = true;
        this.generation += 1;
        const binding: Binding = {requestId: crypto.randomUUID(), taskId: params.taskId, platform: params.platform, expectedId: params.expectedId, generation: this.generation};
        const cancel = () => {
            if (this.activeResolve?.binding.requestId !== binding.requestId) return;
            const pending = this.activeResolve;
            this.activeResolve = null;
            clearTimeout(pending.timer);
            pending.reject(new BridgeError('cancelled', 'Discovery client disconnected'));
        };
        params.signal?.addEventListener('abort', cancel, {once: true});
        try {
            const resolved = await this.performResolve(binding, params.page);
            if (!resolved.workMetadata) throw new BridgeError('metadata_unavailable', '扩展未返回完整作品元数据');
            return resolved.workMetadata;
        } finally {
            params.signal?.removeEventListener('abort', cancel);
            this.sendRelease(binding);
            this.busy = false;
        }
    }

    async extractComments(params: {
        taskId: string;
        platform: Platform;
        expectedId: string;
        page: string;
        limit: number;
        includeReplies: boolean;
    }): Promise<CommentReadResult> {
        if (!isAllowedPageUrl(params.page, params.platform)) {
            throw new BridgeError('invalid_page', 'Page URL is outside allowed platform boundaries');
        }
        if (!this.connected || !this.session) {
            throw new ChromeRequestError('offline', 'Chrome extension is offline');
        }
        if (this.busy) {
            throw new BridgeError('chrome_busy', 'Another Chrome request is already in progress');
        }

        this.busy = true;
        this.generation += 1;
        const binding: Binding = {
            requestId: crypto.randomUUID(),
            taskId: params.taskId,
            platform: params.platform,
            expectedId: params.expectedId,
            generation: this.generation,
        };
        try {
            const ws = this.session.ws;
            const timeoutMs = this.options.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
            return await new Promise<CommentReadResult>((resolve, reject) => {
                const timer = setTimeout(() => {
                    if (this.activeComments?.binding.requestId === binding.requestId) {
                        this.activeComments = null;
                        reject(new ChromeRequestError('blocked_download', 'Chrome comment extraction timed out'));
                    }
                }, Math.max(timeoutMs, 120_000));
                timer.unref?.();
                this.activeComments = {
                    binding,
                    timer,
                    result: {id: params.expectedId, title: '', author: '', comments: [], truncated: false},
                    resolve,
                    reject,
                };
                this.sendJson(ws, {
                    ...binding,
                    type: 'comments',
                    page: params.page,
                    limit: Math.max(1, Math.min(5000, Math.floor(params.limit))),
                    includeReplies: params.includeReplies,
                });
            });
        } finally {
            this.sendRelease(binding);
            this.busy = false;
        }
    }

    async discoverArchive(params: DiscoverArchiveParams & {signal?: AbortSignal}): Promise<DiscoverReadResult> {
        params.signal?.throwIfAborted();
        if (!isAllowedPageUrl(params.page, params.platform)) {
            throw new BridgeError('invalid_page', 'Discovery URL is outside allowed platform boundaries');
        }
        if (!this.connected || !this.session) throw new ChromeRequestError('offline', 'Chrome extension is offline');
        if (this.busy) throw new BridgeError('chrome_busy', 'Another Chrome request is already in progress');
        this.busy = true;
        this.generation += 1;
        const binding: DiscoverBinding = {
            requestId: crypto.randomUUID(),
            taskId: params.taskId,
            platform: params.platform,
            generation: this.generation,
        };
        const cancel = () => {
            if (this.activeDiscovery?.binding.requestId === binding.requestId) {
                this.activeDiscovery.reject(new BridgeError('cancelled', 'Discovery client disconnected'));
            }
        };
        params.signal?.addEventListener('abort', cancel, {once: true});
        try {
            const ws = this.session.ws;
            return await new Promise<DiscoverReadResult>((resolve, reject) => {
                const timer = setTimeout(() => {
                    if (this.activeDiscovery?.binding.requestId === binding.requestId) {
                        this.activeDiscovery = null;
                        reject(new ChromeRequestError('blocked_download', 'Chrome archive discovery timed out'));
                    }
                }, Math.max(this.options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS, 180_000));
                timer.unref?.();
                this.activeDiscovery = {
                    binding,
                    timer,
                    result: {sourcePage: params.page, platform: params.platform, entries: [], pages: 0, truncated: false},
                    resolve,
                    reject,
                };
                this.sendJson(ws, buildDiscoverMessage(binding, params));
            });
        } finally {
            params.signal?.removeEventListener('abort', cancel);
            if (this.activeDiscovery?.binding.requestId === binding.requestId) {
                clearTimeout(this.activeDiscovery.timer);
                this.activeDiscovery = null;
            }
            this.busy = false;
            this.sendRelease(binding);
        }
    }

    async syncComments(command: Extract<FromService, {type:'sync_comments'}>): Promise<Record<string, unknown>> {
        if (!this.connected || !this.session) throw new ChromeRequestError('offline', 'Chrome extension is offline');
        if (this.busy) throw new BridgeError('chrome_busy', 'Another Chrome request is already in progress');
        this.busy = true;
        this.generation += 1;
        const binding: DiscoverBinding = {requestId: crypto.randomUUID(), taskId: command.taskId, platform: command.payload.platform, generation: this.generation};
        try {
            const ws = this.session.ws;
            return await new Promise<Record<string, unknown>>((resolve, reject) => {
                const timer = setTimeout(() => {
                    if (this.activeSync?.binding.requestId === binding.requestId) {
                        this.activeSync = null;
                        reject(new BridgeError('feishu_sync_timeout', 'Feishu comment sync timed out'));
                    }
                }, 180_000);
                timer.unref?.();
                this.activeSync = {binding, timer, resolve, reject};
                this.sendJson(ws, {...binding, type:'sync_comments', targetId:command.targetId, mode:command.mode, uploadFiles:command.uploadFiles, payload:command.payload});
            });
        } finally {
            this.busy = false;
        }
    }

    private performResolve(binding: Binding, page: string): Promise<ResolvedSources> {
        if (!this.connected || !this.session) {
            return Promise.reject(new ChromeRequestError('offline', 'Chrome extension is offline'));
        }
        const ws = this.session.ws;
        const timeoutMs = this.options.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;

        return new Promise<ResolvedSources>((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.activeResolve?.binding.requestId === binding.requestId) {
                    this.activeResolve = null;
                    reject(new ChromeRequestError('blocked_download', 'Chrome resolve timed out'));
                }
            }, timeoutMs);
            timer.unref?.();

            this.activeResolve = { binding, timer, resolve, reject };
            this.sendJson(ws, { ...binding, type: 'resolve', page });
        });
    }

    private async performFetch(binding: Binding, tabId: number, index: number, partPath: string): Promise<number> {
        if (!this.connected || !this.session) {
            throw new ChromeRequestError('offline', 'Chrome extension is offline');
        }
        if (this.activeFetch) {
            throw new BridgeError('fetch_busy', 'Only one browser fetch is allowed at a time');
        }
        const partDir = path.dirname(partPath);
        const minFreeBytes = this.options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
        const space = await checkDirWritableAndSpace(partDir);
        if (!space.writable) {
            throw new BridgeError('insufficient_space', 'Target directory is not writable for browser fetch');
        }
        if (space.freeBytes !== null && space.freeBytes < minFreeBytes) {
            throw new BridgeError('insufficient_space', 'Insufficient disk space before browser fetch');
        }

        const ws = this.session.ws;
        const fileHandle = await fsp.open(partPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        const totalTimeoutMs = this.options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
        const idleTimeoutMs = Math.min(this.options.fetchIdleTimeoutMs ?? DEFAULT_FETCH_IDLE_TIMEOUT_MS, totalTimeoutMs);

        return new Promise<number>((resolve, reject) => {
            const totalTimer = setTimeout(() => {
                if (this.activeFetch?.binding.requestId === binding.requestId) {
                    this.abortActiveFetch(new ChromeRequestError('blocked_download', 'Chrome fetch timed out'));
                }
            }, totalTimeoutMs);
            totalTimer.unref?.();

            const idleTimer = setTimeout(() => {
                if (this.activeFetch?.binding.requestId === binding.requestId) {
                    this.abortActiveFetch(new ChromeRequestError('blocked_download', 'Chrome fetch stalled before begin'));
                }
            }, idleTimeoutMs);
            idleTimer.unref?.();

            this.activeFetch = {
                binding,
                tabId,
                ws,
                fileHandle,
                partPath,
                partDir,
                started: false,
                receivedBytes: 0,
                inFlightBytes: 0,
                sinceSpaceCheck: 0,
                pausedForBackpressure: false,
                writeChain: Promise.resolve(),
                aborted: false,
                totalTimer,
                idleTimer,
                resolve,
                reject,
            };
            this.sendJson(ws, { ...binding, tabId, type: 'fetch', index });
        });
    }
}
