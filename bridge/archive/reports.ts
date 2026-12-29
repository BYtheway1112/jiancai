import { randomBytes } from 'node:crypto';
import { lstat, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as XLSX from 'xlsx';
import type { Entry, Media, Platform, Reports } from '../contracts/index.js';
import {
    assertValidRelativePath,
    isWithinRoot,
    neutralizeFormula,
    redactSecrets,
} from './security.js';
import { ensureSafeRoot, reusable } from './storage.js';
import { sanitizedPageUrl } from './url.js';

function stripTransientUrl(value: string | null | undefined): string | null {
    if (!value) return null;
    try {
        const u = new URL(value);
        u.search = '';
        u.hash = '';
        return u.toString();
    } catch { return null; }
}

export const MANIFEST_FILE = 'manifest.jsonl';
export const INDEX_XLSX_FILE = '归档索引.xlsx';
export const INDEX_CSV_FILE = '归档索引.csv';
export const FAILURES_CSV_FILE = '失败清单.csv';

const UTF8_BOM = '\uFEFF';

/**
 * Strip transient secret-bearing fields (page, direct) and redact secrets from title/author/errors.
 */
export function sanitizeEntryForPersist(entry: Entry): Entry {
    const clean: Entry = {
        platform: entry.platform,
        sheet: entry.sheet,
        row: entry.row,
        key: entry.key,
        title: redactSecrets(entry.title ?? ''),
        author: redactSecrets(entry.author ?? ''),
        status: entry.status,
    };
    if (entry.id !== undefined) clean.id = entry.id;
    if (entry.duration !== undefined) clean.duration = entry.duration;
    if (entry.hasAudio !== undefined) clean.hasAudio = entry.hasAudio;
    if (entry.error !== undefined) clean.error = redactSecrets(entry.error);
    if (entry.reason !== undefined) clean.reason = redactSecrets(entry.reason);
    if (entry.stage !== undefined) clean.stage = redactSecrets(entry.stage);
    if (entry.advice !== undefined) clean.advice = redactSecrets(entry.advice);
    if (entry.relativePath !== undefined) clean.relativePath = entry.relativePath;
    if (entry.media !== undefined) clean.media = { ...entry.media };
    if (entry.metadata !== undefined) {
        const m = entry.metadata;
        clean.metadata = {
            ...m,
            canonicalUrl: stripTransientUrl(m.canonicalUrl) || sanitizedPageUrl(m.platform, m.id),
            title: redactSecrets(m.title),
            desc: redactSecrets(m.desc),
            hashtags: m.hashtags.map(tag => redactSecrets(tag)),
            author: {
                name: redactSecrets(m.author.name),
                id: m.author.id,
                ...(m.author.secUid ? {secUid: redactSecrets(m.author.secUid)} : {}),
                profileUrl: stripTransientUrl(m.author.profileUrl),
            },
            collection: m.collection ? {
                ...m.collection,
                title: m.collection.title ? redactSecrets(m.collection.title) : null,
                url: stripTransientUrl(m.collection.url) ?? undefined,
            } : null,
        };
    }
    if (entry.audioStatus !== undefined) clean.audioStatus = entry.audioStatus;
    if (entry.route !== undefined) clean.route = entry.route;
    if (entry.reusedFromTaskId !== undefined) clean.reusedFromTaskId = redactSecrets(entry.reusedFromTaskId);
    if (entry.reusedFromPath !== undefined) clean.reusedFromPath = entry.reusedFromPath;
    if (entry.rounds !== undefined) clean.rounds = entry.rounds;
    return clean;
}

/**
 * Validate a target report/manifest file path under `root`.
 * Rejects symlinks AND multi-hardlink files (nlink > 1).
 */
async function resolveSafeReportFile(root: string, fileName: string): Promise<{ rootReal: string; target: string }> {
    const rootReal = await ensureSafeRoot(root);
    const target = path.join(rootReal, fileName);
    if (!isWithinRoot(rootReal, target)) {
        throw new Error('path_escape');
    }
    try {
        const st = await lstat(target);
        if (st.isSymbolicLink()) {
            throw new Error('symlink_forbidden');
        }
        if (!st.isFile()) {
            throw new Error('not_a_file');
        }
        if (st.nlink > 1) {
            throw new Error('hardlink_forbidden');
        }
    } catch (err: any) {
        if (err && err.code !== 'ENOENT') throw err;
    }
    return { rootReal, target };
}

/**
 * Atomically write a file using an exclusive ('wx') random-named temp file in `root`,
 * then rename onto `target` after verifying `target` is neither a symlink nor a multi-hardlink file.
 */
async function atomicWriteSafeFile(root: string, fileName: string, data: string | Buffer): Promise<string> {
    const { rootReal, target } = await resolveSafeReportFile(root, fileName);
    const tmpName = `.${fileName}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`;
    const tmpPath = path.join(rootReal, tmpName);
    if (!isWithinRoot(rootReal, tmpPath)) {
        throw new Error('path_escape');
    }
    try {
        await writeFile(tmpPath, data, { flag: 'wx', mode: 0o600 });
        // Re-check target right before rename
        await resolveSafeReportFile(rootReal, fileName);
        await rename(tmpPath, target);
        return target;
    } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
    }
}

/**
 * Append a single sanitized entry line to `manifest.jsonl`.
 * Rejects symlinks and multi-hardlink files.
 */
export async function append(root: string, entry: Entry): Promise<void> {
    const { target } = await resolveSafeReportFile(root, MANIFEST_FILE);
    const sanitized = sanitizeEntryForPersist(entry);
    const fh = await open(target, 'a', 0o600);
    try {
        const st = await fh.stat();
        if (!st.isFile() || st.nlink > 1) {
            throw new Error('hardlink_forbidden');
        }
        await fh.write(`${JSON.stringify(sanitized)}\n`, undefined, 'utf8');
    } finally {
        await fh.close();
    }
}

function parseManifestLine(line: string): Entry | undefined {
    try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (!obj || typeof obj !== 'object') return undefined;
        // Older flat JSONL records can only be candidates. The scheduler verifies the actual file.
        const platform = obj.platform === 'douyin' ? 'dy' : obj.platform === 'xiaohongshu' ? 'xhs' : obj.platform;
        if (platform !== 'xhs' && platform !== 'dy') return undefined;
        const status = String(obj.status === 'success' ? 'downloaded' : obj.status || '') as Entry['status'];
        if (status !== 'downloaded' && status !== 'reused') return undefined;

        const relativePath = obj.relativePath ?? obj.relative_path;
        if (typeof relativePath !== 'string') return undefined;
        const mediaObj = (obj.media ?? obj) as Record<string, unknown> | undefined;
        if (!relativePath || !mediaObj || typeof mediaObj !== 'object') return undefined;

        try {
            assertValidRelativePath(relativePath);
        } catch {
            return undefined;
        }

        const bytes = Number(mediaObj.bytes);
        const sha256 = typeof mediaObj.sha256 === 'string' ? mediaObj.sha256 : '';
        if (!Number.isFinite(bytes) || bytes <= 0 || !/^[\da-f]{64}$/i.test(sha256)) {
            return undefined;
        }

        const media: Media = {
            bytes,
            sha256,
            duration: Number(mediaObj.duration) || 0,
            width: Number(mediaObj.width) || 0,
            height: Number(mediaObj.height) || 0,
            videoCodec: typeof mediaObj.videoCodec === 'string' ? mediaObj.videoCodec : '',
            ...(typeof mediaObj.audioCodec === 'string' ? { audioCodec: mediaObj.audioCodec } : {}),
            ext: typeof mediaObj.ext === 'string' ? mediaObj.ext : path.extname(relativePath).replace(/^\./, '') || 'mp4',
            ...(typeof mediaObj.sourceFormat === 'string' ? { sourceFormat: mediaObj.sourceFormat } : {}),
            ...(typeof mediaObj.realFormat === 'string' ? { realFormat: mediaObj.realFormat } : {}),
            ...(typeof mediaObj.convertedFromWebp === 'boolean' ? { convertedFromWebp: mediaObj.convertedFromWebp } : {}),
        };

        const sheet = typeof obj.sheet === 'string' ? obj.sheet : 'legacy';
        const row = Number.isInteger(obj.row) ? (obj.row as number) : 0;
        const id = typeof obj.id === 'string' && obj.id ? obj.id : undefined;
        const key =
            typeof obj.key === 'string' && obj.key
                ? obj.key
                : id
                  ? `${platform === 'dy' ? 'douyin' : 'xiaohongshu'}:${id}`
                  : `${sheet}:${row}`;

        return sanitizeEntryForPersist({
            platform,
            sheet,
            row,
            ...(id ? { id } : {}),
            key,
            title: typeof obj.title === 'string' ? obj.title : '',
            author: typeof obj.author === 'string' ? obj.author : '',
            status,
            relativePath,
            media,
            ...(typeof obj.route === 'string' ? { route: obj.route as Entry['route'] } : {}),
            ...(typeof obj.rounds === 'number' ? { rounds: obj.rounds } : {}),
            ...(typeof obj.duration === 'number' ? { duration: obj.duration } : {}),
            ...(typeof obj.hasAudio === 'boolean' ? { hasAudio: obj.hasAudio } : {}),
            ...(obj.metadata && typeof obj.metadata === 'object' ? { metadata: obj.metadata as Entry['metadata'] } : {}),
            ...(typeof obj.audioStatus === 'string' ? { audioStatus: obj.audioStatus as Entry['audioStatus'] } : {}),
            ...(typeof obj.reasonDetail === 'string' ? { reasonDetail: obj.reasonDetail } : {}),
        });
    } catch {
        return undefined;
    }
}

/**
 * Import verified manifest candidates from `manifest.jsonl`.
 * Tolerates partial/corrupted lines; rejects symlinks and multi-hardlink files.
 */
export async function history(root: string): Promise<Entry[]> {
    let content: string;
    try {
        await lstat(root);
        const { target } = await resolveSafeReportFile(root, MANIFEST_FILE);
        content = await readFile(target, 'utf8');
    } catch (err: any) {
        if (err && err.code === 'ENOENT') return [];
        throw err;
    }

    const latestByKey = new Map<string, Entry>();
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const parsed = parseManifestLine(line);
        if (!parsed) continue;
        latestByKey.set(`${parsed.sheet}:${parsed.row}:${parsed.key}`, parsed);
    }
    return [...latestByKey.values()];
}

function csvCell(value: unknown): string {
    const str = neutralizeFormula(String(value ?? ''));
    if (/[",\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

function parseCsvRows(text: string): string[][] {
    const clean = text.startsWith(UTF8_BOM) ? text.slice(1) : text;
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
        const ch = clean[i];
        if (inQuotes) {
            if (ch === '"') {
                if (clean[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                field += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ',') {
            row.push(field);
            field = '';
        } else if (ch === '\r') {
            if (clean[i + 1] === '\n') i++;
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else if (ch === '\n') {
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else {
            field += ch;
        }
    }
    if (field.length > 0 || row.length > 0) {
        row.push(field);
        rows.push(row);
    }
    return rows;
}

const INDEX_HEADERS = [
    '序号',
    '平台',
    '来源表',
    '来源行',
    '作品ID',
    '标题',
    '作者',
    '去敏作品页',
    '状态',
    '方式',
    '视频编码',
    '音频编码',
    '分辨率',
    '时长(秒)',
    '文件大小(字节)',
    'SHA-256',
    '相对路径',
    '文件链接',
    '原因',
    '建议',
    '规范作品页',
    '正文',
    '话题',
    '发布时间',
    '作者主页',
    '合集',
];

const FAILURE_HEADERS = [
    '序号',
    '平台',
    '来源表',
    '来源行',
    '作品ID',
    '标题',
    '状态',
    '失败阶段',
    '失败原因',
    '去敏作品页',
    '建议',
    '正文',
    '话题',
    '发布时间',
    '作者主页',
    '合集',
];

export type SummaryCounts = {
    totalRows: number;
    downloaded: number;
    reused: number;
    skipped: number;
    unfinished: number;
    refreshed: number;
    uniqueWorks: number;
    newFiles: number;
};

export function summarizeEntries(entries: Entry[]): SummaryCounts {
    let downloaded = 0;
    let reused = 0;
    let skipped = 0;
    let unfinished = 0;
    let refreshed = 0;
    const uniqueKeys = new Set<string>();
    const newFiles = new Set<string>();

    for (const e of entries) {
        uniqueKeys.add(e.key);
        if (e.status === 'downloaded') {
            downloaded++;
            if (e.route === 'refresh') refreshed++;
            if (e.relativePath) newFiles.add(e.relativePath);
        } else if (e.status === 'reused') {
            reused++;
        } else if (e.status === 'skipped') {
            skipped++;
        } else {
            unfinished++;
        }
    }

    return {
        totalRows: entries.length,
        downloaded,
        reused,
        skipped,
        unfinished,
        refreshed,
        uniqueWorks: uniqueKeys.size,
        newFiles: newFiles.size,
    };
}

function buildIndexRowValues(entry: Entry, idx: number): string[] {
    const platformLabel = entry.platform === 'dy' ? '抖音' : '小红书';
    const resolution =
        entry.media && entry.media.width && entry.media.height
            ? `${entry.media.width}x${entry.media.height}`
            : '';
    return [
        String(idx + 1),
        platformLabel,
        neutralizeFormula(entry.sheet),
        String(entry.row),
        entry.id ? neutralizeFormula(entry.id) : '',
        neutralizeFormula(redactSecrets(entry.title || '')),
        neutralizeFormula(redactSecrets(entry.author || '')),
        entry.reason === 'id_conflict' ? '' : sanitizedPageUrl(entry.platform, entry.id),
        entry.status,
        entry.route || '',
        entry.media?.videoCodec || '',
        entry.media?.audioCodec || '',
        resolution,
        entry.media ? String(entry.media.duration) : entry.duration !== undefined ? String(entry.duration) : '',
        entry.media ? String(entry.media.bytes) : '',
        entry.media?.sha256 || '',
        entry.relativePath ? neutralizeFormula(entry.relativePath) : '',
        entry.relativePath ? '打开文件' : '',
        neutralizeFormula(redactSecrets(entry.reason || entry.error || '')),
        neutralizeFormula(redactSecrets(entry.advice || '')),
        entry.metadata?.canonicalUrl || '',
        neutralizeFormula(redactSecrets(entry.metadata?.desc || '')),
        entry.metadata?.hashtags?.join('、') || '',
        entry.metadata?.publishedAtIso || '',
        entry.metadata?.author.profileUrl || '',
        entry.metadata?.collection?.title || '',
    ];
}

function createIndexWorkbook(entries: Entry[]): XLSX.WorkBook {
    const wb = XLSX.utils.book_new();
    const aoa: string[][] = [INDEX_HEADERS];
    for (let i = 0; i < entries.length; i++) {
        aoa.push(buildIndexRowValues(entries[i], i));
    }

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    for (let i = 0; i < entries.length; i++) {
        const r = i + 1;
        const idAddr = XLSX.utils.encode_cell({ r, c: 4 });
        if (ws[idAddr]) {
            ws[idAddr].t = 's';
        }
        const entry = entries[i];
        if (entry.relativePath) {
            const linkAddr = XLSX.utils.encode_cell({ r, c: 17 });
            if (ws[linkAddr]) {
                ws[linkAddr].l = {
                    Target: entry.relativePath
                        .split('/')
                        .map((seg) => encodeURIComponent(seg))
                        .join('/'),
                };
            }
        }
    }

    ws['!cols'] = [
        { wch: 6 },
        { wch: 8 },
        { wch: 14 },
        { wch: 8 },
        { wch: 24 },
        { wch: 36 },
        { wch: 18 },
        { wch: 42 },
        { wch: 12 },
        { wch: 10 },
        { wch: 10 },
        { wch: 10 },
        { wch: 12 },
        { wch: 10 },
        { wch: 14 },
        { wch: 66 },
        { wch: 40 },
        { wch: 12 },
        { wch: 20 },
        { wch: 30 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, '归档索引');

    const stats = summarizeEntries(entries);
    const summaryRows: (string | number)[][] = [
        ['指标', '数量'],
        ['总行数', stats.totalRows],
        ['新下载成功', stats.downloaded],
        ['已验证复用', stats.reused],
        ['跳过', stats.skipped],
        ['未完成', stats.unfinished],
        ['其中补链成功', stats.refreshed],
        ['唯一作品数', stats.uniqueWorks],
        ['新增文件数', stats.newFiles],
    ];
    const summaryWs = XLSX.utils.aoa_to_sheet(summaryRows);
    summaryWs['!cols'] = [{ wch: 18 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, summaryWs, '汇总');

    return wb;
}

/**
 * Rewrite `manifest.jsonl` from DB entries, write `归档索引.xlsx` (falling back to BOM CSV),
 * write `失败清单.csv`, reread the index and verify every row's sheet, row, ID, size, path, and SHA-256.
 */
export async function reports(
    root: string,
    entries: Entry[],
    opts?: { forceFallback?: boolean },
): Promise<Reports> {
    const sanitized = entries.map(sanitizeEntryForPersist);
    let preservedChildren: Entry[] = [];
    try {
        const prior = await history(root);
        const parentKeys = new Set(sanitized.map(e => e.key.replace(/:image-\d+$/, '')));
        preservedChildren = prior.filter(e => /:image-\d+$/.test(e.key) && parentKeys.has(e.key.replace(/:image-\d+$/, '')));
    } catch { /* a missing or malformed prior report does not block rewriting */ }
    const merged = [...sanitized, ...preservedChildren.filter(child => !sanitized.some(e => e.key === child.key))];

    // 1. Atomically rewrite manifest.jsonl via exclusive random temp file
    const manifestBody = merged.map((e) => JSON.stringify(e)).join('\n') + (merged.length ? '\n' : '');
    await atomicWriteSafeFile(root, MANIFEST_FILE, manifestBody);

    // 2. Write index workbook (fallback to BOM CSV on serialization/write failure, never on security error)
    let indexPath: string;
    let fallback = false;
    try {
        if (opts?.forceFallback) {
            throw new Error('forced_fallback');
        }
        // Check symlink/hardlink safety upfront so security errors propagate instead of falling back
        await resolveSafeReportFile(root, INDEX_XLSX_FILE);
        const wb = createIndexWorkbook(sanitized);
        const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
        indexPath = await atomicWriteSafeFile(root, INDEX_XLSX_FILE, buf);
    } catch (err: any) {
        if (
            err instanceof Error &&
            (err.message === 'symlink_forbidden' ||
                err.message === 'hardlink_forbidden' ||
                err.message === 'path_escape')
        ) {
            throw err;
        }
        fallback = true;
        const lines = [
            INDEX_HEADERS.map(csvCell).join(','),
            ...sanitized.map((e, i) => buildIndexRowValues(e, i).map(csvCell).join(',')),
        ];
        indexPath = await atomicWriteSafeFile(root, INDEX_CSV_FILE, UTF8_BOM + lines.join('\r\n') + '\r\n');
    }

    // 3. Write 失败清单.csv (BOM CSV, formula-safe, exclusive random temp)
    const failureLines = [FAILURE_HEADERS.map(csvCell).join(',')];
    for (let i = 0; i < sanitized.length; i++) {
        const e = sanitized[i];
        if (e.status === 'downloaded' || e.status === 'reused' || e.status === 'skipped') {
            continue;
        }
        const row = [
            String(i + 1),
            e.platform === 'dy' ? '抖音' : '小红书',
            e.sheet,
            String(e.row),
            e.id || '',
            redactSecrets(e.title || ''),
            e.status,
            e.stage || '',
            redactSecrets(e.reason || e.error || ''),
            e.reason === 'id_conflict' ? '' : sanitizedPageUrl(e.platform,e.id),
            redactSecrets(e.advice || ''),
            redactSecrets(e.metadata?.desc || ''),
            e.metadata?.hashtags?.join('、') || '',
            e.metadata?.publishedAtIso || '',
            e.metadata?.author.profileUrl || '',
            e.metadata?.collection?.title || '',
        ];
        failureLines.push(row.map(csvCell).join(','));
    }
    const failuresPath = await atomicWriteSafeFile(
        root,
        FAILURES_CSV_FILE,
        UTF8_BOM + failureLines.join('\r\n') + '\r\n',
    );

    // 4. Reread generated index and verify sheet, row, ID, size, path, status, and SHA-256
    const rereadRows: string[][] = [];
    if (!fallback) {
        const buf = await readFile(indexPath);
        const wb = XLSX.read(buf, { type: 'buffer' });
        const ws = wb.Sheets['归档索引'];
        if (ws) {
            const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: false });
            for (let r = 1; r < aoa.length; r++) {
                rereadRows.push((aoa[r] || []).map((v) => String(v ?? '')));
            }
        }
    } else {
        const text = await readFile(indexPath, 'utf8');
        const parsed = parseCsvRows(text);
        for (let r = 1; r < parsed.length; r++) {
            rereadRows.push(parsed[r]);
        }
    }

    const invalid: number[] = [];
    for (let i = 0; i < sanitized.length; i++) {
        const e = sanitized[i];
        const rowData = rereadRows[i];
        if (!rowData) {
            invalid.push(i);
            continue;
        }
        const readSheet = rowData[2] || '';
        const readRowNum = rowData[3] || '';
        const readId = rowData[4] || '';
        const readStatus = rowData[8] || '';
        const readBytes = rowData[14] || '';
        const readSha = rowData[15] || '';
        const readRel = rowData[16] || '';

        const expectedSheet = neutralizeFormula(e.sheet);
        const expectedRowNum = String(e.row);
        const expectedId = e.id ? neutralizeFormula(e.id) : '';

        if (
            readSheet !== expectedSheet ||
            readRowNum !== expectedRowNum ||
            readId !== expectedId ||
            readStatus !== e.status
        ) {
            invalid.push(i);
            continue;
        }

        if (e.status === 'downloaded' || e.status === 'reused') {
            const expectedBytes = e.media ? String(e.media.bytes) : '';
            const expectedRel = e.relativePath ? neutralizeFormula(e.relativePath) : '';
            const expectedSha = e.media?.sha256 || '';
            if (
                readBytes !== expectedBytes ||
                readRel !== expectedRel ||
                readSha.toLowerCase() !== expectedSha.toLowerCase()
            ) {
                invalid.push(i);
                continue;
            }
            const ok = await reusable(root, e);
            if (!ok) {
                invalid.push(i);
            }
        }
    }

    return {
        index: indexPath,
        failures: failuresPath,
        fallback,
        invalid,
    };
}
