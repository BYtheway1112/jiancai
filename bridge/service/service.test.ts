import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import WebSocket from 'ws';
import type { Archive, Config, Entry, FromService, Media, Platform, Row } from '../contracts/index.js';
import { call } from './client.js';
import { createDaemon, recoverablePageForEntry, shouldRetryRecoveredSource, type DaemonHandle } from './daemon.js';
import { createMcpServer } from './mcp.js';
import { discoverArchiveManifestArgsSchema, fromChromeSchema } from './schemas.js';
import { computeHmacProof, generateNonce, redactSecrets } from './security.js';

const EXT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EXT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function createStubArchive(): Archive {
    return {
        async readRows() { return []; },
        parseSource(text: string, expectedId?: string): Row {
            const isDy = text.includes('douyin.com');
            const id = expectedId ?? (isDy ? '7123456789012345678' : '660000000000000000000001');
            return {
                platform: isDy ? 'dy' : 'xhs',
                sheet: 'single',
                row: 1,
                id,
                key: `${isDy ? 'douyin' : 'xiaohongshu'}:${id}`,
                title: 'Single Test Video',
                author: 'Tester',
                page: text,
            };
        },
        async tools() { return { ffmpeg: true, ffprobe: true }; },
        async verify(part: string): Promise<Media> {
            const buf = await fsp.readFile(part);
            return {
                bytes: buf.length,
                sha256: crypto.createHash('sha256').update(buf).digest('hex'),
                duration: 3.0,
                width: 320,
                height: 240,
                videoCodec: 'h264',
                audioCodec: 'aac',
                ext: 'mp4',
            };
        },
        async directory(root: string, platform: Platform): Promise<string> {
            const dir = path.join(root, '视频', platform === 'dy' ? '抖音' : '小红书');
            await fsp.mkdir(dir, { recursive: true });
            return dir;
        },
        async commit(root: string, part: string, row: Row, media: Media): Promise<string> {
            const dir = await this.directory(root, row.platform);
            const dest = path.join(dir, `${row.id ?? row.row}_test.${media.ext}`);
            await fsp.rename(part, dest);
            return path.relative(root, dest).split(path.sep).join('/');
        },
        async reusable(root: string, entry: Entry): Promise<boolean> {
            if (!entry.relativePath || !entry.media) return false;
            try {
                const buf = await fsp.readFile(path.join(root, entry.relativePath));
                return buf.length === entry.media.bytes &&
                    crypto.createHash('sha256').update(buf).digest('hex') === entry.media.sha256;
            } catch {
                return false;
            }
        },
        async history() { return []; },
        async append() {},
        async reports(root: string) {
            return {
                index: path.join(root, '归档索引.xlsx'),
                failures: path.join(root, '失败清单.csv'),
                fallback: false,
                invalid: [],
            };
        },
    };
}

async function connectAndAuth(port: number, origin: string, secret: string): Promise<{ ws: WebSocket; extensionId: string }> {
    const extId = origin.replace('chrome-extension://', '');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Origin: origin } });

    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
        ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });

    const clientNonce = generateNonce();
    ws.send(JSON.stringify({ type: 'hello', nonce: clientNonce, version: '0.5.0' }));

    const challenge = await new Promise<{ type: 'challenge'; nonce: string; proof: string }>((resolve, reject) => {
        ws.once('message', data => resolve(JSON.parse(data.toString())));
        ws.once('close', code => reject(new Error(`closed ${code}`)));
    });

    assert.equal(challenge.type, 'challenge');
    assert.notEqual(challenge.nonce, clientNonce);
    const expectedServerProof = computeHmacProof(secret, 'server', clientNonce, challenge.nonce, extId);
    assert.equal(challenge.proof, expectedServerProof);

    const clientProof = computeHmacProof(secret, 'client', clientNonce, challenge.nonce, extId);
    ws.send(JSON.stringify({ type: 'auth', proof: clientProof }));

    const ready = await new Promise<{ type: string }>((resolve, reject) => {
        ws.once('message', data => resolve(JSON.parse(data.toString())));
        ws.once('close', code => reject(new Error(`closed ${code}`)));
    });
    assert.equal(ready.type, 'ready');
    return { ws, extensionId: extId };
}

describe('bridge/service: WS auth, disconnect, IPC, MCP & security', () => {
    let tmpDir: string;
    let homeDir: string;
    let inputRoot: string;
    let outsideDir: string;
    let outputDir: string;
    let daemon: DaemonHandle;

    it('v0.9.0 discovery accepts fromWorkUrl without url and rejects neither field', () => {
        assert.equal(discoverArchiveManifestArgsSchema.safeParse({fromWorkUrl: 'https://v.douyin.com/abc', scope: 'creator'}).success, true);
        assert.equal(discoverArchiveManifestArgsSchema.safeParse({url: 'https://www.xiaohongshu.com/explore/aaaaaaaaaaaaaaaaaaaaaaaa'}).success, true);
        assert.equal(discoverArchiveManifestArgsSchema.safeParse({scope: 'creator'}).success, false);
    });

    it('reconstructs only canonical platform pages for restart recovery', () => {
        assert.equal(recoverablePageForEntry('dy', '7123456789012345678'), 'https://www.douyin.com/video/7123456789012345678');
        assert.equal(recoverablePageForEntry('xhs', '660000000000000000000001'), 'https://www.xiaohongshu.com/explore/660000000000000000000001');
        assert.equal(recoverablePageForEntry('dy'), undefined);
    });

    it('retries a need_source row after a safe source reconstruction', () => {
        assert.equal(shouldRetryRecoveredSource('failed', 'need_source', 'unfinished'), true);
        assert.equal(shouldRetryRecoveredSource('failed', 'need_source', 'failed'), true);
        assert.equal(shouldRetryRecoveredSource('failed', 'need_source', 'unverified'), false);
        assert.equal(shouldRetryRecoveredSource('failed', 'deleted', 'failed'), false);
        assert.equal(shouldRetryRecoveredSource('pending', 'need_source', 'unfinished'), false);
    });

    before(async () => {
        tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'jc-svc-'));
        homeDir = path.join(tmpDir, 'home');
        inputRoot = path.join(tmpDir, 'inputs');
        outsideDir = path.join(tmpDir, 'outside');
        outputDir = path.join(tmpDir, 'out-default');
        await fsp.mkdir(homeDir, { recursive: true });
        await fsp.mkdir(inputRoot, { recursive: true });
        await fsp.mkdir(outsideDir, { recursive: true });
        await fsp.mkdir(outputDir, { recursive: true });
        await fsp.mkdir(path.join(tmpDir, 'out-single'), { recursive: true });

        const config: Config = {
            inputs: [inputRoot],
            outputs: { default: outputDir, single: path.join(tmpDir, 'out-single') },
            sources: { demo_ref: 'https://www.douyin.com/video/7123456789012345678' },
            port: 0,
        };
        await fsp.writeFile(path.join(homeDir, 'config.json'), JSON.stringify(config));

        daemon = await createDaemon({
            home: homeDir,
            port: 0,
            archive: createStubArchive(),
            resolveTimeoutMs: 2_000,
            fetchTimeoutMs: 2_000,
        });
    });

    after(async () => {
        await daemon.stop();
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    it('rejects second daemon instance via single-instance lock', async () => {
        await assert.rejects(
            () => createDaemon({ home: homeDir, port: 0, archive: createStubArchive() }),
            (err: { code?: string }) => err.code === 'already_running',
        );
    });

    it('enforces WS pairing, origin, HMAC auth, pinning, ping/pong, and unpair disconnect', async () => {
        // 1. Before pair: upgrade rejected with 403
        await assert.rejects(
            () => connectAndAuth(daemon.wsPort, `chrome-extension://${EXT_A}`, '0'.repeat(64)),
            /HTTP 403/,
        );

        // 2. Pair via local IPC
        const pairInfo = await call('pair', {}, { home: homeDir });
        assert.equal(pairInfo.port, daemon.wsPort);
        assert.match(pairInfo.secret, /^[0-9a-f]{64}$/);
        assert.equal(pairInfo.extensionId, undefined);

        // 3. Invalid origin rejected with 403
        await assert.rejects(
            () => connectAndAuth(daemon.wsPort, 'https://evil.example.com', pairInfo.secret),
            /HTTP 403/,
        );

        // 4. Wrong path rejected with 404
        await assert.rejects(
            () => new Promise<void>((resolve, reject) => {
                const ws = new WebSocket(`ws://127.0.0.1:${daemon.wsPort}/other`, {
                    headers: { Origin: `chrome-extension://${EXT_A}` },
                });
                ws.once('open', () => resolve());
                ws.once('unexpected-response', (_r, res) => reject(new Error(`HTTP ${res.statusCode}`)));
            }),
            /HTTP 404/,
        );

        // 5. Invalid HMAC client proof rejected with 1008 and does NOT pin
        await assert.rejects(async () => {
            const ws = new WebSocket(`ws://127.0.0.1:${daemon.wsPort}/`, {
                headers: { Origin: `chrome-extension://${EXT_A}` },
            });
            await new Promise<void>(r => ws.once('open', () => r()));
            ws.send(JSON.stringify({ type: 'hello', nonce: generateNonce(), version: '0.5.0' }));
            await new Promise<void>(r => ws.once('message', () => r())); // challenge
            ws.send(JSON.stringify({ type: 'auth', proof: 'f'.repeat(64) }));
            await new Promise<void>((resolve, reject) => {
                ws.once('close', code => reject(new Error(`closed ${code}`)));
                ws.once('message', () => resolve());
            });
        }, /closed 1008/);

        // 6. Valid mutual HMAC handshake pins EXT_A
        const { ws: wsA } = await connectAndAuth(daemon.wsPort, `chrome-extension://${EXT_A}`, pairInfo.secret);
        assert.equal(daemon.chrome.connected, true);

        const status = await call('jiancai_status', {}, { home: homeDir });
        assert.equal(status.extension.paired, true);
        assert.equal(status.extension.connected, true);
        assert.equal(status.extension.extensionId, EXT_A);
        // Secret must never appear in status output
        assert.equal(JSON.stringify(status).includes(pairInfo.secret), false);

        // 7. Heartbeat ping -> pong
        const pongPromise = new Promise<{ type: string }>(resolve => {
            wsA.once('message', data => resolve(JSON.parse(data.toString())));
        });
        wsA.send(JSON.stringify({ type: 'ping' }));
        assert.deepEqual(await pongPromise, { type: 'pong' });

        // 8. Different extension ID rejected while EXT_A is pinned
        await assert.rejects(
            () => connectAndAuth(daemon.wsPort, `chrome-extension://${EXT_B}`, pairInfo.secret),
            /HTTP 403/,
        );

        // 9. Unpair disconnects active client immediately and clears pin
        const closedA = new Promise<number>(resolve => wsA.once('close', code => resolve(code)));
        await call('unpair', {}, { home: homeDir });
        assert.equal(await closedA, 1000);
        assert.equal(daemon.chrome.connected, false);

        // Re-pair allows EXT_B now
        const pairInfo2 = await call('pair', {}, { home: homeDir });
        assert.notEqual(pairInfo2.secret, pairInfo.secret);
        const { ws: wsB } = await connectAndAuth(daemon.wsPort, `chrome-extension://${EXT_B}`, pairInfo2.secret);
        wsB.close();
        await new Promise(r => setTimeout(r, 30));
    });

    it('rejects mismatched bindings, streams binary fetch <=64KiB, aborts >64KiB and disconnect, and always sends release', async () => {
        const pairInfo = await call('pair', {}, { home: homeDir });
        const ext = pairInfo.extensionId ?? EXT_B;
        const { ws } = await connectAndAuth(daemon.wsPort, `chrome-extension://${ext}`, pairInfo.secret);

        const receivedFromService: FromService[] = [];
        const partOk = path.join(tmpDir, 'fetch-ok.part');
        const payload = crypto.randomBytes(80_000); // > 64 KiB total, sent in 32 KiB chunks

        ws.on('message', raw => {
            const msg = JSON.parse(raw.toString()) as FromService;
            receivedFromService.push(msg);

            if (msg.type === 'resolve') {
                // First send a STALE / mismatched generation response (must be ignored!)
                ws.send(JSON.stringify({
                    type: 'sources',
                    requestId: msg.requestId,
                    taskId: msg.taskId,
                    platform: msg.platform,
                    expectedId: msg.expectedId,
                    generation: msg.generation + 99,
                    tabId: 7,
                    id: '9999999999999999999',
                    urls: ['https://v3-web.douyinvod.com/wrong.mp4'],
                    title: 'Stale',
                    author: 'Stale',
                }));

                // Then send the valid matching binding response (with one out-of-scope URL at index 0 to verify index preservation)
                ws.send(JSON.stringify({
                    type: 'sources',
                    requestId: msg.requestId,
                    taskId: msg.taskId,
                    platform: msg.platform,
                    expectedId: msg.expectedId,
                    generation: msg.generation,
                    tabId: 42,
                    id: msg.expectedId,
                    urls: [
                        'https://evil.example.com/bad.mp4',
                        'https://v3-web.douyinvod.com/video/valid.mp4?token=secret123',
                    ],
                    title: 'Real Video',
                    author: 'Real Author',
                    duration: 12,
                }));
            } else if (msg.type === 'fetch') {
                assert.equal(msg.index, 1); // Preserved original index!
                ws.send(JSON.stringify({
                    type: 'begin',
                    requestId: msg.requestId,
                    taskId: msg.taskId,
                    platform: msg.platform,
                    expectedId: msg.expectedId,
                    generation: msg.generation,
                    tabId: msg.tabId,
                    bytes: payload.length,
                }));
                ws.send(payload.subarray(0, 32_768));
                ws.send(payload.subarray(32_768, 65_536));
                ws.send(payload.subarray(65_536));
                ws.send(JSON.stringify({
                    type: 'end',
                    requestId: msg.requestId,
                    taskId: msg.taskId,
                    platform: msg.platform,
                    expectedId: msg.expectedId,
                    generation: msg.generation,
                    tabId: msg.tabId,
                    bytes: payload.length,
                }));
            }
        });

        const bytes = await daemon.chrome.withBoundSession(
            {
                taskId: 'demo-01',
                platform: 'dy',
                expectedId: '7123456789012345678',
                page: 'https://www.douyin.com/video/7123456789012345678',
            },
            async (resolved, fetchIndexToPart) => {
                assert.equal(resolved.id, '7123456789012345678');
                assert.equal(resolved.tabId, 42);
                assert.equal(resolved.candidates.length, 1);
                assert.equal(resolved.candidates[0].index, 1);
                return fetchIndexToPart(resolved.candidates[0].index, partOk);
            },
        );

        assert.equal(bytes, payload.length);
        assert.deepEqual(await fsp.readFile(partOk), payload);

        // Wait briefly to confirm release arrived
        await new Promise(r => setTimeout(r, 30));
        assert.equal(receivedFromService.some(m => m.type === 'release'), true);

        // Verify page_refreshed detail is accepted in FromChrome error frames
        const refreshedFrame = fromChromeSchema.safeParse({
            type: 'error',
            requestId: 'req-refresh',
            taskId: 'demo-01',
            platform: 'dy',
            expectedId: '7123456789012345678',
            generation: 1,
            tabId: 42,
            reason: 'tab_taken',
            detail: 'page_refreshed',
        });
        assert.equal(refreshedFrame.success, true);

        // Oversized binary chunk (> 64 KiB) aborts fetch and cleans up .part file
        ws.removeAllListeners('message');
        const partOversized = path.join(tmpDir, 'fetch-oversized.part');
        ws.on('message', raw => {
            const msg = JSON.parse(raw.toString()) as FromService;
            if (msg.type === 'resolve') {
                ws.send(JSON.stringify({
                    type: 'sources',
                    requestId: msg.requestId,
                    taskId: msg.taskId,
                    platform: msg.platform,
                    expectedId: msg.expectedId,
                    generation: msg.generation,
                    tabId: 42,
                    id: msg.expectedId,
                    urls: ['https://v3-web.douyinvod.com/video/big.mp4'],
                    title: 'Big',
                    author: 'Author',
                }));
            } else if (msg.type === 'fetch') {
                ws.send(JSON.stringify({
                    type: 'begin',
                    requestId: msg.requestId,
                    taskId: msg.taskId,
                    platform: msg.platform,
                    expectedId: msg.expectedId,
                    generation: msg.generation,
                    tabId: msg.tabId,
                }));
                ws.send(Buffer.alloc(65_537, 1)); // 64 KiB + 1 byte -> must abort!
            }
        });

        await assert.rejects(
            () => daemon.chrome.withBoundSession(
                {
                    taskId: 'demo-02',
                    platform: 'dy',
                    expectedId: '7123456789012345678',
                    page: 'https://www.douyin.com/video/7123456789012345678',
                },
                async (resolved, fetchIndexToPart) => fetchIndexToPart(resolved.candidates[0].index, partOversized),
            ),
            /64 KiB/,
        );
        await assert.rejects(() => fsp.stat(partOversized));

        // Disconnect during active resolve rejects with offline
        ws.removeAllListeners('message');
        ws.on('message', raw => {
            const msg = JSON.parse(raw.toString()) as FromService;
            if (msg.type === 'resolve') {
                ws.close();
            }
        });

        await assert.rejects(
            () => daemon.chrome.withBoundSession(
                {
                    taskId: 'demo-03',
                    platform: 'dy',
                    expectedId: '7123456789012345678',
                    page: 'https://www.douyin.com/video/7123456789012345678',
                },
                async () => {},
            ),
            (err: { reason?: string }) => err.reason === 'offline',
        );
    });

    it('exposes the 26 MCP tools, validates schemas (including v0.9.0 archive tools), and closing MCP adapter does NOT kill daemon', async () => {
        const mcpServer = createMcpServer((method, args) => call(method, args, { home: homeDir }));
        const client = new Client({ name: 'test-agent', version: '1.0.0' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

        await Promise.all([
            mcpServer.connect(serverTransport),
            client.connect(clientTransport),
        ]);

        const listed = await client.listTools();
        const names = listed.tools.map(t => t.name).sort();
        assert.deepEqual(names, [
            'archive_excel',
            'archive_manifest',
            'cancel_task',
            'create_archive_manifest',
            'discover_archive_manifest',
            'download_media',
            'download_video',
            'export_obsidian',
            'extract_comments',
            'filter_comments',
            'get_queue',
            'get_report',
            'get_task',
            'inspect_comment_links',
            'inspect_work',
            'jiancai_status',
            'list_archive_rules',
            'list_tasks',
            'parse_archive_intent',
            'preview_archive_rule',
            'resume_comments',
            'resume_task',
            'retry_failed',
            'save_archive_rule',
            'sync_comments_feishu',
            'task_console',
        ]);

        // Valid tool calls work (including new coordination tools)
        const statusRes = await client.callTool({ name: 'jiancai_status', arguments: {} });
        assert.equal(statusRes.isError, undefined);
        const text = (statusRes.content as Array<{ type: string; text: string }>)[0].text;
        const parsed = JSON.parse(text);
        assert.equal(parsed.service.running, true);
        assert.equal(typeof parsed.extension.reconnectCount, 'number');
        assert.equal('lastConnectedAt' in parsed.extension, true);
        assert.equal('lastDisconnectReason' in parsed.extension, true);

        const listRes = await client.callTool({ name: 'list_tasks', arguments: { limit: 10 } });
        assert.equal(listRes.isError, undefined);
        const listParsed = JSON.parse((listRes.content as Array<{ type: string; text: string }>)[0].text);
        assert.equal(Array.isArray(listParsed.tasks), true);
        assert.equal(listParsed.limit, 10);

        const queueRes = await client.callTool({ name: 'get_queue', arguments: {} });
        assert.equal(queueRes.isError, undefined);
        const queueParsed = JSON.parse((queueRes.content as Array<{ type: string; text: string }>)[0].text);
        assert.equal(Array.isArray(queueParsed.queuedTasks), true);
        assert.equal(queueParsed.browserLease.resource, 'chrome_browser');
        assert.equal(typeof queueParsed.connection.reconnectCount, 'number');

        // Invalid tool inputs return safe errors
        const badRes = await client.callTool({ name: 'download_video', arguments: {} });
        assert.equal(badRes.isError, true);
        const badCommentsRes = await client.callTool({ name: 'extract_comments', arguments: {} });
        assert.equal(badCommentsRes.isError, true);
        const intentRes = await client.callTool({ name: 'parse_archive_intent', arguments: {text: '把这个抖音前 20 条评论保存到 direct https://www.douyin.com/video/7123456789012345678'} });
        assert.equal(intentRes.isError, undefined);
        const intent = JSON.parse((intentRes.content as Array<{ type: string; text: string }>)[0].text);
        assert.equal(intent.task, 'extract_comments');
        assert.equal(intent.platform, 'dy');
        assert.equal(intent.limit, 20);
        const badFilterRes = await client.callTool({ name: 'filter_comments', arguments: {} });
        assert.equal(badFilterRes.isError, true);
        const badActorRes = await client.callTool({
            name: 'download_video',
            arguments: { url: 'https://www.douyin.com/video/7123456789012345678', agentId: 'bad agent/id?token=1' },
        });
        assert.equal(badActorRes.isError, true);
        const badCancelRes = await client.callTool({ name: 'cancel_task', arguments: { taskId: 'missing-task' } });
        assert.equal(badCancelRes.isError, true);
        const saveRuleRes = await client.callTool({ name: 'save_archive_rule', arguments: { name: '默认规则', template: '{platform}/{author}/{date}-{workId}', collision: 'suffix' } });
        assert.equal(saveRuleRes.isError, undefined);
        const previewRuleRes = await client.callTool({ name: 'preview_archive_rule', arguments: { rule: '默认规则', platform: 'dy', author: '测试作者', workId: '123' } });
        assert.equal(previewRuleRes.isError, undefined);
        const consoleRes = await client.callTool({ name: 'task_console', arguments: { limit: 5 } });
        assert.equal(consoleRes.isError, undefined);

        // Close MCP adapter & client; daemon must stay alive!
        await client.close();
        await mcpServer.close();

        const stillAlive = await call('jiancai_status', {}, { home: homeDir });
        assert.equal(stillAlive.service.running, true);
    });

    it('persists WebSocket reconnect diagnostics and redacts any secret in disconnect reasons', async () => {
        const pairInfo = await call('pair', {}, { home: homeDir });
        const ext = pairInfo.extensionId ?? EXT_B;

        const beforeQueue = await call('get_queue', {}, { home: homeDir });
        const prevReconnects = beforeQueue.connection.reconnectCount as number;

        const { ws } = await connectAndAuth(daemon.wsPort, `chrome-extension://${ext}`, pairInfo.secret);
        await new Promise(r => setTimeout(r, 20));
        const connectedStatus = await call('jiancai_status', {}, { home: homeDir });
        assert.equal(connectedStatus.extension.connected, true);
        assert.equal(connectedStatus.extension.reconnectCount, prevReconnects + 1);
        assert.ok(connectedStatus.extension.lastConnectedAt);
        assert.equal(JSON.stringify(connectedStatus).includes(pairInfo.secret), false);

        // Close with a close reason containing a secret-like 64-hex string -> must be redacted!
        ws.close(1000, `secret=${pairInfo.secret}`);
        await new Promise(r => setTimeout(r, 40));

        const afterDiscStatus = await call('jiancai_status', {}, { home: homeDir });
        assert.equal(afterDiscStatus.extension.connected, false);
        assert.ok(afterDiscStatus.extension.lastDisconnectedAt);
        assert.ok(afterDiscStatus.extension.lastDisconnectReason);
        assert.equal(JSON.stringify(afterDiscStatus).includes(pairInfo.secret), false);

        const afterDiscQueue = await call('get_queue', {}, { home: homeDir });
        assert.equal(afterDiscQueue.connection.connected, false);
        assert.equal(afterDiscQueue.connection.reconnectCount, prevReconnects + 1);
        assert.equal(afterDiscQueue.connection.lastDisconnectReason, afterDiscStatus.extension.lastDisconnectReason);
        assert.equal(JSON.stringify(afterDiscQueue).includes(pairInfo.secret), false);
    });

    it('v0.8.3 persists direct browser leases, defaults comments to no replies/single output, and exposes archive_manifest dryRun/task boundaries', async () => {
        await call('unpair', {}, { home: homeDir });
        const pairInfo = await call('pair', {}, { home: homeDir });
        const ext = pairInfo.extensionId ?? EXT_B;
        const { ws } = await connectAndAuth(daemon.wsPort, `chrome-extension://${ext}`, pairInfo.secret);
        let releaseComments!: () => void;
        const commentsGate = new Promise<void>(resolve => { releaseComments = resolve; });
        let commentsEntered!: () => void;
        const entered = new Promise<void>(resolve => { commentsEntered = resolve; });
        ws.on('message', raw => {
            const msg = JSON.parse(raw.toString()) as FromService;
            if (msg.type === 'comments') {
                commentsEntered();
                void commentsGate.then(() => {
                    const frame = {
                        type: 'comment_chunk', requestId: msg.requestId, taskId: msg.taskId,
                        platform: msg.platform, expectedId: msg.expectedId, generation: msg.generation,
                        tabId: -1,
                        id: msg.expectedId, title: 'Direct comments', author: 'Tester', comments: [],
                        done: true, truncated: false,
                    } as const;
                    const checked = fromChromeSchema.safeParse(frame);
                    assert.equal(checked.success, true, checked.success ? undefined : JSON.stringify(checked.error.issues));
                    ws.send(JSON.stringify(frame));
                });
            }
        });

        const extractPromise = call('extract_comments', {
            url: 'https://www.douyin.com/video/7123456789012345678',
            agentId: 'agent-direct', owner: 'owner:direct',
        }, { home: homeDir });
        await entered;
        const busy = await call('get_queue', {}, { home: homeDir });
        assert.equal(busy.browserLease.locked, true);
        assert.equal(busy.browserLease.holderKind, 'extract_comments');
        assert.equal(busy.browserLease.agentId, 'agent-direct');
        assert.equal(busy.browserLease.owner, 'owner:direct');
        assert.equal(busy.directBrowserRequest.holderKind, 'extract_comments');
        releaseComments();
        const extracted = await extractPromise;
        assert.equal(extracted.includeReplies, false);
        assert.equal(extracted.outputAlias, 'single');
        const idle = await call('get_queue', {}, { home: homeDir });
        assert.equal(idle.browserLease.locked, false);
        assert.equal(idle.directBrowserRequest, null);
        ws.close();

        // The finally path must release the same persistent lease after a browser error.
        await call('unpair', {}, { home: homeDir });
        const errorPair = await call('pair', {}, { home: homeDir });
        const errorExt = errorPair.extensionId ?? EXT_B;
        const { ws: errorWs } = await connectAndAuth(daemon.wsPort, `chrome-extension://${errorExt}`, errorPair.secret);
        errorWs.on('message', raw => {
            const msg = JSON.parse(raw.toString()) as FromService;
            if (msg.type === 'comments') {
                errorWs.send(JSON.stringify({
                    type: 'error', requestId: msg.requestId, taskId: msg.taskId,
                    platform: msg.platform, expectedId: msg.expectedId, generation: msg.generation,
                    tabId: -1, reason: 'offline',
                }));
            }
        });
        await assert.rejects(
            () => call('extract_comments', {url: 'https://www.douyin.com/video/7123456789012345678'}, {home: homeDir}),
        );
        const afterBrowserError = await call('get_queue', {}, {home: homeDir});
        assert.equal(afterBrowserError.browserLease.locked, false);
        assert.equal(afterBrowserError.directBrowserRequest, null);
        errorWs.close();

        const commentInput = path.join(path.join(tmpDir, 'out-single'), '评论区', 'direct.json');
        await fsp.mkdir(path.dirname(commentInput), { recursive: true });
        await fsp.writeFile(commentInput, JSON.stringify({ platform: 'dy', workId: '7123456789012345678', title: 'T', author: 'A', comments: [] }));
        await fsp.writeFile(path.join(homeDir, 'config.json'), JSON.stringify({
            inputs: [inputRoot], outputs: { default: outputDir, single: path.join(tmpDir, 'out-single') },
            feishuTargets: ['tbl_allowed'], port: 0,
        }));
        const syncDry = await call('sync_comments_feishu', { input: commentInput, targetId: 'tbl_allowed', dryRun: true }, { home: homeDir });
        assert.equal(syncDry.dryRun, true);
        assert.equal(syncDry.targetAllowlisted, true);
        await assert.rejects(
            () => call('sync_comments_feishu', { input: commentInput, targetId: 'tbl_denied', dryRun: true }, { home: homeDir }),
            (err: { code?: string }) => err.code === 'unauthorized_target',
        );

        const manifest = await call('create_archive_manifest', {
            output: 'single',
            urls: [
                'https://www.douyin.com/video/7123456789012345678',
                'https://www.douyin.com/video/7123456789012345679',
            ],
        }, { home: homeDir });
        const manifestPayload = JSON.parse(await fsp.readFile(manifest.files.json, 'utf8'));
        manifestPayload.entries[1].contentType = 'image';
        await fsp.writeFile(manifest.files.json, JSON.stringify(manifestPayload, null, 2));
        const dryManifest = await call('archive_manifest', { manifestId: manifest.manifestId, dryRun: true, output: 'default' }, { home: homeDir });
        assert.equal(dryManifest.dryRun, true);
        assert.equal(dryManifest.executableRows, 1);
        assert.equal(dryManifest.skipped_non_video, 1);
        const submitted = await call('archive_manifest', { manifestId: manifest.manifestId, output: 'default', agentId: 'manifest-agent' }, { home: homeDir });
        assert.equal(typeof submitted.taskId, 'string');
        assert.equal(daemon.store.getItems(submitted.taskId).length, 1);
        assert.equal(daemon.store.getTask(submitted.taskId)?.kind, 'archive_manifest');
        await call('cancel_task', { taskId: submitted.taskId, reason: 'test_cleanup' }, { home: homeDir });

    });

    it('enforces directory isolation, symlink escape rejection, default-deny aliases, and secret redaction', async () => {
        const secretFile = path.join(outsideDir, 'secret.xlsx');
        await fsp.writeFile(secretFile, 'secret');
        const escapingLink = path.join(inputRoot, 'escape.xlsx');
        await fsp.symlink(secretFile, escapingLink);

        // Traversal outside inputRoot rejected
        await assert.rejects(
            () => call('archive_excel', { input: '../outside/secret.xlsx', dryRun: true }, { home: homeDir }),
            (err: { code?: string }) => err.code === 'unauthorized_input',
        );

        // Symlink inside inputRoot pointing outside rejected
        await assert.rejects(
            () => call('archive_excel', { input: 'escape.xlsx', dryRun: true }, { home: homeDir }),
            (err: { code?: string }) => err.code === 'unauthorized_input',
        );

        // Unauthorized output alias rejected (default deny)
        const okFile = path.join(inputRoot, 'ok.xlsx');
        await fsp.writeFile(okFile, 'ok');
        await assert.rejects(
            () => call('archive_excel', { input: 'ok.xlsx', output: 'unknown_alias', dryRun: true }, { home: homeDir }),
            (err: { code?: string }) => err.code === 'unauthorized_output',
        );

        // Unauthorized sourceRef rejected
        await assert.rejects(
            () => call('download_video', { sourceRef: 'unregistered' }, { home: homeDir }),
            (err: { code?: string }) => err.code === 'unauthorized_source',
        );

        // Secret redaction strips query params, xsec_token, 64-hex secrets, AND path-signed media URLs
        const redacted = redactSecrets(
            'Failed https://sns-video-bd.xhscdn.com/stream/1/110/258/PATH_SIG_SECRET/a.mp4?sign=abc123&xsec_token=TOPSECRET ' +
            'https://v3-web.douyinvod.com/p/DY_PATH_SIG/v.mp4 secret=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        );
        assert.equal(redacted.includes('TOPSECRET'), false);
        assert.equal(redacted.includes('PATH_SIG_SECRET'), false);
        assert.equal(redacted.includes('DY_PATH_SIG'), false);
        assert.equal(redacted.includes('sign=abc123'), false);
        assert.equal(redacted.includes('0123456789abcdef0123456789abcdef'), false);

        // Input workbook restricted to .xlsx and exact two sheet names
        const txtFile = path.join(inputRoot, 'not_excel.csv');
        await fsp.writeFile(txtFile, 'a,b');
        await assert.rejects(
            () => call('archive_excel', { input: 'not_excel.csv', dryRun: true }, { home: homeDir }),
            (err: { code?: string }) => err.code === 'invalid_args',
        );
        await assert.rejects(
            () => call('archive_excel', { input: 'ok.xlsx', sheets: ['图文'], dryRun: true }, { home: homeDir }),
            (err: { code?: string }) => err.code === 'invalid_args',
        );
        const validSheetsDry = await call('archive_excel', { input: 'ok.xlsx', sheets: ['小红书视频', '抖音视频'], dryRun: true }, { home: homeDir });
        assert.equal(validSheetsDry.dryRun, true);
    });

    it('protects freshly written daemon lock from concurrent start deletion and applies WS fetch backpressure', async () => {
        // Fresh empty/in-progress lock file must NOT be unlinked by a concurrent starter
        const freshHome = path.join(tmpDir, 'fresh-lock-home');
        await fsp.mkdir(freshHome, { recursive: true });
        const lockFile = path.join(freshHome, 'daemon.lock');
        await fsp.writeFile(lockFile, '', { mode: 0o600 });
        await assert.rejects(
            () => createDaemon({ home: freshHome, port: 0, archive: createStubArchive() }),
            (err: { code?: string }) => err.code === 'already_running',
        );
        // Lock file must still exist untouched!
        await fsp.stat(lockFile);

        // Browser fetch > 512 KiB triggers WS backpressure pause/resume and writes full payload intact
        const pairInfo = await call('pair', {}, { home: homeDir });
        const ext = pairInfo.extensionId ?? EXT_B;
        const { ws } = await connectAndAuth(daemon.wsPort, `chrome-extension://${ext}`, pairInfo.secret);
        try {
            const bigPayload = crypto.randomBytes(700 * 1024); // > 512 KiB high-water mark
            const partBig = path.join(tmpDir, 'fetch-backpressure.part');

            ws.on('message', raw => {
                const msg = JSON.parse(raw.toString()) as FromService;
                if (msg.type === 'resolve') {
                    ws.send(JSON.stringify({
                        type: 'sources',
                        requestId: msg.requestId, taskId: msg.taskId, platform: msg.platform,
                        expectedId: msg.expectedId, generation: msg.generation, tabId: 88,
                        id: msg.expectedId,
                        urls: ['https://v3-web.douyinvod.com/video/stream.mp4'],
                        title: 'Stream', author: 'A',
                    }));
                } else if (msg.type === 'fetch') {
                    ws.send(JSON.stringify({
                        type: 'begin',
                        requestId: msg.requestId, taskId: msg.taskId, platform: msg.platform,
                        expectedId: msg.expectedId, generation: msg.generation, tabId: msg.tabId,
                        bytes: bigPayload.length,
                    }));
                    for (let off = 0; off < bigPayload.length; off += 64 * 1024) {
                        ws.send(bigPayload.subarray(off, Math.min(bigPayload.length, off + 64 * 1024)));
                    }
                    ws.send(JSON.stringify({
                        type: 'end',
                        requestId: msg.requestId, taskId: msg.taskId, platform: msg.platform,
                        expectedId: msg.expectedId, generation: msg.generation, tabId: msg.tabId,
                        bytes: bigPayload.length,
                    }));
                }
            });

            const gotBytes = await daemon.chrome.withBoundSession(
                {
                    taskId: 'bp-01',
                    platform: 'dy',
                    expectedId: '7123456789012345678',
                    page: 'https://www.douyin.com/video/7123456789012345678',
                },
                async (resolved, fetchIndexToPart) => fetchIndexToPart(resolved.candidates[0].index, partBig),
            );
            assert.equal(gotBytes, bigPayload.length);
            assert.deepEqual(await fsp.readFile(partBig), bigPayload);
        } finally {
            ws.close();
        }
    });
});
