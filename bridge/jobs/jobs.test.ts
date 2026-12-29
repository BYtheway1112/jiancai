import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, test } from 'node:test';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import type { Archive, Config, Entry, FromService, Media, Platform, Row } from '../contracts/index.js';
import { call } from '../service/client.js';
import { createDaemon } from '../service/daemon.js';
import { computeHmacProof, generateNonce } from '../service/security.js';
import { downloadDirectToPart, resolveShortLink, type FetchFn } from './network.js';
import { computeDedupKey, JobStore } from './store.js';
import { canReuseAudio, shouldEnterImageDirectBranch } from './scheduler.js';

const execFileAsync = promisify(execFile);
const EXT_ID = 'cccccccccccccccccccccccccccccccc';

async function generateRealSampleMp4(outPath: string, freqHz = 440): Promise<Buffer> {
    await execFileAsync('ffmpeg', [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=160x120:rate=15',
        '-f', 'lavfi', '-i', `sine=frequency=${freqHz}:duration=1`,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
        '-c:a', 'aac', '-b:a', '64k',
        '-movflags', '+faststart',
        outPath,
    ]);
    return fsp.readFile(outPath);
}

async function ffprobeAndDecodeVerify(part: string): Promise<Media> {
    const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=duration,size:stream=codec_type,codec_name,width,height',
        '-of', 'json',
        part,
    ]);
    const info = JSON.parse(stdout) as {
        format?: { duration?: string; size?: string };
        streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }>;
    };
    const vStream = info.streams?.find(s => s.codec_type === 'video');
    const aStream = info.streams?.find(s => s.codec_type === 'audio');
    if (!vStream) throw new Error('missing_video_stream');

    // Full audio+video decode check with argument array
    await execFileAsync('ffmpeg', ['-v', 'error', '-i', part, '-f', 'null', '-']);

    const buf = await fsp.readFile(part);
    return {
        bytes: buf.length,
        sha256: crypto.createHash('sha256').update(buf).digest('hex'),
        duration: Number(info.format?.duration ?? 1),
        width: vStream.width ?? 160,
        height: vStream.height ?? 120,
        videoCodec: vStream.codec_name ?? 'h264',
        ...(aStream?.codec_name ? { audioCodec: aStream.codec_name } : {}),
        ext: 'mp4',
    };
}

function createTestArchive(options: {
    rowsByFile: Map<string, Row[]>;
    useRealFfmpegVerify?: boolean;
    toolsAvailable?: { ffmpeg: boolean; ffprobe: boolean };
    historyEntries?: Entry[];
    invalidIndicesOnce?: number[];
    onVerify?: (part: string, row: Row) => void;
}): Archive & { committedPaths: string[]; appendedEntries: Entry[]; reportCalls: number } {
    let invalidLeft = options.invalidIndicesOnce ? [...options.invalidIndicesOnce] : [];
    const committedPaths: string[] = [];
    const appendedEntries: Entry[] = [];
    let reportCalls = 0;

    return {
        committedPaths,
        appendedEntries,
        get reportCalls() { return reportCalls; },
        async readRows(input: string, selection?: { sheets?: string[]; rows?: number[] }): Promise<Row[]> {
            const all = options.rowsByFile.get(input) ?? [];
            return all.filter(r => {
                if (selection?.sheets?.length && !selection.sheets.includes(r.sheet)) return false;
                if (selection?.rows?.length && !selection.rows.includes(r.row)) return false;
                return true;
            });
        },
        parseSource(text: string, expectedId?: string): Row {
            const isDy = /(?:douyin\.com|iesdouyin\.com)/.test(text);
            const idMatch = isDy ? /\/video\/(\d+)/.exec(text) : /\/explore\/([A-Za-z0-9]+)/.exec(text);
            const id = expectedId ?? idMatch?.[1];
            return {
                platform: isDy ? 'dy' : 'xhs',
                sheet: 'single',
                row: 1,
                ...(id ? { id } : {}),
                key: id ? `${isDy ? 'douyin' : 'xiaohongshu'}:${id}` : 'single:1',
                title: 'Single Work',
                author: 'Author',
                page: text,
            };
        },
        async tools() {
            return options.toolsAvailable ?? { ffmpeg: true, ffprobe: true };
        },
        async verify(part: string, row: Row): Promise<Media> {
            options.onVerify?.(part, row);
            if (options.toolsAvailable && (!options.toolsAvailable.ffmpeg || !options.toolsAvailable.ffprobe)) {
                throw new Error('unverified');
            }
            if (options.useRealFfmpegVerify) {
                return ffprobeAndDecodeVerify(part);
            }
            const buf = await fsp.readFile(part);
            if (buf.length < 16) throw new Error('corrupt_media');
            return {
                bytes: buf.length,
                sha256: crypto.createHash('sha256').update(buf).digest('hex'),
                duration: row.duration ?? 5,
                width: 160,
                height: 120,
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
            const safeTitle = (row.title || '无标题').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 60) || '无标题';
            let target = path.join(dir, `${row.id ?? `r${row.row}`}_${safeTitle}.${media.ext}`);
            let suffix = 1;
            while (true) {
                try {
                    await fsp.link(part, target);
                    await fsp.unlink(part);
                    break;
                } catch (err: unknown) {
                    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
                    target = path.join(dir, `${row.id ?? `r${row.row}`}_${safeTitle}_${suffix++}.${media.ext}`);
                }
            }
            const rel = path.relative(root, target).split(path.sep).join('/');
            committedPaths.push(rel);
            return rel;
        },
        async reusable(root: string, entry: Entry): Promise<boolean> {
            if (!entry.relativePath || !entry.media) return false;
            const full = path.resolve(root, entry.relativePath);
            if (!full.startsWith(path.resolve(root))) return false;
            try {
                const buf = await fsp.readFile(full);
                return buf.length === entry.media.bytes &&
                    crypto.createHash('sha256').update(buf).digest('hex') === entry.media.sha256;
            } catch {
                return false;
            }
        },
        async history() {
            return options.historyEntries ?? [];
        },
        async append(_root: string, entry: Entry) {
            appendedEntries.push(entry);
        },
        async reports(root: string, entries: Entry[]) {
            reportCalls += 1;
            const invalid = invalidLeft;
            invalidLeft = [];
            const index = path.join(root, '归档索引.xlsx');
            const failures = path.join(root, '失败清单.csv');
            await fsp.writeFile(index, `rows:${entries.length}`);
            await fsp.writeFile(failures, `failed:${entries.filter(e => e.status === 'failed').length}`);
            return { index, failures, fallback: false, invalid };
        },
    };
}

async function attachMockChrome(
    port: number,
    secret: string,
    onResolve: (msg: Extract<FromService, { type: 'resolve' }>, ws: WebSocket) => void,
    onFetch?: (msg: Extract<FromService, { type: 'fetch' }>, ws: WebSocket) => void,
): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
        headers: { Origin: `chrome-extension://${EXT_ID}` },
    });
    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
    });
    const clientNonce = generateNonce();
    ws.send(JSON.stringify({ type: 'hello', nonce: clientNonce, version: '0.5.0' }));
    const challenge = await new Promise<{ nonce: string }>((resolve) => {
        ws.once('message', d => resolve(JSON.parse(d.toString())));
    });
    ws.send(JSON.stringify({
        type: 'auth',
        proof: computeHmacProof(secret, 'client', clientNonce, challenge.nonce, EXT_ID),
    }));
    await new Promise<void>(resolve => {
        ws.once('message', d => {
            assert.equal(JSON.parse(d.toString()).type, 'ready');
            resolve();
        });
    });

    ws.on('message', raw => {
        const msg = JSON.parse(raw.toString()) as FromService;
        if (msg.type === 'resolve') onResolve(msg, ws);
        else if (msg.type === 'fetch') onFetch?.(msg, ws);
    });
    return ws;
}

test('v0.9.0 scheduler guards image resolution and silent reuse',()=>{assert.equal(shouldEnterImageDirectBranch('image_gallery',undefined),false);assert.equal(shouldEnterImageDirectBranch('image_gallery',[]),false);assert.equal(shouldEnterImageDirectBranch('image_gallery',['https://x']),true);assert.equal(canReuseAudio(false,'silent_allowed'),false);assert.equal(canReuseAudio(true,'silent_allowed'),true);assert.equal(canReuseAudio(false,'verified'),true);});

describe('bridge/jobs: streaming downloader, scheduler, reconciliation, faults & large-batch benchmark', () => {
    let tmpRoot: string;
    let realMp4A: Buffer;
    let realMp4B: Buffer;
    let realMp4C: Buffer;

    before(async () => {
        tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'jc-jobs-'));
        realMp4A = await generateRealSampleMp4(path.join(tmpRoot, 'sampleA.mp4'), 440);
        realMp4B = await generateRealSampleMp4(path.join(tmpRoot, 'sampleB.mp4'), 660);
        realMp4C = await generateRealSampleMp4(path.join(tmpRoot, 'sampleC.mp4'), 880);
    });

    after(async () => {
        await fsp.rm(tmpRoot, { recursive: true, force: true });
    });

    it('validates direct streaming download: real MP4, 206 full & same-ETag multi-range, mismatched ETag reject, HTML/PNG/empty/truncated/redirect/5xx/429', async () => {
        const dir = path.join(tmpRoot, 'net-dl');
        await fsp.mkdir(dir, { recursive: true });

        // 1. Valid 200 real MP4 decoded by real ffprobe+ffmpeg
        const p200 = path.join(dir, 'ok200.part');
        const res200 = await downloadDirectToPart(
            'https://v3-web.douyinvod.com/video/sample.mp4?sig=secret',
            'dy',
            p200,
            {
                backoffBaseMs: 5,
                fetchFn: async () => new Response(realMp4A, {
                    status: 200,
                    headers: { 'content-type': 'video/mp4', 'content-length': String(realMp4A.length) },
                }),
            },
        );
        assert.equal(res200.ok, true);
        const verified = await ffprobeAndDecodeVerify(p200);
        assert.equal(verified.bytes, realMp4A.length);
        assert.equal(verified.videoCodec, 'h264');
        assert.equal(verified.audioCodec, 'aac');

        // 2. Multi-segment 206 with consistent strong ETag succeeds
        const p206 = path.join(dir, 'ok206.part');
        const mid = Math.floor(realMp4A.length / 2);
        let segCalls = 0;
        const res206 = await downloadDirectToPart(
            'https://sns-video-bd.xhscdn.com/stream/ok.mp4',
            'xhs',
            p206,
            {
                backoffBaseMs: 5,
                fetchFn: async (_url, init) => {
                    segCalls += 1;
                    const range = (init?.headers as Record<string, string>)?.Range;
                    if (!range) {
                        return new Response(realMp4A.subarray(0, mid), {
                            status: 206,
                            headers: {
                                'content-type': 'video/mp4',
                                'content-range': `bytes 0-${mid - 1}/${realMp4A.length}`,
                                etag: '"v1-strong"',
                            },
                        });
                    }
                    assert.equal((init?.headers as Record<string, string>)?.['If-Range'], '"v1-strong"');
                    return new Response(realMp4A.subarray(mid), {
                        status: 206,
                        headers: {
                            'content-type': 'video/mp4',
                            'content-range': `bytes ${mid}-${realMp4A.length - 1}/${realMp4A.length}`,
                            etag: '"v1-strong"',
                        },
                    });
                },
            },
        );
        assert.equal(res206.ok, true);
        assert.equal(segCalls, 2);
        assert.deepEqual(await fsp.readFile(p206), realMp4A);

        // 3. 206 with changing ETag rejected (never splice different versions!)
        const p206Bad = path.join(dir, 'bad206.part');
        let badCalls = 0;
        const res206Bad = await downloadDirectToPart(
            'https://sns-video-bd.xhscdn.com/stream/changed.mp4',
            'xhs',
            p206Bad,
            {
                backoffBaseMs: 5,
                fetchFn: async () => {
                    badCalls += 1;
                    if (badCalls === 1) {
                        return new Response(realMp4A.subarray(0, mid), {
                            status: 206,
                            headers: { 'content-range': `bytes 0-${mid - 1}/${realMp4A.length}`, etag: '"v1"' },
                        });
                    }
                    return new Response(realMp4A.subarray(mid), {
                        status: 206,
                        headers: { 'content-range': `bytes ${mid}-${realMp4A.length - 1}/${realMp4A.length}`, etag: '"v2-changed"' },
                    });
                },
            },
        );
        assert.equal(res206Bad.ok, false);
        assert.equal(res206Bad.kind, 'invalid_media');
        await assert.rejects(() => fsp.stat(p206Bad));

        // 4. Rejects HTML, JSON, PNG, empty, truncated, and out-of-scope redirect
        const rejectedCases: Array<{ name: string; fn: FetchFn; expectedKind: string }> = [
            {
                name: 'html',
                expectedKind: 'invalid_media',
                fn: async () => new Response('<!DOCTYPE html><html>error</html>', { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
            },
            {
                name: 'json',
                expectedKind: 'invalid_media',
                fn: async () => new Response('{"error":"denied"}', { status: 200, headers: { 'content-type': 'application/json' } }),
            },
            {
                name: 'png',
                expectedKind: 'invalid_media',
                fn: async () => new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { status: 200 }),
            },
            {
                name: 'empty',
                expectedKind: 'invalid_media',
                fn: async () => new Response(new Uint8Array(0), { status: 200 }),
            },
            {
                name: 'truncated',
                expectedKind: 'invalid_media',
                fn: async () => new Response(realMp4A.subarray(0, 100), { status: 200, headers: { 'content-length': String(realMp4A.length) } }),
            },
            {
                name: 'redirect-out-of-scope',
                expectedKind: 'out_of_scope',
                fn: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.com/payload.mp4' } }),
            },
        ];
        for (const tc of rejectedCases) {
            const p = path.join(dir, `rej-${tc.name}.part`);
            const r = await downloadDirectToPart('https://v3-web.douyinvod.com/v.mp4', 'dy', p, { fetchFn: tc.fn, backoffBaseMs: 5 });
            assert.equal(r.ok, false, `case ${tc.name} must fail`);
            assert.equal(r.kind, tc.expectedKind, `case ${tc.name} kind`);
            await assert.rejects(() => fsp.stat(p));
        }

        // 5. 5xx retries twice with backoff and succeeds on 3rd try
        let fiveXxCount = 0;
        const p5xx = path.join(dir, 'retry5xx.part');
        const res5xx = await downloadDirectToPart('https://v3-web.douyinvod.com/v.mp4', 'dy', p5xx, {
            backoffBaseMs: 5,
            fetchFn: async () => {
                fiveXxCount += 1;
                if (fiveXxCount <= 2) return new Response('err', { status: 503 });
                return new Response(realMp4A, { status: 200, headers: { 'content-length': String(realMp4A.length) } });
            },
        });
        assert.equal(res5xx.ok, true);
        assert.equal(fiveXxCount, 3);

        // 6. 429 parses Retry-After
        const p429 = path.join(dir, 'rl429.part');
        const res429 = await downloadDirectToPart('https://v3-web.douyinvod.com/v.mp4', 'dy', p429, {
            backoffBaseMs: 5,
            fetchFn: async () => new Response('slow down', { status: 429, headers: { 'retry-after': '17' } }),
        });
        assert.equal(res429.ok, false);
        if (!res429.ok) {
            assert.equal(res429.kind, 'rate_limit');
            assert.equal(res429.retryAfter, 17);
        }

        // 7. Short-link validated hop resolution & ID conflict check
        const hopRes = await resolveShortLink('https://v.douyin.com/abc123/', 'dy', undefined, {
            fetchFn: async (u) => {
                if (String(u).includes('v.douyin.com')) {
                    return new Response(null, { status: 302, headers: { location: 'https://www.iesdouyin.com/share/video/7123456789012345678/' } });
                }
                return new Response('', { status: 200 });
            },
        });
        assert.equal(hopRes.page, 'https://www.douyin.com/video/7123456789012345678');
        assert.equal(hopRes.resolvedId, '7123456789012345678');

        await assert.rejects(
            () => resolveShortLink('https://v.douyin.com/abc123/', 'dy', '7999999999999999999', {
                fetchFn: async () => new Response(null, { status: 302, headers: { location: 'https://www.douyin.com/video/7123456789012345678' } }),
            }),
            (err: { code?: string }) => err.code === 'id_conflict',
        );
    });

    it('canonicalizes a Douyin short link before creating a task and deduplicates the canonical task identity', async () => {
        const caseDir = path.join(tmpRoot, 'case-short-link-submit');
        const home = path.join(caseDir, 'home');
        const output = path.join(caseDir, 'output');
        await fsp.mkdir(home, { recursive: true });
        await fsp.mkdir(output, { recursive: true });
        await fsp.writeFile(path.join(home, 'config.json'), JSON.stringify({
            inputs: [],
            outputs: { default: output },
            port: 0,
        } satisfies Config));

        const canonicalId = '7123456789012345678';
        const shortLink = 'https://v.douyin.com/abc123/';
        const secondShortLink = 'https://v.douyin.com/xyz789/';
        const archive = createTestArchive({ rowsByFile: new Map() });
        const d = await createDaemon({
            home,
            port: 0,
            archive,
            backoffBaseMs: 5,
            fetchFn: async (input) => {
                const url = String(input);
                if (url.includes('v.douyin.com')) {
                    return new Response(null, {
                        status: 302,
                        headers: { location: `https://www.iesdouyin.com/share/video/${canonicalId}/` },
                    });
                }
                if (url.includes('iesdouyin.com')) return new Response('', { status: 200 });
                if (url.includes('short-fixed.mp4')) {
                    return new Response(realMp4A, { status: 200, headers: { 'content-length': String(realMp4A.length) } });
                }
                return new Response('unexpected', { status: 404 });
            },
        });
        let ws: WebSocket | null = null;
        try {
            const pair = await call('pair', {}, { home });
            ws = await attachMockChrome(d.wsPort, pair.secret, (msg, sock) => {
                assert.equal(msg.page, `https://www.douyin.com/video/${canonicalId}`);
                sock.send(JSON.stringify({
                    type: 'sources',
                    requestId: msg.requestId,
                    taskId: msg.taskId,
                    platform: msg.platform,
                    expectedId: msg.expectedId,
                    generation: msg.generation,
                    tabId: 1,
                    id: canonicalId,
                    urls: ['https://v3-web.douyinvod.com/short-fixed.mp4'],
                    title: 'Short Link Video',
                    author: 'Tester',
                }));
            });

            const submitted = await call('download_video', { url: shortLink }, { home });
            let task = await call('get_task', { taskId: submitted.taskId }, { home });
            for (let i = 0; i < 20 && (task.state === 'queued' || task.state === 'running'); i++) {
                task = await call('get_task', { taskId: submitted.taskId, sinceRevision: task.revision, waitMs: 500 }, { home });
            }
            assert.equal(task.state, 'completed');
            assert.equal(task.counts.downloaded, 1);
            assert.equal(d.store.getItem(submitted.taskId, 0)?.entry.id, canonicalId);

            const duplicate = await call('download_video', { url: secondShortLink }, { home });
            assert.equal(duplicate.taskId, submitted.taskId);
            assert.equal(duplicate.duplicate, true);
            assert.equal(duplicate.dedupReason, 'dedup_key');
        } finally {
            ws?.close();
            await d.stop();
        }
    });

    it('handles dryRun, duplicate & concurrent submissions, batch conflict, crash-window reconciliation, and restart recovery', async () => {
        const caseDir = path.join(tmpRoot, 'case-restart');
        const home = path.join(caseDir, 'home');
        const inputs = path.join(caseDir, 'inputs');
        const outA = path.join(caseDir, 'outA');
        const outB = path.join(caseDir, 'outB');
        await fsp.mkdir(home, { recursive: true });
        await fsp.mkdir(inputs, { recursive: true });
        await fsp.mkdir(outA, { recursive: true });
        await fsp.mkdir(outB, { recursive: true });

        const excel1 = path.join(inputs, 'batch1.xlsx');
        const excel2 = path.join(inputs, 'batch2.xlsx');
        await fsp.writeFile(excel1, 'batch-1-v1');
        await fsp.writeFile(excel2, 'batch-2-v1');

        const cfg: Config = { inputs: [inputs], outputs: { default: outA, other: outB }, port: 0 };
        await fsp.writeFile(path.join(home, 'config.json'), JSON.stringify(cfg));

        const rows1: Row[] = [
            {
                platform: 'xhs', sheet: 'Sheet1', row: 2, id: '660000000000000000000001', key: 'xiaohongshu:660000000000000000000001',
                title: 'CrashRow', author: 'A', page: 'https://www.xiaohongshu.com/explore/660000000000000000000001?xsec_token=TOPSECRET_PAGE',
                direct: 'https://sns-video-bd.xhscdn.com/crash1.mp4?token=TOPSECRET_DIRECT',
            },
            {
                platform: 'dy', sheet: 'Sheet1', row: 3, id: '7000000000000000002', key: 'douyin:7000000000000000002',
                title: 'SecondRow', author: 'B', page: 'https://www.douyin.com/video/7000000000000000002',
                direct: 'https://v3-web.douyinvod.com/second2.mp4?sign=TOPSECRET_DY',
            },
        ];
        const rows2: Row[] = [
            {
                platform: 'dy', sheet: 'Sheet1', row: 2, id: '7000000000000000099', key: 'douyin:7000000000000000099',
                title: 'OtherBatch', author: 'C', direct: 'https://v3-web.douyinvod.com/other.mp4',
            },
        ];

        const rowsByFile = new Map<string, Row[]>([[await fsp.realpath(excel1), rows1], [await fsp.realpath(excel2), rows2]]);
        let fetchCount = 0;
        const mediaFetch: FetchFn = async (u) => {
            fetchCount += 1;
            const buf = String(u).includes('crash1') ? realMp4A : realMp4B;
            return new Response(buf, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(buf.length) } });
        };

        // 1. dryRun performs zero media fetches and creates zero tasks
        let simulateCrashResolve!: () => void;
        const crashTriggered = new Promise<void>(r => { simulateCrashResolve = r; });
        let crashArmed = true;

        const archive1 = createTestArchive({ rowsByFile, useRealFfmpegVerify: true });
        let d1: Awaited<ReturnType<typeof createDaemon>> | null = null;
        let d2: Awaited<ReturnType<typeof createDaemon>> | null = null;
        let d3: Awaited<ReturnType<typeof createDaemon>> | null = null;
        try {
        d1 = await createDaemon({
            home,
            port: 0,
            archive: archive1,
            fetchFn: mediaFetch,
            backoffBaseMs: 5,
            onAfterCommit: async (_taskId, idx) => {
                if (crashArmed && idx === 0) {
                    crashArmed = false;
                    simulateCrashResolve();
                    // Throw to simulate sudden crash right after file moved to disk, BEFORE DB status update!
                    throw new Error('SIMULATED_CRASH_IN_COMMIT_WINDOW');
                }
            },
        });

        const dry = await call('archive_excel', { input: 'batch1.xlsx', dryRun: true }, { home });
        assert.equal(dry.dryRun, true);
        assert.equal(dry.totalRows, 2);
        assert.equal(dry.uniqueWorks, 2);
        assert.equal(dry.estimatedBytes, null);
        assert.equal(fetchCount, 0);
        assert.equal(d1.store.listRecentTasks().length, 0);

        // 2. Concurrent dual-client identical submission returns same taskId with zero double-writes
        const [sub1, sub2] = await Promise.all([
            call('archive_excel', { input: 'batch1.xlsx' }, { home }),
            call('archive_excel', { input: 'batch1.xlsx' }, { home }),
        ]);
        assert.equal(sub1.taskId, sub2.taskId);
        assert.equal(Boolean(sub1.duplicate) !== Boolean(sub2.duplicate), true);

        // 3. Submitting a DIFFERENT Excel into the same output alias is rejected (no implicit append!)
        await assert.rejects(
            () => call('archive_excel', { input: 'batch2.xlsx' }, { home }),
            (err: { code?: string }) => err.code === 'batch_busy' || err.code === 'batch_conflict',
        );

        // Wait for crash window to fire on item 0 (committed to disk, pending_commit_* still in DB, status still pending!)
        await crashTriggered;
        await new Promise(r => setTimeout(r, 80));

        // Verify item 0 is committed on disk, still NOT marked downloaded in DB (crash window!)
        assert.equal(archive1.committedPaths.length >= 1, true);
        const item0BeforeRestart = d1.store.getItem(sub1.taskId, 0)!;
        assert.equal(item0BeforeRestart.entry.status, 'pending');
        assert.ok(item0BeforeRestart.pendingCommitMedia);

        // Verify ZERO secrets/tokens/page/direct leaked into SQLite!
        await d1.stop();
        const rawDb = new DatabaseSync(path.join(home, 'bridge.db'), { readOnly: true });
        const dbDump = JSON.stringify({
            tasks: rawDb.prepare('SELECT * FROM tasks').all(),
            items: rawDb.prepare('SELECT * FROM items').all(),
        });
        rawDb.close();
        assert.equal(dbDump.includes('TOPSECRET'), false);
        assert.equal(dbDump.includes('douyinvod.com'), false);
        assert.equal(dbDump.includes('xhscdn.com'), false);
        assert.equal(dbDump.includes('xsec_token'), false);

        // 4. Restart daemon -> startup reconciliation MUST recover item 0 from disk by bytes + SHA-256 WITHOUT re-downloading!
        const fetchCountBeforeRestart = fetchCount;
        const archive2 = createTestArchive({ rowsByFile, useRealFfmpegVerify: true });
        d2 = await createDaemon({
            home,
            port: 0,
            archive: archive2,
            fetchFn: mediaFetch,
            backoffBaseMs: 5,
        });

        const item0AfterReconcile = d2.store.getItem(sub1.taskId, 0)!;
        assert.equal(item0AfterReconcile.entry.status, 'downloaded');
        assert.equal(item0AfterReconcile.pendingCommitMedia, undefined);
        assert.equal(fetchCount, fetchCountBeforeRestart); // Did NOT re-download item 0!

        // Resume task finishes item 1 without re-downloading item 0
        await call('resume_task', { taskId: sub1.taskId }, { home });
        let summary = await call('get_task', { taskId: sub1.taskId, sinceRevision: 0, waitMs: 3000 }, { home });
        for (let i = 0; i < 10 && summary.state !== 'completed'; i++) {
            summary = await call('get_task', { taskId: sub1.taskId, sinceRevision: summary.revision, waitMs: 1000 }, { home });
        }
        assert.equal(summary.state, 'completed');
        assert.equal(summary.counts.downloaded, 2);
        assert.equal(fetchCountBeforeRestart, 1); // Only item 0 was fetched before crash!
        assert.equal(fetchCount, 2); // Only item 1 was fetched after restart!

        // 5. If input file changes, resume_task MUST refuse with input_changed!
        await fsp.writeFile(excel1, 'batch-1-MODIFIED');
        await assert.rejects(
            () => call('resume_task', { taskId: sub1.taskId }, { home }),
            (err: { code?: string }) => err.code === 'input_changed',
        );

        // 6. Single download_video with raw URL after daemon restart -> cannot recover source -> need_source
        const singleRes = await call('download_video', {
            url: 'https://www.xiaohongshu.com/explore/660000000000000000000077?xsec_token=SECRET_RAW',
            output: 'other',
        }, { home });
        // Wait for it to enter waiting (chrome offline)
        await new Promise(r => setTimeout(r, 80));
        await d2.stop();

        d3 = await createDaemon({ home, port: 0, archive: createTestArchive({ rowsByFile }), fetchFn: mediaFetch });
        const resumedSingle = await call('resume_task', { taskId: singleRes.taskId }, { home });
        assert.equal(resumedSingle.state, 'failed');
        assert.equal(resumedSingle.exceptions[0].reason, 'need_source');
        const restored = await call('download_video', {
            url: 'https://www.xiaohongshu.com/explore/660000000000000000000077?xsec_token=RENEWED',
            output: 'other',
        }, { home });
        assert.equal(restored.taskId, singleRes.taskId);
        assert.equal(restored.duplicate, true);
        assert.equal(restored.state, 'queued');
        const progress = await call('get_task', { taskId: restored.taskId }, { home });
        assert.equal(progress.counts.failed, 0);
        assert.ok(!JSON.stringify(progress).includes('RENEWED'));
        } finally {
            await d1?.stop();
            await d2?.stop();
            await d3?.stop();
        }
    });

    it('handles fault responses: single-platform pause, consecutive denials, watermark_choice, offline reconnect, and invalid report regeneration', async () => {
        const caseDir = path.join(tmpRoot, 'case-faults');
        const home = path.join(caseDir, 'home');
        const inputs = path.join(caseDir, 'inputs');
        const out1 = path.join(caseDir, 'out1');
        const out2 = path.join(caseDir, 'out2');
        await fsp.mkdir(home, { recursive: true });
        await fsp.mkdir(inputs, { recursive: true });
        await fsp.mkdir(out1, { recursive: true });
        await fsp.mkdir(out2, { recursive: true });

        const f1 = path.join(inputs, 'faults.xlsx');
        const f2 = path.join(inputs, 'denials.xlsx');
        await fsp.writeFile(f1, 'faults');
        await fsp.writeFile(f2, 'denials');

        await fsp.writeFile(path.join(home, 'config.json'), JSON.stringify({
            inputs: [inputs],
            outputs: { default: out1, denials: out2 },
            port: 0,
        }));

        const faultRows: Row[] = [
            // XHS row 1 triggers login pause -> XHS pauses, DY continues!
            {
                platform: 'xhs', sheet: 'S', row: 2, id: '660000000000000000000010', key: 'xiaohongshu:660000000000000000000010',
                title: 'XhsLogin', author: 'U', page: 'https://www.xiaohongshu.com/explore/660000000000000000000010',
            },
            // DY row 1 succeeds via direct
            {
                platform: 'dy', sheet: 'S', row: 3, id: '7000000000000000011', key: 'douyin:7000000000000000011',
                title: 'DyOk', author: 'U', direct: 'https://v3-web.douyinvod.com/ok11.mp4',
            },
            // DY row 2 hits deleted -> stops only that row
            {
                platform: 'dy', sheet: 'S', row: 4, id: '7000000000000000012', key: 'douyin:7000000000000000012',
                title: 'DyDeleted', author: 'U', page: 'https://www.douyin.com/video/7000000000000000012',
            },
            // DY row 3 succeeds via browser fetch fallback after direct 403
            {
                platform: 'dy', sheet: 'S', row: 5, id: '7000000000000000013', key: 'douyin:7000000000000000013',
                title: 'DyBrowserFetch', author: 'U', page: 'https://www.douyin.com/video/7000000000000000013',
            },
            // XHS row 2 has ONLY watermark direct link -> waits when XHS resumes -> watermark_choice
            {
                platform: 'xhs', sheet: 'S', row: 6, id: '660000000000000000000014', key: 'xiaohongshu:660000000000000000000014',
                title: 'XhsBranded', author: 'U',
                direct: 'https://sns-video-bd.xhscdn.com/stream/1/110/259/branded.mp4',
                page: 'https://www.xiaohongshu.com/explore/660000000000000000000014',
            },
        ];

        // Batch 2 tests 3 consecutive distinct-work refresh denials pausing platform
        const denialRows: Row[] = [1, 2, 3, 4].map(n => ({
            platform: 'dy' as const,
            sheet: 'S',
            row: n + 1,
            id: `700000000000000010${n}`,
            key: `douyin:700000000000000010${n}`,
            title: `Deny${n}`,
            author: 'U',
            page: `https://www.douyin.com/video/700000000000000010${n}`,
        }));

        const rowsByFile = new Map<string, Row[]>([
            [await fsp.realpath(f1), faultRows],
            [await fsp.realpath(f2), denialRows],
        ]);
        const archive = createTestArchive({ rowsByFile, invalidIndicesOnce: [1] });

        const d = await createDaemon({
            home,
            port: 0,
            archive,
            backoffBaseMs: 5,
            maxRefreshRounds: 2,
            consecutiveDenialPauseThreshold: 3,
            fetchFn: async (u) => {
                if (String(u).includes('ok11.mp4') || String(u).includes('xhs-clean')) {
                    return new Response(realMp4A, { status: 200, headers: { 'content-length': String(realMp4A.length) } });
                }
                if (String(u).includes('xhs-recovered')) {
                    return new Response(realMp4B, { status: 200, headers: { 'content-length': String(realMp4B.length) } });
                }
                if (String(u).includes('needs-browser.mp4')) {
                    // A platform challenge can be returned as a successful HTML
                    // response. The scheduler must still fall back to the
                    // logged-in browser fetch path.
                    return new Response('<html><title>challenge</title></html>', {
                        status: 200,
                        headers: { 'content-type': 'text/html' },
                    });
                }
                return new Response('gone', { status: 404 });
            },
        });
        let ws: WebSocket | null = null;
        let ws2: WebSocket | null = null;
        try {
        const pair = await call('pair', {}, { home });
        let xhsLoggedIn = false;

        ws = await attachMockChrome(
            d.wsPort,
            pair.secret,
            (msg, sock) => {
                const base = {
                    requestId: msg.requestId, taskId: msg.taskId, platform: msg.platform,
                    expectedId: msg.expectedId, generation: msg.generation, tabId: 10,
                };
                if (msg.expectedId === '660000000000000000000010') {
                    if (!xhsLoggedIn) {
                        sock.send(JSON.stringify({ ...base, type: 'error', reason: 'login' }));
                    } else {
                        sock.send(JSON.stringify({
                            ...base, type: 'sources', id: msg.expectedId,
                            urls: ['https://sns-video-bd.xhscdn.com/xhs-clean.mp4'], title: 'XhsOk', author: 'U',
                        }));
                    }
                    return;
                }
                if (msg.expectedId === '7000000000000000012') {
                    sock.send(JSON.stringify({ ...base, type: 'error', reason: 'deleted' }));
                    return;
                }
                if (msg.expectedId === '7000000000000000013') {
                    sock.send(JSON.stringify({
                        ...base, type: 'sources', id: msg.expectedId,
                        urls: ['https://v3-web.douyinvod.com/needs-browser.mp4'], title: 'DyBrowser', author: 'U',
                    }));
                    return;
                }
                if (msg.expectedId === '660000000000000000000014') {
                    // Only suspected watermark stream returned!
                    sock.send(JSON.stringify({
                        ...base, type: 'sources', id: msg.expectedId,
                        urls: ['https://sns-video-bd.xhscdn.com/stream/1/110/259/only_wm.mp4'], title: 'WmOnly', author: 'U',
                    }));
                    return;
                }
                // Denial batch
                sock.send(JSON.stringify({ ...base, type: 'error', reason: 'blocked_download' }));
            },
            (msg, sock) => {
                const base = {
                    requestId: msg.requestId, taskId: msg.taskId, platform: msg.platform,
                    expectedId: msg.expectedId, generation: msg.generation, tabId: msg.tabId,
                };
                sock.send(JSON.stringify({ ...base, type: 'begin', bytes: realMp4B.length }));
                sock.send(realMp4B);
                sock.send(JSON.stringify({ ...base, type: 'end', bytes: realMp4B.length }));
            },
        );

        // Run batch 1: XHS pauses on login while DY continues all 3 rows!
        const sub1 = await call('archive_excel', { input: 'faults.xlsx' }, { home });
        let s1 = await call('get_task', { taskId: sub1.taskId }, { home });
        for (let i = 0; i < 20 && (s1.state === 'queued' || s1.state === 'running'); i++) {
            s1 = await call('get_task', { taskId: sub1.taskId, sinceRevision: s1.revision, waitMs: 500 }, { home });
        }

        assert.equal(s1.state, 'paused');
        assert.equal(s1.platforms.xhs.state, 'paused');
        assert.equal(s1.platforms.xhs.reason, 'login');
        assert.equal(s1.platforms.dy.state, 'done');
        // Note: archive.reports returned invalidIndicesOnce=[1] (DyOk), so it got marked failed & reports regenerated!
        assert.equal(archive.reportCalls, 2);
        assert.equal(d.store.getItem(sub1.taskId, 1)!.entry.reason, 'integrity_mismatch');
        assert.equal(d.store.getItem(sub1.taskId, 2)!.entry.reason, 'deleted');
        assert.equal(d.store.getItem(sub1.taskId, 3)!.entry.status, 'downloaded');
        assert.equal(d.store.getItem(sub1.taskId, 3)!.entry.route, 'browser');

        // User completes XHS login -> resume_task finishes XHS row 1 and marks XHS row 2 watermark_choice
        xhsLoggedIn = true;
        await call('resume_task', { taskId: sub1.taskId }, { home });
        s1 = await call('get_task', { taskId: sub1.taskId }, { home });
        for (let i = 0; i < 20 && (s1.state === 'queued' || s1.state === 'running'); i++) {
            s1 = await call('get_task', { taskId: sub1.taskId, sinceRevision: s1.revision, waitMs: 500 }, { home });
        }
        assert.equal(d.store.getItem(sub1.taskId, 0)!.entry.status, 'downloaded');
        assert.equal(d.store.getItem(sub1.taskId, 4)!.entry.reason, 'watermark_choice');
        assert.equal(s1.state, 'partial');

        // retry_failed retries integrity_mismatch (recoverable) without retrying deleted (permanent);
        // same-SHA256 match with item 0 safely reuses the verified file instead of duplicating bytes!
        await call('retry_failed', { taskId: sub1.taskId }, { home });
        s1 = await call('get_task', { taskId: sub1.taskId }, { home });
        for (let i = 0; i < 20 && (s1.state === 'queued' || s1.state === 'running'); i++) {
            s1 = await call('get_task', { taskId: sub1.taskId, sinceRevision: s1.revision, waitMs: 500 }, { home });
        }
        assert.equal(d.store.getItem(sub1.taskId, 1)!.entry.status, 'reused');
        assert.equal(d.store.getItem(sub1.taskId, 2)!.entry.reason, 'deleted');

        // Batch 2: 3 consecutive distinct-work refresh denials pause DY before attempting 4th work!
        const sub2 = await call('archive_excel', { input: 'denials.xlsx', output: 'denials' }, { home });
        let s2 = await call('get_task', { taskId: sub2.taskId }, { home });
        for (let i = 0; i < 20 && (s2.state === 'queued' || s2.state === 'running'); i++) {
            s2 = await call('get_task', { taskId: sub2.taskId, sinceRevision: s2.revision, waitMs: 500 }, { home });
        }
        assert.equal(s2.state, 'paused');
        assert.equal(s2.platforms.dy.state, 'paused');
        assert.equal(s2.platforms.dy.reason, 'blocked_download');
        assert.equal(d.store.getItem(sub2.taskId, 3)!.entry.status, 'pending'); // 4th row untouched!

        // Offline graceful degradation: disconnect Chrome -> refresh row waits without consuming rounds -> reconnect auto-resumes!
        ws.close();
        await new Promise(r => setTimeout(r, 50));

        const f3 = path.join(inputs, 'offline.xlsx');
        await fsp.writeFile(f3, 'offline');
        const out3 = path.join(caseDir, 'out3');
        await fsp.mkdir(out3, { recursive: true });
        await fsp.writeFile(path.join(home, 'config.json'), JSON.stringify({
            inputs: [inputs],
            outputs: { default: out1, denials: out2, off: out3 },
            port: 0,
        }));
        rowsByFile.set(await fsp.realpath(f3), [
            { platform: 'dy', sheet: 'S', row: 2, id: '7000000000000000201', key: 'douyin:7000000000000000201', title: 'DirectOk', author: 'U', direct: 'https://v3-web.douyinvod.com/ok11.mp4' },
            { platform: 'xhs', sheet: 'S', row: 3, id: '660000000000000000000202', key: 'xiaohongshu:660000000000000000000202', title: 'NeedsBrowser', author: 'U', page: 'https://www.xiaohongshu.com/explore/660000000000000000000202' },
        ]);

        const sub3 = await call('archive_excel', { input: 'offline.xlsx', output: 'off' }, { home });
        let s3 = await call('get_task', { taskId: sub3.taskId }, { home });
        for (let i = 0; i < 20 && (s3.state === 'queued' || s3.state === 'running'); i++) {
            s3 = await call('get_task', { taskId: sub3.taskId, sinceRevision: s3.revision, waitMs: 500 }, { home });
        }
        assert.equal(s3.state, 'paused');
        assert.equal(d.store.getItem(sub3.taskId, 0)!.entry.status, 'downloaded'); // Direct succeeded offline!
        assert.equal(d.store.getItem(sub3.taskId, 1)!.entry.status, 'waiting');
        assert.equal(d.store.getItem(sub3.taskId, 1)!.entry.reason, 'offline');
        assert.equal(d.store.getItem(sub3.taskId, 1)!.entry.rounds, 0); // Did NOT consume rounds!

        // Reconnect Chrome -> automatically wakes up waiting offline row and completes task!
        ws2 = await attachMockChrome(d.wsPort, pair.secret, (msg, sock) => {
            sock.send(JSON.stringify({
                type: 'sources',
                requestId: msg.requestId, taskId: msg.taskId, platform: msg.platform,
                expectedId: msg.expectedId, generation: msg.generation, tabId: 9,
                id: msg.expectedId,
                urls: ['https://sns-video-bd.xhscdn.com/xhs-recovered.mp4'],
                title: 'Recovered', author: 'U',
            }));
        });
        for (let i = 0; i < 20 && s3.state !== 'completed'; i++) {
            s3 = await call('get_task', { taskId: sub3.taskId, sinceRevision: s3.revision, waitMs: 1000 }, { home });
        }
        assert.equal(s3.state, 'completed');
        assert.equal(s3.counts.downloaded, 2);

        // Unverified handling when ffmpeg/ffprobe are unavailable -> resume_task(filter='unverified') after tools restored
        const f4 = path.join(inputs, 'unverified.xlsx');
        await fsp.writeFile(f4, 'unverified');
        const out4 = path.join(caseDir, 'out4');
        await fsp.mkdir(out4, { recursive: true });
        await fsp.writeFile(path.join(home, 'config.json'), JSON.stringify({
            inputs: [inputs],
            outputs: { default: out1, denials: out2, off: out3, unv: out4 },
            port: 0,
        }));
        rowsByFile.set(await fsp.realpath(f4), [
            { platform: 'dy', sheet: 'S', row: 2, id: '7000000000000000301', key: 'douyin:7000000000000000301', title: 'UnvWork', author: 'U', direct: 'https://v3-web.douyinvod.com/ok11.mp4' },
        ]);
        // Close daemon d and test unverified -> restored tools with fresh daemon
        ws2.close();
        ws2 = null;
        await d.stop();

        const toolsFlag = { ffmpeg: false, ffprobe: false };
        const unvArchive = createTestArchive({ rowsByFile, toolsAvailable: toolsFlag });
        const dUnv = await createDaemon({
            home,
            port: 0,
            archive: unvArchive,
            backoffBaseMs: 5,
            fetchFn: async () => new Response(realMp4A, { status: 200, headers: { 'content-length': String(realMp4A.length) } }),
        });
        try {
            const sub4 = await call('archive_excel', { input: 'unverified.xlsx', output: 'unv' }, { home });
            let s4 = await call('get_task', { taskId: sub4.taskId }, { home });
            for (let i = 0; i < 20 && (s4.state === 'queued' || s4.state === 'running'); i++) {
                s4 = await call('get_task', { taskId: sub4.taskId, sinceRevision: s4.revision, waitMs: 500 }, { home });
            }
            assert.equal(s4.counts.unverified, 1);
            assert.equal(s4.state, 'failed');

            // Restore tools and resume specifically filter='unverified'
            toolsFlag.ffmpeg = true;
            toolsFlag.ffprobe = true;
            await call('resume_task', { taskId: sub4.taskId, filter: 'unverified' }, { home });
            s4 = await call('get_task', { taskId: sub4.taskId }, { home });
            for (let i = 0; i < 20 && (s4.state === 'queued' || s4.state === 'running'); i++) {
                s4 = await call('get_task', { taskId: sub4.taskId, sinceRevision: s4.revision, waitMs: 500 }, { home });
            }
            assert.equal(s4.state, 'completed');
            assert.equal(s4.counts.downloaded, 1);

            // Clean stop via IPC 'stop' method
            const stopResp = await call('stop', {}, { home });
            assert.equal(stopResp.stopping, true);
            await dUnv.waitStopped;
        } finally {
            await dUnv.stop();
        }
        } finally {
            ws?.close();
            ws2?.close();
            await d.stop();
        }
    });

    it('processes a large synthetic batch automatically without row-by-row intervention and keeps summary <= 2048 bytes', async () => {
        const caseDir = path.join(tmpRoot, 'case-large-batch');
        const home = path.join(caseDir, 'home');
        const inputs = path.join(caseDir, 'inputs');
        const outDir = path.join(caseDir, 'batch-large');
        await fsp.mkdir(home, { recursive: true });
        await fsp.mkdir(inputs, { recursive: true });
        await fsp.mkdir(outDir, { recursive: true });

        const excelPath = path.join(inputs, 'synthetic-large-batch.xlsx');
        await fsp.writeFile(excelPath, 'synthetic-large-batch-fixture');
        await fsp.writeFile(path.join(home, 'config.json'), JSON.stringify({
            inputs: [inputs],
            outputs: { default: outDir },
            port: 0,
        }));

        // Seed 5 pre-existing verified historical files for reuse
        const histEntries: Entry[] = [];
        const histDir = path.join(outDir, '视频', '小红书');
        await fsp.mkdir(histDir, { recursive: true });
        for (let h = 1; h <= 5; h++) {
            const id = `66000000000000000000${String(h).padStart(4, '0')}`;
            const content = Buffer.from(`HISTORICAL_VALID_MP4_PAYLOAD_${h}_${'x'.repeat(64)}`);
            const filePath = path.join(histDir, `${id}_hist.mp4`);
            await fsp.writeFile(filePath, content);
            histEntries.push({
                platform: 'xhs', sheet: '小红书', row: h + 1, id, key: `xiaohongshu:${id}`,
                title: `Hist ${h}`, author: 'HistAuthor', status: 'downloaded',
                relativePath: path.relative(outDir, filePath).split(path.sep).join('/'),
                media: {
                    bytes: content.length,
                    sha256: crypto.createHash('sha256').update(content).digest('hex'),
                    duration: 5, width: 160, height: 120, videoCodec: 'h264', audioCodec: 'aac', ext: 'mp4',
                },
            });
        }

        // Construct a large synthetic batch:
        // - 5 historical reuse (rows 1..5)
        // - 20 in-batch duplicates referencing earlier works (rows 6..25)
        // - 10 browser-refreshed works (rows 26..35)
        // - 4 permanent parse/source failures (2 id_conflict, 2 need_source) (rows 36..39)
        // - 281 direct-download unique works split across xhs & dy (rows 40..320)
        const rows: Row[] = [];
        for (let i = 1; i <= 320; i++) {
            const isDy = i % 2 === 0;
            const platform: Platform = isDy ? 'dy' : 'xhs';
            const sheet = isDy ? '抖音视频' : '小红书视频';

            if (i <= 5) {
                const id = `66000000000000000000${String(i).padStart(4, '0')}`;
                rows.push({
                    platform: 'xhs', sheet: '小红书视频', row: i + 1, id, key: `xiaohongshu:${id}`,
                    title: `HistWork_${i}`, author: 'Author',
                    direct: `https://sns-video-bd.xhscdn.com/hist_${i}.mp4?token=SECRET_${i}`,
                });
            } else if (i <= 25) {
                // Duplicate of row 40..59 (same work ID)
                const target = 40 + (i - 6);
                const dupDy = target % 2 === 0;
                const id = dupDy ? `710000000000000${String(target).padStart(4, '0')}` : `66000000000000000000${String(target).padStart(4, '0')}`;
                rows.push({
                    platform: dupDy ? 'dy' : 'xhs',
                    sheet: dupDy ? '抖音视频' : '小红书视频',
                    row: i + 1,
                    id,
                    key: `${dupDy ? 'douyin' : 'xiaohongshu'}:${id}`,
                    title: `DupOf_${target}`,
                    author: 'Author',
                    direct: dupDy
                        ? `https://v3-web.douyinvod.com/work_${target}.mp4?sig=SECRET_${target}`
                        : `https://sns-video-bd.xhscdn.com/work_${target}.mp4?sig=SECRET_${target}`,
                });
            } else if (i <= 35) {
                const id = isDy ? `710000000000000${String(i).padStart(4, '0')}` : `66000000000000000000${String(i).padStart(4, '0')}`;
                rows.push({
                    platform, sheet, row: i + 1, id, key: `${isDy ? 'douyin' : 'xiaohongshu'}:${id}`,
                    title: `RefreshWork_${i}`, author: 'Author',
                    direct: isDy ? `https://v3-web.douyinvod.com/expired_${i}.mp4` : `https://sns-video-bd.xhscdn.com/expired_${i}.mp4`,
                    page: isDy
                        ? `https://www.douyin.com/video/${id}`
                        : `https://www.xiaohongshu.com/explore/${id}?xsec_token=SECRET_XHS_${i}`,
                });
            } else if (i <= 37) {
                rows.push({
                    platform, sheet, row: i + 1, key: `${sheet}:${i + 1}`,
                    title: `Conflict_${i}`, author: 'Author', error: 'id_conflict',
                });
            } else if (i <= 39) {
                rows.push({
                    platform, sheet, row: i + 1, key: `${sheet}:${i + 1}`,
                    title: `NoSource_${i}`, author: 'Author',
                });
            } else {
                const id = isDy ? `710000000000000${String(i).padStart(4, '0')}` : `66000000000000000000${String(i).padStart(4, '0')}`;
                rows.push({
                    platform, sheet, row: i + 1, id, key: `${isDy ? 'douyin' : 'xiaohongshu'}:${id}`,
                    title: `Work_${i}`, author: `Author_${i}`,
                    direct: isDy
                        ? `https://v3-web.douyinvod.com/work_${i}.mp4?sig=SECRET_${i}`
                        : `https://sns-video-bd.xhscdn.com/work_${i}.mp4?sig=SECRET_${i}`,
                });
            }
        }
        assert.equal(rows.length, 320);

        const rowsByFile = new Map<string, Row[]>([[await fsp.realpath(excelPath), rows]]);
        const archive = createTestArchive({ rowsByFile, historyEntries: histEntries });

        const d = await createDaemon({
            home,
            port: 0,
            archive,
            backoffBaseMs: 1,
            revisionBatchInterval: 50,
            fetchFn: async (u) => {
                const s = String(u);
                if (s.includes('expired_')) {
                    return new Response('expired', { status: 403 });
                }
                const payload = Buffer.from(`SYNTHETIC_VIDEO_${s.split('?')[0]}_${'0'.repeat(32)}`);
                return new Response(payload, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(payload.length) } });
            },
        });

        const pair = await call('pair', {}, { home });
        const ws = await attachMockChrome(d.wsPort, pair.secret, (msg, sock) => {
            const host = msg.platform === 'dy' ? 'v3-web.douyinvod.com' : 'sns-video-bd.xhscdn.com';
            sock.send(JSON.stringify({
                type: 'sources',
                requestId: msg.requestId, taskId: msg.taskId, platform: msg.platform,
                expectedId: msg.expectedId, generation: msg.generation, tabId: 3,
                id: msg.expectedId,
                urls: [`https://${host}/refreshed_${msg.expectedId}.mp4?sig=SECRET_REF`],
                title: `Refreshed ${msg.expectedId}`, author: 'Author',
            }));
        });

        const submit = await call('archive_excel', { input: 'synthetic-large-batch.xlsx' }, { home });
        assert.equal(submit.totalRows, 320);

        // The client waits via get_task(sinceRevision, waitMs) with zero row-by-row intervention!
        let getTaskCalls = 0;
        let maxSummaryBytes = 0;
        let summary = await call('get_task', { taskId: submit.taskId }, { home });
        getTaskCalls += 1;
        maxSummaryBytes = Math.max(maxSummaryBytes, Buffer.byteLength(JSON.stringify(summary), 'utf8'));

        while (summary.state === 'queued' || summary.state === 'running') {
            summary = await call('get_task', {
                taskId: submit.taskId,
                sinceRevision: summary.revision,
                waitMs: 5_000,
            }, { home });
            getTaskCalls += 1;
            const bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
            maxSummaryBytes = Math.max(maxSummaryBytes, bytes);
            assert.ok(bytes <= 2048, `get_task summary exceeded 2048 bytes: ${bytes}`);
        }

        // Verify final counts & exact accounting invariant
        assert.equal(summary.state, 'partial'); // 316 succeeded + 4 intentional failures
        const c = summary.counts;
        assert.equal(c.totalRows, 320);
        assert.equal(c.downloaded + c.reused + c.skipped + c.unfinished, 320);
        assert.equal(c.downloaded, 291); // 281 direct + 10 refreshed
        assert.equal(c.refreshedSucceeded, 10);
        assert.equal(c.reused, 25); // 5 historical + 20 in-batch duplicates
        assert.equal(c.failed, 4); // 2 id_conflict + 2 need_source
        assert.equal(c.unfinished, 4);
        assert.equal(c.uniqueWorks, 300); // 320 - 20 duplicates
        assert.equal(c.newFiles, 291);
        assert.ok(maxSummaryBytes <= 2048, `max summary bytes ${maxSummaryBytes} <= 2048`);
        assert.ok(getTaskCalls <= 20, `expected compact agent polling, got ${getTaskCalls} calls`);

        const overview = await call('get_report', {taskId:submit.taskId}, {home});
        assert.equal(overview.totalFailures,4);
        assert.deepEqual(overview.failures,[]);
        // Verify paginated report
        const page1 = await call('get_report', { taskId: submit.taskId, offset: 0, limit: 2 }, { home });
        assert.equal(page1.totalFailures, 4);
        assert.equal(page1.failures.length, 2);
        assert.equal(page1.hasMore, true);
        const page2 = await call('get_report', { taskId: submit.taskId, offset: 2, limit: 2 }, { home });
        assert.equal(page2.failures.length, 2);
        assert.equal(page2.hasMore, false);

        // Verify ZERO secrets/tokens in SQLite after the large-batch run
        ws.close();
        await d.stop();
        const rawDb = new DatabaseSync(path.join(home, 'bridge.db'), { readOnly: true });
        const allText = JSON.stringify({
            tasks: rawDb.prepare('SELECT * FROM tasks').all(),
            items: rawDb.prepare('SELECT * FROM items').all(),
        });
        rawDb.close();
        assert.equal(allText.includes('SECRET_'), false);
        assert.equal(allText.includes('xsec_token'), false);

        // Record observed metrics for test output
        console.log(`[large-batch benchmark] get_task calls=${getTaskCalls}, max_summary_bytes=${maxSummaryBytes}`);
    });

    it('regressions: strict 206 strong ETag, body timeout, dryRun no-mkdir, user .part preservation, revoked output alias, forged manifest re-verify, no sheet:row reuse, single-task isolation, parseSource error, 429 cooldown, mid-task reconnect & report failure recovery', async () => {
        const regDir = path.join(tmpRoot, 'case-regressions');
        const home = path.join(regDir, 'home');
        const inputs = path.join(regDir, 'inputs');
        const outNonExistent = path.join(regDir, 'not-created-yet');
        const outSingle = path.join(regDir, 'out-single');
        const outHist = path.join(regDir, 'out-hist');
        const outSched = path.join(regDir, 'out-sched');
        const outRep = path.join(regDir, 'out-rep');
        await fsp.mkdir(home, { recursive: true });
        await fsp.mkdir(inputs, { recursive: true });
        await fsp.mkdir(outSingle, { recursive: true });
        await fsp.mkdir(outHist, { recursive: true });
        await fsp.mkdir(outSched, { recursive: true });
        await fsp.mkdir(outRep, { recursive: true });

        // 1. 206 continuation rejects Last-Modified-only and weak W/"etag" (requires strong ETag)
        const mid = Math.floor(realMp4A.length / 2);
        const pLmOnly = path.join(regDir, 'lm206.part');
        const rLm = await downloadDirectToPart('https://sns-video-bd.xhscdn.com/v.mp4', 'xhs', pLmOnly, {
            backoffBaseMs: 1,
            fetchFn: async () => new Response(realMp4A.subarray(0, mid), {
                status: 206,
                headers: {
                    'content-range': `bytes 0-${mid - 1}/${realMp4A.length}`,
                    'last-modified': 'Wed, 21 Oct 2025 07:28:00 GMT',
                },
            }),
        });
        assert.equal(rLm.ok, false);
        assert.equal(rLm.kind, 'invalid_media');

        const pWeak = path.join(regDir, 'weak206.part');
        const rWeak = await downloadDirectToPart('https://sns-video-bd.xhscdn.com/v.mp4', 'xhs', pWeak, {
            backoffBaseMs: 1,
            fetchFn: async () => new Response(realMp4A.subarray(0, mid), {
                status: 206,
                headers: {
                    'content-range': `bytes 0-${mid - 1}/${realMp4A.length}`,
                    etag: 'W/"weak-v1"',
                },
            }),
        });
        assert.equal(rWeak.ok, false);
        assert.equal(rWeak.kind, 'invalid_media');

        // 2. Body read inactivity timeout aborts stalled stream and removes .part
        const pStall = path.join(regDir, 'stall.part');
        const rStall = await downloadDirectToPart('https://v3-web.douyinvod.com/stall.mp4', 'dy', pStall, {
            backoffBaseMs: 1,
            bodyReadTimeoutMs: 40,
            fetchFn: async () => {
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(realMp4A.subarray(0, 32));
                        // Intentionally never enqueue more or close!
                    },
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'content-type': 'video/mp4', 'content-length': String(realMp4A.length) },
                });
            },
        });
        assert.equal(rStall.ok, false);
        assert.equal(rStall.kind, 'transient');
        await assert.rejects(() => fsp.stat(pStall));

        // 3. 429 Retry-After > 3600s is NOT truncated
        const pLong429 = path.join(regDir, 'long429.part');
        const rLong429 = await downloadDirectToPart('https://v3-web.douyinvod.com/rl.mp4', 'dy', pLong429, {
            backoffBaseMs: 1,
            fetchFn: async () => new Response('slow', { status: 429, headers: { 'retry-after': '7200' } }),
        });
        assert.equal(rLong429.ok, false);
        if (!rLong429.ok) assert.equal(rLong429.retryAfter, 7200);

        // Setup daemon config & files for daemon/scheduler regressions
        const dryXlsx = path.join(inputs, 'dry.xlsx');
        const histXlsx = path.join(inputs, 'hist.xlsx');
        const schedXlsx = path.join(inputs, 'sched.xlsx');
        const repXlsx = path.join(inputs, 'rep.xlsx');
        await fsp.writeFile(dryXlsx, 'dry');
        await fsp.writeFile(histXlsx, 'hist');
        await fsp.writeFile(schedXlsx, 'sched');
        await fsp.writeFile(repXlsx, 'rep');

        await fsp.writeFile(path.join(home, 'config.json'), JSON.stringify({
            inputs: [inputs],
            outputs: {
                default: outSingle,
                missing_out: outNonExistent,
                hist: outHist,
                sched: outSched,
                rep: outRep,
            },
            port: 0,
        }));

        // Seed outHist with:
        // (a) a FORGED manifest file (plain text masquerading as mp4 -> reusable() passes bytes+sha256, verify() MUST reject!)
        // (b) a valid historical ID-less entry (key='小红书视频:2') that MUST NOT be cross-reused by row 2 without ID!
        const histXhsDir = path.join(outHist, '视频', '小红书');
        await fsp.mkdir(histXhsDir, { recursive: true });
        const forgedFile = path.join(histXhsDir, '660000000000000000009001_forged.mp4');
        const forgedBytes = Buffer.from('NOT_A_REAL_VIDEO_FORGED_MANIFEST_DATA_1234567890');
        await fsp.writeFile(forgedFile, forgedBytes);

        const idlessHistFile = path.join(histXhsDir, 'r2_old.mp4');
        await fsp.writeFile(idlessHistFile, realMp4C);

        const histEntries: Entry[] = [
            {
                platform: 'xhs', sheet: '小红书视频', row: 2,
                id: '660000000000000000009001', key: 'xiaohongshu:660000000000000000009001',
                title: 'Forged', author: 'A', status: 'downloaded',
                relativePath: path.relative(outHist, forgedFile).split(path.sep).join('/'),
                media: {
                    bytes: forgedBytes.length,
                    sha256: crypto.createHash('sha256').update(forgedBytes).digest('hex'),
                    duration: 1, width: 160, height: 120, videoCodec: 'h264', audioCodec: 'aac', ext: 'mp4',
                },
            },
            {
                platform: 'xhs', sheet: '小红书视频', row: 3,
                key: '小红书视频:3',
                title: 'OldNoId', author: 'A', status: 'downloaded',
                relativePath: path.relative(outHist, idlessHistFile).split(path.sep).join('/'),
                media: {
                    bytes: realMp4C.length,
                    sha256: crypto.createHash('sha256').update(realMp4C).digest('hex'),
                    duration: 1, width: 160, height: 120, videoCodec: 'h264', audioCodec: 'aac', ext: 'mp4',
                },
            },
        ];

        const rowsByFile = new Map<string, Row[]>([
            [await fsp.realpath(dryXlsx), [{
                platform: 'dy', sheet: '抖音视频', row: 2, id: '7000000000000009000', key: 'douyin:7000000000000009000',
                title: 'Dry', author: 'A', direct: 'https://v3-web.douyinvod.com/dry.mp4',
            }]],
            [await fsp.realpath(histXlsx), [
                {
                    // Must reject forged historical manifest (real ffprobe verify fails!) and download fresh real MP4 instead
                    platform: 'xhs', sheet: '小红书视频', row: 2,
                    id: '660000000000000000009001', key: 'xiaohongshu:660000000000000000009001',
                    title: 'Title with https://sns-video-bd.xhscdn.com/stream/1/SECRET_PATH_SIG/v.mp4',
                    author: 'Author https://v3-web.douyinvod.com/p/DY_SIG_SECRET/a.mp4',
                    direct: 'https://sns-video-bd.xhscdn.com/fresh-real.mp4',
                },
                {
                    // ID-less row matching old sheet:row MUST NOT reuse old idlessHistFile!
                    platform: 'xhs', sheet: '小红书视频', row: 3,
                    key: '小红书视频:3',
                    title: 'NewNoId', author: 'B',
                    direct: 'https://sns-video-bd.xhscdn.com/fresh-real-b.mp4',
                },
            ]],
            [await fsp.realpath(schedXlsx), [
                // XHS hits 429 Retry-After: 60 (long cooldown), DY needs browser while offline then reconnects!
                {
                    platform: 'xhs', sheet: '小红书视频', row: 2,
                    id: '660000000000000000009101', key: 'xiaohongshu:660000000000000000009101',
                    title: 'Xhs429', author: 'A',
                    direct: 'https://sns-video-bd.xhscdn.com/rate-limited.mp4',
                },
                {
                    platform: 'dy', sheet: '抖音视频', row: 3,
                    id: '7000000000000009102', key: 'douyin:7000000000000009102',
                    title: 'DyOfflineThenReconnect', author: 'B',
                    direct: 'https://v3-web.douyinvod.com/expired-same-url.mp4',
                    page: 'https://www.douyin.com/video/7000000000000009102',
                },
            ]],
            [await fsp.realpath(repXlsx), [{
                platform: 'dy', sheet: '抖音视频', row: 2,
                id: '7000000000000009201', key: 'douyin:7000000000000009201',
                title: 'RepFail', author: 'A',
                direct: 'https://v3-web.douyinvod.com/rep-ok.mp4',
            }]],
        ]);

        let failReportsOnce = true;
        let expiredUrlHits = 0;
        let xhs429Hits = 0;

        const baseArchive = createTestArchive({ rowsByFile, useRealFfmpegVerify: true, historyEntries: histEntries });
        const strictArchive: Archive = {
            ...baseArchive,
            // Simulate archive.history creating outputDir if called on a missing path!
            async history(root: string) {
                await fsp.mkdir(root, { recursive: true });
                return baseArchive.history(root);
            },
            // Simulate archive.parseSource returning { error } on conflict!
            parseSource(text: string, expectedId?: string): Row {
                if (text.includes('conflict_source')) {
                    return {
                        platform: 'dy', sheet: 'single', row: 1, key: 'single:1',
                        title: '', author: '', error: 'id_conflict',
                    };
                }
                const r = baseArchive.parseSource(text, expectedId);
                r.direct = text.includes('7000000000000009301')
                    ? 'https://v3-web.douyinvod.com/single-a.mp4'
                    : 'https://v3-web.douyinvod.com/single-b.mp4';
                return r;
            },
            async reports(root: string, entries: Entry[]) {
                if ((path.basename(root) === 'out-rep' || root.includes(`${path.sep}out-rep${path.sep}`)) && failReportsOnce) {
                    failReportsOnce = false;
                    throw new Error('disk_readonly_report_failure');
                }
                return baseArchive.reports(root, entries);
            },
        };

        let d: Awaited<ReturnType<typeof createDaemon>> | null = null;
        let dRestart: Awaited<ReturnType<typeof createDaemon>> | null = null;
        let ws: WebSocket | null = null;
        try {
            d = await createDaemon({
                home,
                port: 0,
                archive: strictArchive,
                backoffBaseMs: 1,
                fetchFn: async (u) => {
                    const s = String(u);
                    if (s.includes('rate-limited.mp4')) {
                        xhs429Hits += 1;
                        return new Response('slow', { status: 429, headers: { 'retry-after': '60' } });
                    }
                    if (s.includes('expired-same-url.mp4')) {
                        expiredUrlHits += 1;
                        return new Response('gone', { status: 404 });
                    }
                    const buf = s.includes('fresh-real-b') || s.includes('single-b') ? realMp4B : realMp4A;
                    return new Response(buf, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(buf.length) } });
                },
            });

            // 4. dryRun MUST NOT create missing_out even though strictArchive.history() calls mkdir!
            const dryRes = await call('archive_excel', { input: 'dry.xlsx', output: 'missing_out', dryRun: true }, { home });
            assert.equal(dryRes.dryRun, true);
            await assert.rejects(() => fsp.stat(outNonExistent));

            // 5. archive.parseSource returning { error } fails fast without creating a task
            await assert.rejects(
                () => call('download_video', { url: 'https://www.douyin.com/video/conflict_source' }, { home }),
                (err: { code?: string }) => err.code === 'id_conflict',
            );

            // 6. Two sequential single downloads under same output alias get ISOLATED stable subdirs & reports (no clobber!)
            const sA = await call('download_video', { url: 'https://www.douyin.com/video/7000000000000009301' }, { home });
            let sumA = await call('get_task', { taskId: sA.taskId }, { home });
            for (let i = 0; i < 20 && (sumA.state === 'queued' || sumA.state === 'running'); i++) {
                sumA = await call('get_task', { taskId: sA.taskId, sinceRevision: sumA.revision, waitMs: 500 }, { home });
            }
            assert.equal(sumA.state, 'completed');

            const sB = await call('download_video', { url: 'https://www.douyin.com/video/7000000000000009302' }, { home });
            let sumB = await call('get_task', { taskId: sB.taskId }, { home });
            for (let i = 0; i < 20 && (sumB.state === 'queued' || sumB.state === 'running'); i++) {
                sumB = await call('get_task', { taskId: sB.taskId, sinceRevision: sumB.revision, waitMs: 500 }, { home });
            }
            assert.equal(sumB.state, 'completed');
            assert.notEqual(sA.outputDir, sB.outputDir);
            assert.notEqual(sumA.reports.index, sumB.reports.index);
            await fsp.stat(sumA.reports.index);
            await fsp.stat(sumB.reports.index);

            // Excel submission into alias already used by single downloads is rejected (Excel owns its root exclusively!)
            await assert.rejects(
                () => call('archive_excel', { input: 'dry.xlsx' }, { home }),
                (err: { code?: string }) => err.code === 'batch_conflict',
            );

            // 7. Forged old manifest rejected by media re-verify + ID-less sheet:row NOT cross-reused + path-signed URL redacted in DB!
            const subHist = await call('archive_excel', { input: 'hist.xlsx', output: 'hist' }, { home });
            let sumHist = await call('get_task', { taskId: subHist.taskId }, { home });
            for (let i = 0; i < 20 && (sumHist.state === 'queued' || sumHist.state === 'running'); i++) {
                sumHist = await call('get_task', { taskId: subHist.taskId, sinceRevision: sumHist.revision, waitMs: 500 }, { home });
            }
            assert.equal(sumHist.state, 'completed');
            assert.equal(sumHist.counts.downloaded, 2); // Neither forged manifest nor sheet:row was reused!
            assert.equal(sumHist.counts.reused, 0);

            const item0Hist = d.store.getItem(subHist.taskId, 0)!;
            assert.equal(item0Hist.entry.title.includes('SECRET_PATH_SIG'), false);
            assert.equal(item0Hist.entry.author.includes('DY_SIG_SECRET'), false);

            // 8. Report generation failure MUST NOT silently mark completed; resume_task recovers and completes!
            const subRep = await call('archive_excel', { input: 'rep.xlsx', output: 'rep' }, { home });
            let sumRep = await call('get_task', { taskId: subRep.taskId }, { home });
            for (let i = 0; i < 20 && (sumRep.state === 'queued' || sumRep.state === 'running'); i++) {
                sumRep = await call('get_task', { taskId: subRep.taskId, sinceRevision: sumRep.revision, waitMs: 500 }, { home });
            }
            assert.equal(sumRep.state, 'partial'); // NOT completed!
            assert.ok(sumRep.reportError?.includes('report_generation_failed'));

            await call('resume_task', { taskId: subRep.taskId }, { home });
            sumRep = await call('get_task', { taskId: subRep.taskId }, { home });
            for (let i = 0; i < 20 && (sumRep.state === 'queued' || sumRep.state === 'running'); i++) {
                sumRep = await call('get_task', { taskId: subRep.taskId, sinceRevision: sumRep.revision, waitMs: 500 }, { home });
            }
            assert.equal(sumRep.state, 'completed');
            assert.equal(sumRep.reportError, undefined);

            // 9. XHS paused on 429 (60s) + DY waiting offline -> WS reconnect wakes DY even while XHS is paused!
            // Also: returning the SAME expired URL does NOT re-hit CDN; manual resume respects 429 cooldown!
            const subSched = await call('archive_excel', { input: 'sched.xlsx', output: 'sched' }, { home });
            let sumSched = await call('get_task', { taskId: subSched.taskId }, { home });
            for (let i = 0; i < 20 && (sumSched.state === 'queued' || sumSched.state === 'running'); i++) {
                sumSched = await call('get_task', { taskId: subSched.taskId, sinceRevision: sumSched.revision, waitMs: 500 }, { home });
            }
            assert.equal(sumSched.state, 'paused');
            assert.equal(sumSched.platforms.xhs.state, 'paused');
            assert.equal(sumSched.platforms.xhs.reason, 'rate_limit');
            assert.ok((sumSched.platforms.xhs.retryAfterSec ?? 0) > 30);
            assert.equal(expiredUrlHits, 1);
            assert.equal(xhs429Hits, 1);

            // Manual resume_task during 429 cooldown MUST NOT hit XHS again!
            await call('resume_task', { taskId: subSched.taskId }, { home });
            await new Promise(r => setTimeout(r, 80));
            assert.equal(xhs429Hits, 1);

            // Connect Chrome while XHS is STILL paused for 429 -> DY MUST wake up and download!
            // On round 1 Chrome returns the SAME expired URL (must not re-hit CDN!) + a working mirror.
            const pair = await call('pair', {}, { home });
            ws = await attachMockChrome(d.wsPort, pair.secret, (msg, sock) => {
                sock.send(JSON.stringify({
                    type: 'sources',
                    requestId: msg.requestId, taskId: msg.taskId, platform: msg.platform,
                    expectedId: msg.expectedId, generation: msg.generation, tabId: 7,
                    id: msg.expectedId,
                    urls: [
                        'https://v3-web.douyinvod.com/expired-same-url.mp4',
                        'https://v3-web.douyinvod.com/working-mirror.mp4',
                    ],
                    title: 'DyRecovered', author: 'B',
                }));
            });

            for (let i = 0; i < 20 && d.store.getItem(subSched.taskId, 1)!.entry.status !== 'downloaded'; i++) {
                await new Promise(r => setTimeout(r, 40));
            }
            assert.equal(d.store.getItem(subSched.taskId, 1)!.entry.status, 'downloaded');
            assert.equal(expiredUrlHits, 1); // Same expired URL was skipped, NOT hammered again!
            assert.equal(xhs429Hits, 1); // XHS 429 cooldown still obeyed!

            // 10. Reject resume_task / retry_failed while task is active (running/queued)
            d.store.updateTaskState(subRep.taskId, 'running', { bumpRevision: true });
            await assert.rejects(
                () => call('resume_task', { taskId: subRep.taskId }, { home }),
                (err: { code?: string }) => err.code === 'task_active',
            );
            await assert.rejects(
                () => call('retry_failed', { taskId: subRep.taskId }, { home }),
                (err: { code?: string }) => err.code === 'task_active',
            );

            // 11. Startup cleanup preserves arbitrary user `.part` files and rejects revoked output aliases on resume!
            const repOutputDir = d.store.getTask(subRep.taskId)!.outputDir;
            const userPart = path.join(repOutputDir, '视频', '抖音', 'user_important.part');
            const taskPart = path.join(repOutputDir, '视频', '抖音', `.jiancai-${subRep.taskId}-0-aabbccddeeff.part`);
            await fsp.writeFile(userPart, 'keep-me');
            await fsp.writeFile(taskPart, 'orphan-task-part');

            ws.close();
            ws = null;
            await d.stop();
            d = null;

            // Restart daemon -> subRep was marked running above, so startup marks it interrupted and runs cleanup
            dRestart = await createDaemon({ home, port: 0, archive: strictArchive });
            await fsp.stat(userPart); // User .part MUST survive!
            await assert.rejects(() => fsp.stat(taskPart)); // Task-owned .part cleaned!

            // Revoke 'rep' output alias in config.json -> resume_task MUST reject with unauthorized_output!
            await fsp.writeFile(path.join(home, 'config.json'), JSON.stringify({
                inputs: [inputs],
                outputs: { default: outSingle },
                port: 0,
            }));
            await assert.rejects(
                () => call('resume_task', { taskId: subRep.taskId }, { home }),
                (err: { code?: string }) => err.code === 'unauthorized_output',
            );
        } finally {
            ws?.close();
            await d?.stop();
            await dRestart?.stop();
        }
    });

    it('phase 1 coordination: legacy calls, actor persistence, cross-task work idempotency, browser lease recovery, WS diagnostics persistence, tab_taken detail, list_tasks/get_queue, and safe cancel_task', async () => {
        const coordDir = path.join(tmpRoot, 'case-phase1-coord');
        const home = path.join(coordDir, 'home');
        const inputs = path.join(coordDir, 'inputs');
        const outDefault = path.join(coordDir, 'out-default');
        const outB = path.join(coordDir, 'out-b');
        const outExcel = path.join(coordDir, 'out-excel');
        const outMixed = path.join(coordDir, 'out-mixed');
        const outCancel = path.join(coordDir, 'out-cancel');
        const outTab = path.join(coordDir, 'out-tab');
        for (const dir of [home, inputs, outDefault, outB, outExcel, outMixed, outCancel, outTab]) {
            await fsp.mkdir(dir, { recursive: true });
        }

        const excelSingle = path.join(inputs, 'excel_single.xlsx');
        const excelMixed = path.join(inputs, 'excel_mixed.xlsx');
        const excelCancel = path.join(inputs, 'excel_cancel.xlsx');
        const excelTab = path.join(inputs, 'excel_tab.xlsx');
        await fsp.writeFile(excelSingle, 'excel-single');
        await fsp.writeFile(excelMixed, 'excel-mixed');
        await fsp.writeFile(excelCancel, 'excel-cancel');
        await fsp.writeFile(excelTab, 'excel-tab');

        const cfg: Config = {
            inputs: [inputs],
            outputs: {
                default: outDefault,
                out_b: outB,
                excel_a: outExcel,
                excel_mixed: outMixed,
                cancel_out: outCancel,
                tab_out: outTab,
            },
            sources: {
                shared_dy_ref: 'https://www.douyin.com/video/7200000000000001001?sign=SECRET_SRC_REF',
            },
            port: 0,
        };
        await fsp.writeFile(path.join(home, 'config.json'), JSON.stringify(cfg));

        const rowsByFile = new Map<string, Row[]>([
            [await fsp.realpath(excelSingle), [
                {
                    platform: 'xhs', sheet: '小红书视频', row: 2,
                    id: '660000000000000000001002', key: 'xiaohongshu:660000000000000000001002',
                    title: 'ExcelWork', author: 'AuthorX',
                    direct: 'https://sns-video-bd.xhscdn.com/excel-work.mp4?token=SECRET_EXCEL',
                },
            ]],
            [await fsp.realpath(excelMixed), [
                {
                    platform: 'dy', sheet: '抖音视频', row: 2,
                    id: '7200000000000001001', key: 'douyin:7200000000000001001',
                    title: 'DupOfSingle', author: 'A',
                    direct: 'https://v3-web.douyinvod.com/work-1001.mp4?sign=SECRET_DUP',
                },
                {
                    platform: 'dy', sheet: '抖音视频', row: 3,
                    id: '7200000000000001003', key: 'douyin:7200000000000001003',
                    title: 'BrandNewWork', author: 'B',
                    direct: 'https://v3-web.douyinvod.com/work-1003.mp4?sign=SECRET_NEW',
                },
            ]],
            [await fsp.realpath(excelCancel), [
                {
                    platform: 'dy', sheet: '抖音视频', row: 2,
                    id: '7200000000000002001', key: 'douyin:7200000000000002001',
                    title: 'SlowFirstItem', author: 'A',
                    direct: 'https://v3-web.douyinvod.com/slow-item-1.mp4',
                },
                {
                    platform: 'dy', sheet: '抖音视频', row: 3,
                    id: '7200000000000002002', key: 'douyin:7200000000000002002',
                    title: 'SecondItemShouldNotStart', author: 'A',
                    direct: 'https://v3-web.douyinvod.com/slow-item-2.mp4',
                },
            ]],
            [await fsp.realpath(excelTab), [
                {
                    platform: 'xhs', sheet: '小红书视频', row: 2,
                    id: '660000000000000000003001', key: 'xiaohongshu:660000000000000000003001',
                    title: 'TabTakenWork', author: 'T',
                    page: 'https://www.xiaohongshu.com/explore/660000000000000000003001?xsec_token=SECRET_TAB',
                },
            ]],
        ]);

        const baseArchive = createTestArchive({ rowsByFile });
        const customArchive: Archive = {
            ...baseArchive,
            parseSource(text: string, expectedId?: string): Row {
                const r = baseArchive.parseSource(text, expectedId);
                if (r.id === '7200000000000001000') {
                    r.direct = 'https://v3-web.douyinvod.com/legacy-1000.mp4';
                } else if (r.id === '7200000000000001001') {
                    r.direct = 'https://v3-web.douyinvod.com/work-1001.mp4';
                } else if (r.id === '7200000000000002002') {
                    r.direct = 'https://v3-web.douyinvod.com/work-2002-resub.mp4';
                }
                return r;
            },
        };

        let downloadHitsByUrl = new Map<string, number>();
        let slowItemStartedResolve!: () => void;
        const slowItemStarted = new Promise<void>(r => { slowItemStartedResolve = r; });
        let releaseSlowItem!: () => void;
        const slowItemGate = new Promise<void>(r => { releaseSlowItem = r; });

        const fetchFn: FetchFn = async (u) => {
            const urlKey = String(u).split('?')[0];
            downloadHitsByUrl.set(urlKey, (downloadHitsByUrl.get(urlKey) ?? 0) + 1);
            if (urlKey.includes('slow-item-1.mp4')) {
                slowItemStartedResolve();
                await slowItemGate;
                return new Response(realMp4A, { status: 200, headers: { 'content-length': String(realMp4A.length) } });
            }
            const buf = urlKey.includes('work-1003') ? realMp4B : urlKey.includes('excel-work') ? realMp4C : realMp4A;
            return new Response(buf, { status: 200, headers: { 'content-length': String(buf.length) } });
        };

        let d1: Awaited<ReturnType<typeof createDaemon>> | null = null;
        let d2: Awaited<ReturnType<typeof createDaemon>> | null = null;
        let ws1: WebSocket | null = null;
        let ws2: WebSocket | null = null;

        try {
            d1 = await createDaemon({ home, port: 0, archive: customArchive, fetchFn, backoffBaseMs: 5 });

            // 1. Legacy download_video call WITHOUT agentId/owner still succeeds
            const legacySub = await call('download_video', {
                url: 'https://www.douyin.com/video/7200000000000001000',
            }, { home });
            assert.equal(legacySub.agentId, undefined);
            assert.equal(legacySub.owner, undefined);
            let legacySum = await call('get_task', { taskId: legacySub.taskId }, { home });
            for (let i = 0; i < 20 && (legacySum.state === 'queued' || legacySum.state === 'running'); i++) {
                legacySum = await call('get_task', { taskId: legacySub.taskId, sinceRevision: legacySum.revision, waitMs: 500 }, { home });
            }
            assert.equal(legacySum.state, 'completed');

            // 2. Multi-agent concurrent & cross-output same-(platform, work_id) submission returns existing task/item with zero duplicate download!
            const [a1, a2] = await Promise.all([
                call('download_video', {
                    url: 'https://www.douyin.com/video/7200000000000001001?foo=agentA_token',
                    output: 'default',
                    agentId: 'agent-alpha',
                    owner: 'studio:director',
                }, { home }),
                call('download_video', {
                    sourceRef: 'shared_dy_ref',
                    output: 'out_b',
                    agentId: 'agent-beta',
                    owner: 'studio:editor',
                }, { home }),
            ]);
            assert.equal(a1.taskId, a2.taskId);
            assert.equal(Boolean(a1.duplicate) !== Boolean(a2.duplicate), true);
            const dupResp = a1.duplicate ? a1 : a2;
            assert.equal(dupResp.dedupReason, 'work_id');
            assert.equal(dupResp.existingItem.id, '7200000000000001001');
            assert.equal(dupResp.existingItem.platform, 'dy');
            assert.equal(JSON.stringify(dupResp).includes('SECRET_SRC_REF'), false);
            assert.equal(JSON.stringify(dupResp).includes('agentA_token'), false);

            let work1Sum = await call('get_task', { taskId: a1.taskId }, { home });
            for (let i = 0; i < 20 && (work1Sum.state === 'queued' || work1Sum.state === 'running'); i++) {
                work1Sum = await call('get_task', { taskId: a1.taskId, sinceRevision: work1Sum.revision, waitMs: 500 }, { home });
            }
            assert.equal(work1Sum.state, 'completed');
            assert.equal(downloadHitsByUrl.get('https://v3-web.douyinvod.com/work-1001.mp4'), 1);

            // Agent C submits archive_excel with [existing 1001, brand-new 1003] -> 1001 is reused from the persistent media cache, ONLY 1003 downloads!
            const mixedSub = await call('archive_excel', {
                input: 'excel_mixed.xlsx',
                output: 'excel_mixed',
                agentId: 'agent-gamma',
                owner: 'team:ingest',
            }, { home });
            assert.equal(mixedSub.agentId, 'agent-gamma');
            assert.equal(mixedSub.owner, 'team:ingest');
            let mixedSum = await call('get_task', { taskId: mixedSub.taskId }, { home });
            for (let i = 0; i < 20 && (mixedSum.state === 'queued' || mixedSum.state === 'running'); i++) {
                mixedSum = await call('get_task', { taskId: mixedSub.taskId, sinceRevision: mixedSum.revision, waitMs: 500 }, { home });
            }
            assert.equal(mixedSum.state, 'completed');
            assert.equal(mixedSum.counts.skipped, 0);
            assert.equal(mixedSum.counts.reused, 1);
            assert.equal(mixedSum.counts.downloaded, 1);
            assert.equal(d1.store.getItem(mixedSub.taskId, 0)!.entry.route, 'cache');
            assert.equal(d1.store.getItem(mixedSub.taskId, 0)!.entry.reusedFromTaskId, a1.taskId);
            assert.equal(downloadHitsByUrl.get('https://v3-web.douyinvod.com/work-1001.mp4'), 1); // Still only 1 hit!
            assert.equal(downloadHitsByUrl.get('https://v3-web.douyinvod.com/work-1003.mp4'), 1);

            // forceRedownload bypasses both the persistent cache and cross-task work-id reuse.
            const forced = await call('download_video', {
                url: 'https://www.douyin.com/video/7200000000000001001',
                output: 'out_b',
                forceRedownload: true,
            }, { home });
            let forcedSum = await call('get_task', { taskId: forced.taskId }, { home });
            for (let i = 0; i < 20 && (forcedSum.state === 'queued' || forcedSum.state === 'running'); i++) {
                forcedSum = await call('get_task', { taskId: forced.taskId, sinceRevision: forcedSum.revision, waitMs: 500 }, { home });
            }
            assert.equal(forcedSum.state, 'completed');
            assert.equal(downloadHitsByUrl.get('https://v3-web.douyinvod.com/work-1001.mp4'), 2);

            // Agent A archives excel_single (work 1002); Agent B calls download_video for work 1002 -> returns Agent A's Excel task & existingItem!
            const excelSub = await call('archive_excel', {
                input: 'excel_single.xlsx',
                output: 'excel_a',
                agentId: 'agent-alpha',
                owner: 'studio:director',
            }, { home });
            let excelSum = await call('get_task', { taskId: excelSub.taskId }, { home });
            for (let i = 0; i < 20 && (excelSum.state === 'queued' || excelSum.state === 'running'); i++) {
                excelSum = await call('get_task', { taskId: excelSub.taskId, sinceRevision: excelSum.revision, waitMs: 500 }, { home });
            }
            assert.equal(excelSum.state, 'completed');

            const crossDup = await call('download_video', {
                url: 'https://www.xiaohongshu.com/explore/660000000000000000001002?xsec_token=SECRET_XHS_DUP',
                output: 'out_b',
                agentId: 'agent-beta',
            }, { home });
            assert.equal(crossDup.duplicate, true);
            assert.equal(crossDup.dedupReason, 'work_id');
            assert.equal(crossDup.taskId, excelSub.taskId);
            assert.equal(crossDup.existingItem.id, '660000000000000000001002');
            assert.equal(crossDup.existingItem.status, 'downloaded');
            assert.equal(JSON.stringify(crossDup).includes('SECRET_XHS_DUP'), false);

            // 3. Persistent browser resource lease exclusivity & observability + tab_taken detail
            const pair = await call('pair', {}, { home });
            let resolveGate!: () => void;
            const holdResolve = new Promise<void>(r => { resolveGate = r; });
            let resolveEnteredResolve!: () => void;
            const resolveEntered = new Promise<void>(r => { resolveEnteredResolve = r; });

            ws1 = await attachMockChrome(d1.wsPort, pair.secret, (msg, sock) => {
                resolveEnteredResolve();
                void holdResolve.then(() => {
                    sock.send(JSON.stringify({
                        type: 'error',
                        requestId: msg.requestId, taskId: msg.taskId, platform: msg.platform,
                        expectedId: msg.expectedId, generation: msg.generation, tabId: 55,
                        reason: 'tab_taken',
                        detail: 'tab_closed',
                    }));
                });
            });

            const tabSub = await call('archive_excel', {
                input: 'excel_tab.xlsx',
                output: 'tab_out',
                agentId: 'agent-tab',
                owner: 'qa:user',
            }, { home });

            await resolveEntered;
            // While Chrome resolve is in flight, browserLease MUST be locked in SQLite and visible in get_queue!
            const busyQueue = await call('get_queue', {}, { home });
            assert.equal(busyQueue.activeTask?.taskId, tabSub.taskId);
            assert.equal(busyQueue.activeTask?.agentId, 'agent-tab');
            assert.equal(busyQueue.browserLease.locked, true);
            assert.equal(busyQueue.browserLease.holderTaskId, tabSub.taskId);
            assert.equal(busyQueue.browserLease.holderKind, 'scheduler');
            assert.equal(busyQueue.browserLease.owner, 'qa:user');
            assert.equal(busyQueue.browserLease.holderAgentId, 'agent-tab');
            assert.equal(busyQueue.connection.connected, true);

            // Second owner cannot acquire browser lease while first holds it!
            const deniedLease = d1.store.acquireLease({
                resource: 'chrome_browser',
                ownerId: 'competing-owner',
                taskId: 'other-task',
                ttlMs: 30_000,
            });
            assert.equal(deniedLease.acquired, false);
            assert.equal(deniedLease.lease.taskId, tabSub.taskId);

            // Expired lease automatically yields to a new holder without restart!
            const expiredNow = Date.now() + 300_000;
            assert.equal(d1.store.getLease('chrome_browser', expiredNow), undefined);
            const expiredTakeover = d1.store.acquireLease({
                resource: 'chrome_browser_exp_test',
                ownerId: 'owner-1',
                taskId: 't-1',
                ttlMs: 1_000,
                nowMs: 1_000,
            });
            assert.equal(expiredTakeover.acquired, true);
            const blockedBeforeExp = d1.store.acquireLease({
                resource: 'chrome_browser_exp_test',
                ownerId: 'owner-2',
                taskId: 't-2',
                ttlMs: 1_000,
                nowMs: 1_500,
            });
            assert.equal(blockedBeforeExp.acquired, false);
            const allowedAfterExp = d1.store.acquireLease({
                resource: 'chrome_browser_exp_test',
                ownerId: 'owner-2',
                taskId: 't-2',
                ttlMs: 1_000,
                nowMs: 2_500,
            });
            assert.equal(allowedAfterExp.acquired, true);
            d1.store.releaseLease('chrome_browser_exp_test');

            // Release resolve -> returns tab_taken(tab_closed) -> lease automatically released!
            resolveGate();
            let tabSum = await call('get_task', { taskId: tabSub.taskId }, { home });
            for (let i = 0; i < 20 && (tabSum.state === 'queued' || tabSum.state === 'running'); i++) {
                tabSum = await call('get_task', { taskId: tabSub.taskId, sinceRevision: tabSum.revision, waitMs: 500 }, { home });
            }
            assert.equal(tabSum.state, 'paused');
            assert.equal(tabSum.pauseReason, 'tab_taken');
            assert.equal(tabSum.pauseDetail, 'tab_closed');
            assert.equal(tabSum.exceptions[0].reason, 'tab_taken');
            assert.equal(tabSum.exceptions[0].reasonDetail, 'tab_closed');

            const tabReport = await call('get_report', { taskId: tabSub.taskId, offset: 0, limit: 10 }, { home });
            assert.equal(tabReport.agentId, 'agent-tab');
            assert.equal(tabReport.owner, 'qa:user');
            assert.equal(tabReport.pauseReason, 'tab_taken');
            assert.equal(tabReport.pauseDetail, 'tab_closed');
            assert.equal(tabReport.failures[0].reason, 'tab_taken');
            assert.equal(tabReport.failures[0].reasonDetail, 'tab_closed');

            const idleQueue = await call('get_queue', {}, { home });
            assert.equal(idleQueue.browserLease.locked, false);

            // 4. Safe cooperative cancel_task on a running task (never corrupts in-flight file write/commit!)
            // Also verify cancelling a queued task behind it removes it from get_queue immediately.
            const cancelSub = await call('archive_excel', {
                input: 'excel_cancel.xlsx',
                output: 'cancel_out',
                agentId: 'agent-cancel',
                owner: 'ops:user',
            }, { home });
            await slowItemStarted;

            const queuedBehind = await call('download_video', {
                url: 'https://www.douyin.com/video/7200000000000002099',
                output: 'out_b',
                agentId: 'agent-queued',
            }, { home });
            const queueWithPending = await call('get_queue', {}, { home });
            assert.equal(queueWithPending.activeTask?.taskId, cancelSub.taskId);
            assert.equal(queueWithPending.queuedTasks.some((t: { taskId: string }) => t.taskId === queuedBehind.taskId), true);

            const cancelledQueued = await call('cancel_task', {
                taskId: queuedBehind.taskId,
                reason: 'drop_queued',
            }, { home });
            assert.equal(cancelledQueued.state, 'cancelled');
            assert.equal(cancelledQueued.stateReason, 'drop_queued');
            const queueAfterQueuedCancel = await call('get_queue', {}, { home });
            assert.equal(queueAfterQueuedCancel.queuedTasks.some((t: { taskId: string }) => t.taskId === queuedBehind.taskId), false);

            // Issue cancel_task while item 0 is mid-download; release item 0 shortly after
            const cancelPromise = call('cancel_task', {
                taskId: cancelSub.taskId,
                reason: 'operator_cancelled',
            }, { home });
            await new Promise(r => setTimeout(r, 30));
            releaseSlowItem();
            const cancelledSum = await cancelPromise;
            assert.equal(cancelledSum.state, 'cancelled');
            assert.equal(cancelledSum.stateReason, 'operator_cancelled');
            assert.equal(cancelledSum.agentId, 'agent-cancel');
            // Item 0 finished downloading & committing intact; item 1 was NOT started!
            const item0 = d1.store.getItem(cancelSub.taskId, 0)!;
            const item1 = d1.store.getItem(cancelSub.taskId, 1)!;
            assert.equal(item0.entry.status, 'downloaded');
            assert.equal(await customArchive.reusable(d1.store.getTask(cancelSub.taskId)!.outputDir, item0.entry), true);
            assert.equal(item1.entry.status, 'pending');
            assert.equal(downloadHitsByUrl.get('https://v3-web.douyinvod.com/slow-item-2.mp4'), undefined);

            // Cancelled task refuses resume_task / retry_failed
            await assert.rejects(
                () => call('resume_task', { taskId: cancelSub.taskId }, { home }),
                (err: { code?: string }) => err.code === 'task_cancelled',
            );
            // Cancelled unfinished work 2002 can still be freshly submitted by another agent!
            const fresh2002 = await call('download_video', {
                url: 'https://www.douyin.com/video/7200000000000002002',
                output: 'out_b',
                agentId: 'agent-fresh',
            }, { home });
            assert.equal(fresh2002.duplicate, undefined);
            assert.notEqual(fresh2002.taskId, cancelSub.taskId);
            let sum2002 = await call('get_task', { taskId: fresh2002.taskId }, { home });
            for (let i = 0; i < 20 && (sum2002.state === 'queued' || sum2002.state === 'running'); i++) {
                sum2002 = await call('get_task', { taskId: fresh2002.taskId, sinceRevision: sum2002.revision, waitMs: 500 }, { home });
            }
            assert.equal(sum2002.state, 'completed');

            // 5. list_tasks filtering by state, agentId, and limit
            const byAgent = await call('list_tasks', { agentId: 'agent-gamma', limit: 10 }, { home });
            assert.equal(byAgent.total, 1);
            assert.equal(byAgent.tasks[0].taskId, mixedSub.taskId);
            assert.equal(byAgent.tasks[0].owner, 'team:ingest');

            const byCancelled = await call('list_tasks', { state: 'cancelled' }, { home });
            assert.equal(byCancelled.total, 2);
            assert.equal(byCancelled.tasks.some((t: { taskId: string }) => t.taskId === cancelSub.taskId), true);
            assert.equal(byCancelled.tasks.some((t: { taskId: string }) => t.taskId === queuedBehind.taskId), true);

            const limited = await call('list_tasks', { limit: 2 }, { home });
            assert.equal(limited.tasks.length, 2);
            assert.ok(limited.total >= 5);

            // 6. Simulate crash leaving an unexpired browser lease in SQLite -> restart MUST clear stale lease & preserve tasks, actors, and WS diagnostics!
            d1.store.acquireLease({
                resource: 'chrome_browser',
                ownerId: 'crashed-owner',
                taskId: 'crashed-task',
                agentId: 'agent-crashed',
                ttlMs: 300_000,
            });
            ws1.close();
            ws1 = null;
            await new Promise(r => setTimeout(r, 30));
            await d1.stop();
            d1 = null;

            d2 = await createDaemon({ home, port: 0, archive: customArchive, fetchFn, backoffBaseMs: 5 });

            // Stale lease MUST be cleared on startup!
            const queueAfterRestart = await call('get_queue', {}, { home });
            assert.equal(queueAfterRestart.browserLease.locked, false);
            // Persisted WS diagnostics survive restart and do not leak pairing secret!
            assert.ok(queueAfterRestart.connection.lastConnectedAt);
            assert.ok(queueAfterRestart.connection.lastDisconnectReason);
            assert.equal(JSON.stringify(queueAfterRestart).includes(pair.secret), false);

            // Reconnect after restart increments reconnectCount!
            const prevRc = queueAfterRestart.connection.reconnectCount as number;
            ws2 = await attachMockChrome(d2.wsPort, pair.secret, () => {});
            await new Promise(r => setTimeout(r, 30));
            const statusAfterReconnect = await call('jiancai_status', {}, { home });
            assert.equal(statusAfterReconnect.extension.connected, true);
            assert.equal(statusAfterReconnect.extension.reconnectCount, prevRc + 1);
            assert.equal(JSON.stringify(statusAfterReconnect).includes(pair.secret), false);

            // Persisted tasks & agentId/owner & cancelled state survive restart!
            const listAfterRestart = await call('list_tasks', { limit: 50 }, { home });
            const foundMixed = listAfterRestart.tasks.find((t: { taskId: string }) => t.taskId === mixedSub.taskId);
            assert.ok(foundMixed);
            assert.equal(foundMixed.agentId, 'agent-gamma');
            assert.equal(foundMixed.owner, 'team:ingest');
            const foundCancelled = listAfterRestart.tasks.find((t: { taskId: string }) => t.taskId === cancelSub.taskId);
            assert.ok(foundCancelled);
            assert.equal(foundCancelled.state, 'cancelled');
            assert.equal(foundCancelled.stateReason, 'operator_cancelled');

            // Verify ZERO secrets/tokens/URLs persisted in SQLite across all tables!
            ws2.close();
            ws2 = null;
            await d2.stop();
            d2 = null;

            const rawDb = new DatabaseSync(path.join(home, 'bridge.db'), { readOnly: true });
            const dump = JSON.stringify({
                tasks: rawDb.prepare('SELECT * FROM tasks').all(),
                items: rawDb.prepare('SELECT * FROM items').all(),
                leases: rawDb.prepare('SELECT * FROM resource_leases').all(),
                ws: rawDb.prepare('SELECT * FROM ws_diagnostics').all(),
            });
            rawDb.close();
            assert.equal(dump.includes(pair.secret), false);
            assert.equal(dump.includes('SECRET_'), false);
            assert.equal(dump.includes('agentA_token'), false);
            assert.equal(dump.includes('douyinvod.com'), false);
            assert.equal(dump.includes('xhscdn.com'), false);
            assert.equal(dump.includes('xsec_token'), false);
        } finally {
            ws1?.close();
            ws2?.close();
            await d1?.stop();
            await d2?.stop();
        }
    });

    it('migrates legacy bridge.db without agent_id/owner/state_reason/reason_detail before creating new indexes', async () => {
        const legacyDir = path.join(tmpRoot, 'case-legacy-migrate');
        await fsp.mkdir(legacyDir, { recursive: true });
        const dbPath = path.join(legacyDir, 'bridge.db');

        // Pre-create a legacy bridge.db matching pre-Phase-1 schema (no agent_id, owner, state_reason, report_error, reason_detail)
        const legacyDb = new DatabaseSync(dbPath);
        legacyDb.exec(`
            CREATE TABLE tasks (
                task_id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                state TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 1,
                input_path TEXT,
                input_sha256 TEXT,
                selection_json TEXT,
                source_ref TEXT,
                output_alias TEXT NOT NULL,
                output_dir TEXT NOT NULL,
                dedup_key TEXT NOT NULL UNIQUE,
                platform_state_json TEXT NOT NULL DEFAULT '{}',
                report_index TEXT,
                report_failures TEXT,
                report_fallback INTEGER,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX idx_tasks_output_dir ON tasks(output_dir);
            CREATE INDEX idx_tasks_output_alias ON tasks(output_alias);
            CREATE INDEX idx_tasks_updated_at ON tasks(updated_at);

            CREATE TABLE items (
                task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
                idx INTEGER NOT NULL,
                platform TEXT NOT NULL,
                sheet TEXT NOT NULL,
                row_num INTEGER NOT NULL,
                work_id TEXT,
                work_key TEXT NOT NULL,
                title TEXT NOT NULL,
                author TEXT NOT NULL,
                duration REAL,
                has_audio INTEGER,
                status TEXT NOT NULL,
                reason TEXT,
                stage TEXT,
                advice TEXT,
                relative_path TEXT,
                media_json TEXT,
                route TEXT,
                rounds INTEGER NOT NULL DEFAULT 0,
                pending_commit_part TEXT,
                pending_commit_media_json TEXT,
                pending_commit_route TEXT,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (task_id, idx)
            );
            CREATE INDEX idx_items_task_status ON items(task_id, status);
            CREATE INDEX idx_items_task_key ON items(task_id, work_key);
        `);

        const now = new Date().toISOString();
        legacyDb.prepare(`
            INSERT INTO tasks (
                task_id, kind, state, revision, output_alias, output_dir, dedup_key,
                platform_state_json, created_at, updated_at
            ) VALUES ('vid-legacy-1', 'download_video', 'completed', 2, 'default', ?, 'legacy-dedup-key', '{}', ?, ?)
        `).run(path.join(legacyDir, 'out-legacy'), now, now);
        legacyDb.prepare(`
            INSERT INTO items (
                task_id, idx, platform, sheet, row_num, work_id, work_key,
                title, author, status, rounds, updated_at
            ) VALUES ('vid-legacy-1', 0, 'dy', 'single', 1, '7900000000000000001', 'douyin:7900000000000000001', 'Legacy', 'Author', 'downloaded', 0, ?)
        `).run(now);
        legacyDb.close();

        // Opening JobStore on the legacy DB must migrate columns BEFORE creating idx_tasks_agent_id / idx_items_platform_work_id
        const store = await JobStore.open(dbPath);
        try {
            // Existing legacy records remain intact and readable
            const legacyTask = store.getTask('vid-legacy-1');
            assert.ok(legacyTask);
            assert.equal(legacyTask.state, 'completed');
            assert.equal(legacyTask.agentId, undefined);
            const legacyItem = store.getItem('vid-legacy-1', 0);
            assert.ok(legacyItem);
            assert.equal(legacyItem.entry.id, '7900000000000000001');

            // New fields (agentId, owner, stateReason, reasonDetail) can be written and queried
            const created = store.createTaskOrGetDuplicate({
                kind: 'download_video',
                outputAlias: 'new_alias',
                outputAliasRoot: path.join(legacyDir, 'out-new'),
                outputDir: path.join(legacyDir, 'out-new', 'single'),
                dedupKey: computeDedupKey({ test: 'legacy-migration-new-task' }),
                agentId: 'agent-migrated',
                owner: 'owner:migrated',
                rows: [{
                    platform: 'xhs',
                    sheet: 'single',
                    row: 1,
                    id: '660000000000000000009999',
                    key: 'xiaohongshu:660000000000000000009999',
                    title: 'Migrated',
                    author: 'A',
                }],
            });
            assert.equal(created.task.agentId, 'agent-migrated');
            assert.equal(created.task.owner, 'owner:migrated');

            store.updateItem(created.task.taskId, 0, {
                status: 'waiting',
                reason: 'tab_taken',
                reasonDetail: 'tab_closed',
            });
            store.updateTaskState(created.task.taskId, 'cancelled', {
                bumpRevision: true,
                stateReason: 'migration_check',
            });

            const listed = store.listTasks({ agentId: 'agent-migrated', state: 'cancelled' });
            assert.equal(listed.total, 1);
            assert.equal(listed.tasks[0].taskId, created.task.taskId);
            assert.equal(listed.tasks[0].owner, 'owner:migrated');
            assert.equal(listed.tasks[0].stateReason, 'migration_check');
            assert.equal(store.getItem(created.task.taskId, 0)?.entry.reasonDetail, 'tab_closed');

            const lease = store.acquireLease({
                resource: 'chrome_browser',
                ownerId: 'mig-owner',
                taskId: created.task.taskId,
                agentId: 'agent-migrated',
            });
            assert.equal(lease.acquired, true);
            store.releaseLease('chrome_browser', 'mig-owner');

            const diag = store.recordWsDisconnected({ reason: 'migration_test' });
            assert.equal(diag.lastDisconnectReason, 'migration_test');
        } finally {
            store.close();
        }

        // Verify all expected indexes exist in SQLite after migration
        const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
        const taskIdx = (verifyDb.prepare('PRAGMA index_list(tasks)').all() as Array<{ name: string }>).map(i => i.name);
        const itemIdx = (verifyDb.prepare('PRAGMA index_list(items)').all() as Array<{ name: string }>).map(i => i.name);
        verifyDb.close();
        assert.ok(taskIdx.includes('idx_tasks_agent_id'));
        assert.ok(taskIdx.includes('idx_tasks_state'));
        assert.ok(itemIdx.includes('idx_items_platform_work_id'));
    });
});
