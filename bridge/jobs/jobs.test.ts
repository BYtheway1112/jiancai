import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import type { Archive, Config, Entry, FromService, Media, Platform, Row } from '../contracts/index.js';
import { call } from '../service/client.js';
import { createDaemon } from '../service/daemon.js';
import { computeHmacProof, generateNonce } from '../service/security.js';
import { downloadDirectToPart, resolveShortLink, type FetchFn } from './network.js';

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
            const isDy = text.includes('douyin.com');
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
    ws.send(JSON.stringify({ type: 'hello', nonce: clientNonce, version: '0.4.0' }));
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

describe('bridge/jobs: streaming downloader, scheduler, reconciliation, faults & 323-row benchmark', () => {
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
                    return new Response('forbidden', { status: 403 });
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

    it('processes 323 synthetic rows automatically without row-by-row intervention and keeps summary <= 2048 bytes', async () => {
        const caseDir = path.join(tmpRoot, 'case-323');
        const home = path.join(caseDir, 'home');
        const inputs = path.join(caseDir, 'inputs');
        const outDir = path.join(caseDir, 'batch323');
        await fsp.mkdir(home, { recursive: true });
        await fsp.mkdir(inputs, { recursive: true });
        await fsp.mkdir(outDir, { recursive: true });

        const excelPath = path.join(inputs, 'synthetic_323.xlsx');
        await fsp.writeFile(excelPath, 'synthetic-323-fixture');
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

        // Construct 323 synthetic rows:
        // - 5 historical reuse (rows 1..5)
        // - 20 in-batch duplicates referencing earlier works (rows 6..25)
        // - 10 browser-refreshed works (rows 26..35)
        // - 4 permanent parse/source failures (2 id_conflict, 2 need_source) (rows 36..39)
        // - 284 direct-download unique works split across xhs & dy (rows 40..323)
        const rows: Row[] = [];
        for (let i = 1; i <= 323; i++) {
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
        assert.equal(rows.length, 323);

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

        const submit = await call('archive_excel', { input: 'synthetic_323.xlsx' }, { home });
        assert.equal(submit.totalRows, 323);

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
        assert.equal(summary.state, 'partial'); // 319 succeeded + 4 intentional failures
        const c = summary.counts;
        assert.equal(c.totalRows, 323);
        assert.equal(c.downloaded + c.reused + c.skipped + c.unfinished, 323);
        assert.equal(c.downloaded, 294); // 284 direct + 10 refreshed
        assert.equal(c.refreshedSucceeded, 10);
        assert.equal(c.reused, 25); // 5 historical + 20 in-batch duplicates
        assert.equal(c.failed, 4); // 2 id_conflict + 2 need_source
        assert.equal(c.unfinished, 4);
        assert.equal(c.uniqueWorks, 303); // 323 - 20 duplicates
        assert.equal(c.newFiles, 294);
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

        // Verify ZERO secrets/tokens in SQLite after 323-row run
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
        console.log(`[323-row benchmark] get_task calls=${getTaskCalls}, max_summary_bytes=${maxSummaryBytes}`);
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
                if (path.basename(root) === 'out-rep' && failReportsOnce) {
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
            const userPart = path.join(outRep, '视频', '抖音', 'user_important.part');
            const taskPart = path.join(outRep, '视频', '抖音', `.jiancai-${subRep.taskId}-0-aabbccddeeff.part`);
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
});
