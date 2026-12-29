import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import * as XLSX from 'xlsx';
import type { Config, Entry, Row } from '../contracts/index.js';
import {
    append,
    archive,
    commit,
    directory,
    history,
    parseSource,
    readRows,
    reports,
    reusable,
    tools,
    verify,
    verifyImage,
} from './index.js';
import { reports as reportsWithOpts, summarizeEntries } from './reports.js';

const execFileAsync = promisify(execFile);

const defaultConfig: Config = {
    inputs: [],
    outputs: {},
};

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'jiancai-archive-test-'));
    try {
        await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

async function generateTestVideo(
    filePath: string,
    opts: { durationSec: number; audio: 'tone' | 'silent' | 'none' },
): Promise<void> {
    const args: string[] = [
        '-y',
        '-f', 'lavfi',
        '-i', `testsrc=duration=${opts.durationSec}:size=320x240:rate=15`,
    ];
    if (opts.audio === 'tone') {
        args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${opts.durationSec}`);
    } else if (opts.audio === 'silent') {
        args.push('-f', 'lavfi', '-i', `anullsrc=r=44100:cl=mono:d=${opts.durationSec}`);
    }
    args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-t', String(opts.durationSec));
    if (opts.audio !== 'none') {
        args.push('-c:a', 'aac', '-shortest');
    } else {
        args.push('-an');
    }
    args.push('-f', 'mp4', filePath);
    await execFileAsync('ffmpeg', args, { timeout: 30_000 });
}

test('archive named exports satisfy Archive interface without side effects', () => {
    assert.equal(typeof archive.readRows, 'function');
    assert.equal(typeof archive.parseSource, 'function');
    assert.equal(typeof archive.tools, 'function');
    assert.equal(typeof archive.verify, 'function');
    assert.equal(typeof archive.directory, 'function');
    assert.equal(typeof archive.commit, 'function');
    assert.equal(typeof archive.reusable, 'function');
    assert.equal(typeof archive.history, 'function');
    assert.equal(typeof archive.append, 'function');
    assert.equal(typeof archive.reports, 'function');
});

test('v0.9.0 image verification rejects HTML, records dimensions, and converts WebP to real PNG', async () => {
    await withTempDir(async (dir) => {
        const png = path.join(dir, 'real.png');
        const webp = path.join(dir, 'fake.jpg');
        const html = path.join(dir, 'broken.jpg');
        await execFileAsync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=32x24', '-frames:v', '1', png], {timeout: 30_000});
        // Keep the WebP fixture independent of the host FFmpeg encoder list.
        // This is a valid 32x24 lossless WebP generated once with Pillow.
        await writeFile(webp, Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvH8AFAAcQ0f/+ByKi/wEA', 'base64'));
        await writeFile(html, '<!doctype html><html>challenge</html>');

        const real = await verifyImage(png, {inputs: [], outputs: {}, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe'});
        assert.equal(real.realFormat, 'png');
        assert.equal(real.width, 32);
        assert.equal(real.height, 24);
        assert.match(real.sha256, /^[a-f0-9]{64}$/);

        const converted = await verifyImage(webp, {inputs: [], outputs: {}, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe'}, true);
        assert.equal(converted.sourceFormat, 'webp');
        assert.equal(converted.realFormat, 'png');
        assert.equal(converted.convertedFromWebp, true);
        assert.equal(converted.width, 32);
        assert.equal(converted.height, 24);
        assert.deepEqual((await readFile(webp)).subarray(0, 8), Buffer.from([137,80,78,71,13,10,26,10]));

        await assert.rejects(() => verifyImage(html, {inputs: [], outputs: {}, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe'}), /invalid_image/);
    });
});

test('readRows parses synthetic xlsx with reordered headers, hyperlinks, long ID recovery, id_conflict, and excludes 图文', async () => {
    await withTempDir(async (dir) => {
        const wb = XLSX.utils.book_new();

        // 1. 抖音视频 sheet with reordered columns (no hardcoded column indices)
        const dyAoa: any[][] = [
            ['视频描述', '视频ID', '达人昵称', '视频时长', '视频链接', '视频文件链接', '视频类型', '视频封面链接'],
            // Row 2: Excel-rounded 19-digit numeric ID recovered from link
            [
                '测试抖音长ID恢复',
                7345678901234567891, // IEEE-754 double rounds this
                '作者甲',
                '0:45',
                '查看视频', // Display text only; real URL is in hyperlink
                'https://v26-web.douyinvod.com/demo/video1.mp4?sign=secret123',
                '视频',
                'https://example.com/cover.jpg',
            ],
            // Row 3: Reliable text ID conflicts with URL ID -> id_conflict
            [
                'ID冲突样本',
                '7345678901234567001',
                '作者乙',
                '1:20',
                'https://www.douyin.com/video/7345678901234567999',
                '',
                '视频',
                '',
            ],
            // Row 4: Share text with short link and no ID -> isolated by sheet:row
            [
                '短链分享样本',
                '',
                '作者丙',
                '30秒',
                '8.88 复制打开抖音 https://v.douyin.com/iRNBho6/ 看看作品',
                '',
                '视频',
                '',
            ],
            // Row 5: 图集 row inside video sheet -> must be excluded
            [
                '误混入的图集',
                '7345678901234567888',
                '作者丁',
                '',
                'https://www.douyin.com/note/7345678901234567888',
                '',
                '图集',
                '',
            ],
        ];
        const dyWs = XLSX.utils.aoa_to_sheet(dyAoa);
        // Force row 2 ID cell to numeric to simulate Excel precision loss
        dyWs['B2'].t = 'n';
        // Attach real hyperlink to E2
        dyWs['E2'].l = { Target: 'https://www.douyin.com/video/7345678901234567891' };
        XLSX.utils.book_append_sheet(wb, dyWs, '抖音视频');

        // 2. 小红书视频 sheet preserving xsec_token / xsec_source
        const xhsAoa: any[][] = [
            ['笔记ID', '笔记链接', '博主昵称', '笔记标题', '笔记视频时长', '笔记视频链接', '笔记类型'],
            [
                '65f1a2b3c4d5e6f708192a3b',
                'https://www.xiaohongshu.com/explore/65f1a2b3c4d5e6f708192a3b?xsec_source=pc_user&xsec_token=tok_abc_123',
                '小红书作者',
                '小红书测试视频',
                '2:05',
                'https://sns-video-bd.xhscdn.com/stream/demo.mp4?sign=xhs_secret',
                '视频',
            ],
        ];
        const xhsWs = XLSX.utils.aoa_to_sheet(xhsAoa);
        XLSX.utils.book_append_sheet(wb, xhsWs, '小红书视频');

        // 3. Excluded sheets: 小红书图文 & 抖音图文
        const imgWs = XLSX.utils.aoa_to_sheet([
            ['笔记ID', '笔记链接', '笔记标题'],
            ['65f1a2b3c4d5e6f708192a3c', 'https://www.xiaohongshu.com/explore/65f1a2b3c4d5e6f708192a3c', '图文不要读'],
        ]);
        XLSX.utils.book_append_sheet(wb, imgWs, '小红书图文');
        XLSX.utils.book_append_sheet(wb, imgWs, '抖音图文');

        const xlsxPath = path.join(dir, 'sample.xlsx');
        const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
        await writeFile(xlsxPath, buf);

        const rows = await readRows(xlsxPath);
        assert.equal(rows.length, 4);

        // Row 2: Douyin long ID recovered from hyperlink
        const r0 = rows[0];
        assert.equal(r0.platform, 'dy');
        assert.equal(r0.sheet, '抖音视频');
        assert.equal(r0.row, 2);
        assert.equal(r0.id, '7345678901234567891');
        assert.equal(r0.key, 'douyin:7345678901234567891');
        assert.equal(r0.duration, 45);
        assert.equal(r0.direct, 'https://v26-web.douyinvod.com/demo/video1.mp4?sign=secret123');
        assert.equal(r0.error, undefined);

        // Row 3: Reliable ID conflict -> preserves reliable table ID for report, omits page/direct
        const r1 = rows[1];
        assert.equal(r1.error, 'id_conflict');
        assert.equal(r1.id, '7345678901234567001');
        assert.equal(r1.page, undefined);
        assert.equal(r1.direct, undefined);
        assert.equal(r1.key, '抖音视频:3');
        assert.equal(r1.duration, 80);

        // Row 4: Short link without ID isolated by sheet:row
        const r2 = rows[2];
        assert.equal(r2.platform, 'dy');
        assert.equal(r2.id, undefined);
        assert.equal(r2.key, '抖音视频:4');
        assert.equal(r2.page, 'https://v.douyin.com/iRNBho6/');
        assert.equal(r2.duration, 30);

        // XHS row preserves xsec_token and xsec_source
        const r3 = rows[3];
        assert.equal(r3.platform, 'xhs');
        assert.equal(r3.id, '65f1a2b3c4d5e6f708192a3b');
        assert.equal(r3.key, 'xiaohongshu:65f1a2b3c4d5e6f708192a3b');
        assert.ok(r3.page?.includes('xsec_token=tok_abc_123'));
        assert.ok(r3.page?.includes('xsec_source=pc_user'));
        assert.equal(r3.duration, 125);

        // Selection filter by sheet & rows
        const filtered = await readRows(xlsxPath, { sheets: ['抖音视频'], rows: [2, 4] });
        assert.equal(filtered.length, 2);
        assert.deepEqual(filtered.map((r) => r.row), [2, 4]);
    });
});

test('parseSource parses valid URLs/share text and throws safe codes on invalid input or ID conflict', () => {
    const xhs = parseSource(
        'https://www.xiaohongshu.com/explore/65f1a2b3c4d5e6f708192a3b?xsec_token=my_secret_tok&xsec_source=pc_user',
    );
    assert.equal(xhs.platform, 'xhs');
    assert.equal(xhs.id, '65f1a2b3c4d5e6f708192a3b');
    assert.equal(xhs.key, 'xiaohongshu:65f1a2b3c4d5e6f708192a3b');
    assert.ok(xhs.page?.includes('xsec_token=my_secret_tok'));

    const dyShort = parseSource('复制打开抖音 https://v.douyin.com/abcDEF/');
    assert.equal(dyShort.platform, 'dy');
    assert.equal(dyShort.id, undefined);
    assert.equal(dyShort.key, 'single:1');

    const dyModal = parseSource('https://www.douyin.com/user/MS4wLjABAAAA?modal_id=7345678901234567891');
    assert.equal(dyModal.platform, 'dy');
    assert.equal(dyModal.id, '7345678901234567891');

    // ID conflict
    assert.throws(
        () => parseSource('https://www.douyin.com/video/7345678901234567891', '7345678901234567999'),
        (err: any) => err instanceof Error && err.message === 'id_conflict',
    );

    // Unsupported URL must throw safe code without leaking query token
    assert.throws(
        () => parseSource('https://evil.example.com/video/123?token=TOPSECRET'),
        (err: any) => err instanceof Error && err.message === 'unsupported' && !err.message.includes('TOPSECRET'),
    );

    // Credentials or unusual port rejected
    assert.throws(
        () => parseSource('https://user:pass@www.douyin.com/video/7345678901234567891'),
        (err: any) => err instanceof Error && err.message === 'unsupported',
    );
    assert.throws(
        () => parseSource('https://www.douyin.com:8443/video/7345678901234567891'),
        (err: any) => err instanceof Error && err.message === 'unsupported',
    );
});

test('tools and verify validate real media, reject silent audio, truncated duration, corrupt decode, and missing tools', async () => {
    const t = await tools(defaultConfig);
    assert.equal(t.ffmpeg, true, 'ffmpeg must be available in PATH');
    assert.equal(t.ffprobe, true, 'ffprobe must be available in PATH');

    await withTempDir(async (dir) => {
        const baseRow: Row = {
            platform: 'dy',
            sheet: '抖音视频',
            row: 2,
            id: '7345678901234567891',
            key: 'douyin:7345678901234567891',
            title: '合法视频',
            author: '测试作者',
            duration: 3,
            hasAudio: true,
        };

        // 1. Valid video with audible tone
        const goodPart = path.join(dir, 'good.part');
        await generateTestVideo(goodPart, { durationSec: 3, audio: 'tone' });
        const media = await verify(goodPart, baseRow, defaultConfig);
        assert.equal(media.ext, 'mp4');
        assert.equal(media.width, 320);
        assert.equal(media.height, 240);
        assert.equal(media.videoCodec, 'h264');
        assert.equal(media.audioCodec, 'aac');
        assert.match(media.sha256, /^[\da-f]{64}$/);
        assert.ok(media.bytes > 0);

        // 2. Truncated duration (source expects 20s, file is 3s)
        await assert.rejects(
            () => verify(goodPart, { ...baseRow, duration: 20 }, defaultConfig),
            (err: any) => err instanceof Error && err.message === 'truncated_duration',
        );

        // 3. Silent audio track rejected when hasAudio === true
        const silentPart = path.join(dir, 'silent.part');
        await generateTestVideo(silentPart, { durationSec: 2, audio: 'silent' });
        await assert.rejects(
            () => verify(silentPart, { ...baseRow, duration: 2, hasAudio: true }, defaultConfig),
            (err: any) => err instanceof Error && err.message === 'silent_audio',
        );

        // 4. Missing audio stream rejected when hasAudio === true
        const noAudioPart = path.join(dir, 'noaudio.part');
        await generateTestVideo(noAudioPart, { durationSec: 2, audio: 'none' });
        await assert.rejects(
            () => verify(noAudioPart, { ...baseRow, duration: 2, hasAudio: true }, defaultConfig),
            (err: any) => err instanceof Error && err.message === 'missing_audio',
        );

        // 5. Corrupted / truncated bytes rejected
        const corruptPart = path.join(dir, 'corrupt.part');
        const goodBytes = await readFile(goodPart);
        // Keep only first 25% of file so moov atom / frames are broken
        await writeFile(corruptPart, goodBytes.subarray(0, Math.floor(goodBytes.length * 0.25)));
        await assert.rejects(
            () => verify(corruptPart, baseRow, defaultConfig),
            (err: any) =>
                err instanceof Error && (err.message === 'probe_failed' || err.message === 'decode_failed'),
        );

        // 6. Missing tool marks unverified
        await assert.rejects(
            () =>
                verify(goodPart, baseRow, {
                    ...defaultConfig,
                    ffmpeg: '/nonexistent/path/ffmpeg',
                }),
            (err: any) => err instanceof Error && err.message === 'unverified',
        );
    });
});

test('directory, commit, and reusable prevent path escape, symlinks, and overwriting; sanitize long/malicious titles', async () => {
    await withTempDir(async (dir) => {
        const root = path.join(dir, 'batch-01');
        const outsideFile = path.join(dir, 'outside.mp4');
        await writeFile(outsideFile, 'outside-secret');

        const dyDir = await directory(root, 'dy');
        assert.ok(dyDir.endsWith(path.join('视频', '抖音')));

        const part1 = path.join(dyDir, 'item1.part');
        await generateTestVideo(part1, { durationSec: 2, audio: 'tone' });

        const maliciousRow: Row = {
            platform: 'dy',
            sheet: '抖音视频',
            row: 2,
            id: '7345678901234567891',
            key: 'douyin:7345678901234567891',
            title: '../../etc/passwd:*?"<>|' + '超长标题测试'.repeat(20),
            author: '作者',
            duration: 2,
            hasAudio: true,
        };
        const media1 = await verify(part1, maliciousRow, defaultConfig);
        const rel1 = await commit(root, part1, maliciousRow, media1);

        assert.ok(rel1.startsWith('视频/抖音/'));
        assert.ok(rel1.includes('超长标题测试'));
        assert.ok(!rel1.includes('..'));
        assert.ok(rel1.endsWith('.mp4'));
        // Title portion <= 60 chars
        const baseName = path.basename(rel1, '.mp4');
        assert.ok(Array.from(baseName).length <= 60);

        // Second commit with identical row must NOT overwrite first file
        const part2 = path.join(dyDir, 'item2.part');
        await generateTestVideo(part2, { durationSec: 2, audio: 'tone' });
        const media2 = await verify(part2, maliciousRow, defaultConfig);
        const rel2 = await commit(root, part2, maliciousRow, media2);
        assert.notEqual(rel2, rel1);
        assert.ok(rel2.endsWith('_2.mp4'));

        // Empty title falls back to 无标题
        const part3 = path.join(dyDir, 'item3.part');
        await generateTestVideo(part3, { durationSec: 2, audio: 'tone' });
        const emptyTitleRow: Row = { ...maliciousRow, id: '7345678901234567892', title: '   ///   ' };
        const media3 = await verify(part3, emptyTitleRow, defaultConfig);
        const rel3 = await commit(root, part3, emptyTitleRow, media3);
        assert.equal(rel3, '视频/抖音/抖音-7345678901234567892.mp4');

        // reusable checks
        const validEntry: Entry = {
            ...maliciousRow,
            status: 'downloaded',
            relativePath: rel1,
            media: media1,
        };
        assert.equal(await reusable(root, validEntry), true);

        // Path traversal rejected
        assert.equal(await reusable(root, { ...validEntry, relativePath: '../outside.mp4' }), false);
        assert.equal(await reusable(root, { ...validEntry, relativePath: outsideFile }), false);

        // Symlink inside root pointing outside rejected
        const linkPath = path.join(dyDir, 'evil_link.mp4');
        await symlink(outsideFile, linkPath);
        assert.equal(
            await reusable(root, {
                ...validEntry,
                relativePath: '视频/抖音/evil_link.mp4',
                media: { ...media1, bytes: 14 },
            }),
            false,
        );

        // Wrong SHA-256 rejected
        assert.equal(
            await reusable(root, {
                ...validEntry,
                media: { ...media1, sha256: '0'.repeat(64) },
            }),
            false,
        );
    });
});

test('append, history, and reports sanitize secrets, defend against formula injection, detect tampered files, and support BOM CSV fallback', async () => {
    await withTempDir(async (dir) => {
        const root = path.join(dir, 'batch-report');
        const xhsDir = await directory(root, 'xhs');
        const part = path.join(xhsDir, 'v1.part');
        await generateTestVideo(part, { durationSec: 2, audio: 'tone' });

        const row: Row = {
            platform: 'xhs',
            sheet: '小红书视频',
            row: 2,
            id: '65f1a2b3c4d5e6f708192a3b',
            key: 'xiaohongshu:65f1a2b3c4d5e6f708192a3b',
            title: '=HYPERLINK("http://evil.com","点我")',
            author: '+SUM(1,2)',
            page: 'https://www.xiaohongshu.com/explore/65f1a2b3c4d5e6f708192a3b?xsec_token=SUPER_SECRET_TOKEN',
            direct: 'https://sns-video-bd.xhscdn.com/video.mp4?sign=SIGNED_SECRET',
            duration: 2,
            hasAudio: true,
        };
        const media = await verify(part, row, defaultConfig);
        const rel = await commit(root, part, row, media);

        // Persist via append (even if caller accidentally passes extra page/direct properties)
        const entryOk: Entry = {
            ...(row as any),
            status: 'downloaded',
            route: 'refresh',
            relativePath: rel,
            media,
        };
        await append(root, entryOk);

        // Append a corrupted partial line to simulate crash mid-write
        await writeFile(path.join(root, 'manifest.jsonl'), '{"broken_json":', { flag: 'a' });

        const manifestRaw = await readFile(path.join(root, 'manifest.jsonl'), 'utf8');
        assert.ok(!manifestRaw.includes('SUPER_SECRET_TOKEN'), 'xsec_token must never be persisted');
        assert.ok(!manifestRaw.includes('SIGNED_SECRET'), 'signed direct URL must never be persisted');

        const hist = await history(root);
        assert.equal(hist.length, 1);
        assert.equal(hist[0].id, row.id);
        assert.equal((hist[0] as any).page, undefined);
        assert.equal((hist[0] as any).direct, undefined);

        const entryReused: Entry = {
            platform: 'xhs',
            sheet: '小红书视频',
            row: 3,
            id: row.id,
            key: row.key,
            title: '重复行复用',
            author: '作者',
            status: 'reused',
            route: 'reuse',
            relativePath: rel,
            media,
        };
        const entrySkipped: Entry = {
            platform: 'dy',
            sheet: '抖音视频',
            row: 2,
            key: '抖音视频:2',
            title: '跳过行',
            author: '',
            status: 'skipped',
            reason: 'duplicate',
        };
        const entryFailed: Entry = {
            platform: 'dy',
            sheet: '抖音视频',
            row: 3,
            id: '7345678901234567891',
            key: 'douyin:7345678901234567891',
            title: '@malicious_formula',
            author: '作者',
            status: 'failed',
            stage: 'download',
            reason: 'rate_limit',
            advice: '请稍后重试 retry',
        };

        const entries = [entryOk, entryReused, entrySkipped, entryFailed];
        const summary = summarizeEntries(entries);
        assert.equal(summary.totalRows, summary.downloaded + summary.reused + summary.skipped + summary.unfinished);
        assert.equal(summary.downloaded, 1);
        assert.equal(summary.reused, 1);
        assert.equal(summary.skipped, 1);
        assert.equal(summary.unfinished, 1);
        assert.equal(summary.refreshed, 1);
        assert.equal(summary.uniqueWorks, 3);
        assert.equal(summary.newFiles, 1);

        // 1. Generate normal XLSX + failures CSV and verify reread passes
        const rep = await reports(root, entries);
        assert.equal(rep.fallback, false);
        assert.deepEqual(rep.invalid, []);
        assert.ok(rep.index.endsWith('归档索引.xlsx'));
        assert.ok(rep.failures.endsWith('失败清单.csv'));

        // Verify failures CSV has UTF-8 BOM and formula neutralization
        const failCsv = await readFile(rep.failures, 'utf8');
        assert.ok(failCsv.startsWith('\uFEFF'));
        assert.ok(failCsv.includes("'@malicious_formula"));
        assert.ok(failCsv.includes('rate_limit'));

        // Verify XLSX has sanitized page URL and neutralized formula
        const wb = XLSX.read(await readFile(rep.index), { type: 'buffer' });
        const ws = wb.Sheets['归档索引'];
        assert.equal(ws['F2'].v, `'=HYPERLINK("http://evil.com","点我")`);
        assert.equal(ws['G2'].v, `'+SUM(1,2)`);
        assert.equal(ws['H2'].v, 'https://www.xiaohongshu.com/explore/65f1a2b3c4d5e6f708192a3b');
        assert.equal(decodeURIComponent(ws['R2'].l?.Target || ''), rel);

        // 2. Fallback to BOM CSV
        const repCsv = await reportsWithOpts(root, entries, { forceFallback: true });
        assert.equal(repCsv.fallback, true);
        assert.deepEqual(repCsv.invalid, []);
        assert.ok(repCsv.index.endsWith('归档索引.csv'));
        const idxCsv = await readFile(repCsv.index, 'utf8');
        assert.ok(idxCsv.startsWith('\uFEFF'));

        // 3. Delete committed file and verify reread catches BOTH entry 0 and entry 1 as invalid!
        await unlink(path.join(root, rel));
        const repAfterDelete = await reports(root, entries);
        assert.deepEqual(repAfterDelete.invalid, [0, 1]);
    });
});

test('review fix #1: exact sheet names only, reject missing headers, platform mismatch, modal_id conflict, and ignore unrelated column URLs', async () => {
    await withTempDir(async (dir) => {
        // 1. Workbook with exact sheet + non-exact sheet with identical headers
        const wb = XLSX.utils.book_new();
        const extraWs = XLSX.utils.aoa_to_sheet([
            ['视频ID', '视频链接', '视频描述'],
            ['7345678901234567891', 'https://www.douyin.com/video/7345678901234567891', '非标准表名应忽略'],
        ]);
        XLSX.utils.book_append_sheet(wb, extraWs, '抖音视频备份');

        const dyWs = XLSX.utils.aoa_to_sheet([
            ['视频ID', '视频链接', '视频描述', '视频文件链接'],
            // Row 2: Platform mismatch (XHS link in 抖音视频) -> preserves reliable table ID, omits page/direct
            [
                '7345678901234567891',
                'https://www.xiaohongshu.com/explore/65f1a2b3c4d5e6f708192a3b',
                '跨平台错配',
                '',
            ],
            // Row 3: modal_id conflict -> id_conflict, preserves reliable table ID, omits page/direct
            [
                '7345678901234567892',
                'https://www.douyin.com/video/7345678901234567892?modal_id=7345678901234567999',
                'modal_id冲突',
                '',
            ],
            // Row 4: No page/direct/id, only an unrelated URL in title -> must NOT substitute from title
            [
                '',
                '',
                '标题里的链接 https://www.douyin.com/video/7345678901234567893 不要扫',
                '',
            ],
        ]);
        XLSX.utils.book_append_sheet(wb, dyWs, '抖音视频');

        const xlsx1 = path.join(dir, 'strict.xlsx');
        await writeFile(xlsx1, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer);

        const rows = await readRows(xlsx1);
        assert.equal(rows.length, 3);

        // Platform mismatch
        assert.equal(rows[0].error, 'platform_mismatch');
        assert.equal(rows[0].id, '7345678901234567891');
        assert.equal(rows[0].page, undefined);
        assert.equal(rows[0].direct, undefined);

        // modal_id conflict
        assert.equal(rows[1].error, 'id_conflict');
        assert.equal(rows[1].id, '7345678901234567892');
        assert.equal(rows[1].page, undefined);
        assert.equal(rows[1].direct, undefined);

        // Unrelated link in title ignored -> need_source
        assert.equal(rows[2].error, 'need_source');
        assert.equal(rows[2].page, undefined);
        assert.equal(rows[2].id, undefined);

        // parseSource rejects modal_id conflicts
        assert.throws(
            () => parseSource('https://www.douyin.com/video/7345678901234567892?modal_id=7345678901234567999'),
            (err: any) => err instanceof Error && err.message === 'id_conflict',
        );
        assert.throws(
            () => parseSource('https://www.douyin.com/user/MS4w?modal_id=7345678901234567892&modal_id=7345678901234567999'),
            (err: any) => err instanceof Error && err.message === 'id_conflict',
        );

        // 2. Video sheet with no relevant headers -> throws invalid_headers
        const badWb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(badWb, XLSX.utils.aoa_to_sheet([['备注', '其他'], ['a', 'b']]), '小红书视频');
        const xlsx2 = path.join(dir, 'bad-headers.xlsx');
        await writeFile(xlsx2, XLSX.write(badWb, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
        await assert.rejects(
            () => readRows(xlsx2),
            (err: any) => err instanceof Error && err.message === 'invalid_headers',
        );
    });
});

test('review fix #2: directory blocks symlink parent before mkdir; manifest/reports reject symlinks and multi-hardlinks', async () => {
    await withTempDir(async (dir) => {
        const outside = path.join(dir, 'outside');
        await mkdir(outside);
        const root = path.join(dir, 'batch-symlink');
        await mkdir(root);
        // Point <root>/视频 -> outside
        await symlink(outside, path.join(root, '视频'));

        await assert.rejects(
            () => directory(root, 'dy'),
            (err: any) => err instanceof Error && err.message === 'symlink_forbidden',
        );
        // Crucial: must NOT have created <outside>/抖音
        await assert.rejects(() => stat(path.join(outside, '抖音')), { code: 'ENOENT' });

        // Reject multi-hardlink manifest & report targets
        const root2 = path.join(dir, 'batch-hardlink');
        await mkdir(root2);
        const outsideTarget = path.join(dir, 'shared.jsonl');
        await writeFile(outsideTarget, '');
        await link(outsideTarget, path.join(root2, 'manifest.jsonl'));

        const dummyEntry: Entry = {
            platform: 'dy',
            sheet: '抖音视频',
            row: 2,
            key: '抖音视频:2',
            title: '测试',
            author: '作者',
            status: 'skipped',
        };
        await assert.rejects(
            () => append(root2, dummyEntry),
            (err: any) => err instanceof Error && err.message === 'hardlink_forbidden',
        );
        await assert.rejects(
            () => reports(root2, [dummyEntry]),
            (err: any) => err instanceof Error && err.message === 'hardlink_forbidden',
        );
    });
});

test('review fix #3 & #4: block playlists/concat, default-reject missing/silent/short audio, cap 60-emoji filename bytes, and strip full signed media URLs', async () => {
    await withTempDir(async (dir) => {
        const rowDefaultAudio: Row = {
            platform: 'dy',
            sheet: '抖音视频',
            row: 2,
            id: '7345678901234567891',
            key: 'douyin:7345678901234567891',
            title: '测试 https://v26-web.douyinvod.com/secret/path/v.mp4?sign=ABC123',
            author: '作者 https://sns-video-bd.xhscdn.com/private/token/a.mp4',
            duration: 3,
            // hasAudio intentionally undefined -> must default to requiring audible full-length audio
        };

        // 1. Disguised ffconcat and HLS playlist rejected before probing/decoding
        const concatPart = path.join(dir, 'evil.part');
        await writeFile(concatPart, "ffconcat version 1.0\nfile '/etc/passwd'\n");
        await assert.rejects(
            () => verify(concatPart, rowDefaultAudio, defaultConfig),
            (err: any) => err instanceof Error && err.message === 'unsupported_container',
        );

        const hlsPart = path.join(dir, 'hls.part');
        await writeFile(hlsPart, '#EXTM3U\n#EXT-X-VERSION:3\nfile:///etc/passwd\n');
        await assert.rejects(
            () => verify(hlsPart, rowDefaultAudio, defaultConfig),
            (err: any) => err instanceof Error && err.message === 'unsupported_container',
        );

        // 2. Default (hasAudio undefined) rejects missing audio & silent audio
        const noAudioPart = path.join(dir, 'noaudio2.part');
        await generateTestVideo(noAudioPart, { durationSec: 3, audio: 'none' });
        await assert.rejects(
            () => verify(noAudioPart, rowDefaultAudio, defaultConfig),
            (err: any) => err instanceof Error && err.message === 'missing_audio',
        );
        // Explicit hasAudio: false allows no-audio video
        const noAudioOk = await verify(noAudioPart, { ...rowDefaultAudio, hasAudio: false }, defaultConfig);
        assert.equal(noAudioOk.ext, 'mp4');

        // 3. Severely short audio track (5s video, 0.5s audio) rejected by default
        const shortAudioPart = path.join(dir, 'short-audio.part');
        await execFileAsync(
            'ffmpeg',
            [
                '-y',
                '-f', 'lavfi', '-i', 'testsrc=duration=5:size=320x240:rate=15',
                '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5',
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
                '-c:a', 'aac',
                '-f', 'mp4', shortAudioPart,
            ],
            { timeout: 30_000 },
        );
        await assert.rejects(
            () => verify(shortAudioPart, { ...rowDefaultAudio, duration: 5 }, defaultConfig),
            (err: any) => err instanceof Error && err.message === 'short_audio_track',
        );

        // 4. 60 emojis filename stays well below 255-byte NAME_MAX & commit rejects invalid ext & strips media URL path
        const root = path.join(dir, 'batch-emoji');
        const dyDir = await directory(root, 'dy');
        const goodPart = path.join(dyDir, 'good.part');
        await generateTestVideo(goodPart, { durationSec: 3, audio: 'tone' });
        const media = await verify(goodPart, rowDefaultAudio, defaultConfig);

        // Reject invalid ext in commit
        await assert.rejects(
            () => commit(root, goodPart, rowDefaultAudio, { ...media, ext: 'exe' }),
            (err: any) => err instanceof Error && err.message === 'invalid_extension',
        );

        const emojiRow: Row = {
            ...rowDefaultAudio,
            title: '😀'.repeat(60) + ' https://v26-web.douyinvod.com/secret/path/v.mp4?sign=ABC',
        };
        const rel = await commit(root, goodPart, emojiRow, media);
        const base = path.basename(rel);
        assert.ok(Buffer.byteLength(base, 'utf8') <= 220, `filename bytes ${Buffer.byteLength(base, 'utf8')} too long`);
        assert.ok(!rel.includes('douyinvod.com'));
        assert.ok(!rel.includes('secret/path'));

        // Persisted manifest/reports strip ENTIRE signed media URL including path from title/author/error
        const entry: Entry = {
            ...rowDefaultAudio,
            status: 'downloaded',
            relativePath: rel,
            media,
            reason: 'fetch https://v26-web.douyinvod.com/secret/path/v.mp4?sign=ABC123 failed',
        };
        await reports(root, [entry]);
        const manifestText = await readFile(path.join(root, 'manifest.jsonl'), 'utf8');
        assert.ok(!manifestText.includes('douyinvod.com'));
        assert.ok(!manifestText.includes('/secret/path/v.mp4'));
        assert.ok(!manifestText.includes('xhscdn.com'));
        assert.ok(!manifestText.includes('/private/token/a.mp4'));
    });
});

test('flat manifest entries are only candidates and history is read-only', async () => {
    await withTempDir(async root => {
        const absent = path.join(root, 'missing');
        assert.deepEqual(await history(absent), []);
        await assert.rejects(stat(absent), {code:'ENOENT'});
        const legacy = {platform:'douyin',id:'1234567890123456789',status:'success',
            relative_path:'视频/抖音/sample.mp4',bytes:100,sha256:'a'.repeat(64)};
        await writeFile(path.join(root,'manifest.jsonl'),JSON.stringify(legacy));
        const [candidate] = await history(root);
        assert.equal(candidate.key,'douyin:'+legacy.id);
        assert.equal(await reusable(root,candidate),false);
    });
});

test('v0.9.0 report rewrite preserves image child manifest records and media conversion metadata', async () => {
    await withTempDir(async root => {
        const media = {bytes: 12, sha256: 'a'.repeat(64), duration: 0, width: 32, height: 24, videoCodec: '', ext: 'png', sourceFormat: 'webp', realFormat: 'png', convertedFromWebp: true};
        const parent: Entry = {platform: 'xhs', sheet: '归档清单', row: 1, id: 'a'.repeat(24), key: 'xiaohongshu:' + 'a'.repeat(24), title: '图集', author: '作者', status: 'downloaded', relativePath: '图文/小红书/图集/image-01.png', media};
        const child: Entry = {...parent, key: parent.key + ':image-2', relativePath: '图文/小红书/图集/image-02.png', media: {...media, sha256: 'b'.repeat(64)}};
        await mkdir(root, {recursive: true});
        await mkdir(path.dirname(path.join(root, child.relativePath!)), {recursive: true});
        await writeFile(path.join(root, child.relativePath!), Buffer.alloc(12));
        await append(root, child);
        await reports(root, [parent]);
        const lines = (await readFile(path.join(root, 'manifest.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        const savedChild = lines.find((line: any) => line.key.endsWith(':image-2'));
        assert.ok(savedChild);
        assert.equal(savedChild.media.convertedFromWebp, true);
        assert.equal(savedChild.media.realFormat, 'png');
        assert.equal(savedChild.media.width, 32);
    });
});
