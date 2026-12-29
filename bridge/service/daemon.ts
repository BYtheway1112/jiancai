import path from 'node:path';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import type { Archive, CommentRecord, CommentSyncPayload, Config, DiscoverEntry, Entry, Method, Platform, Row, WorkMetadata } from '../contracts/index.js';
import { dedupeComments, filterComments, parseArchiveIntent, type CommentFilter } from '../comments.js';
import { PORT } from '../contracts/index.js';
import { resolveShortLink, type FetchFn } from '../jobs/network.js';
import { JobScheduler } from '../jobs/scheduler.js';
import {
    BROWSER_RESOURCE,
    computeDedupKey,
    computePauseInfo,
    defaultAdviceForReason,
    JobStore,
    isBatchTaskKind,
    type ExistingWorkMatch,
    type PlatformStates,
    type TaskState,
} from '../jobs/store.js';
import { IpcServer } from './ipc.js';
import {
    BridgeError,
    checkDirWritableAndSpace,
    clearPairing,
    computeSingleTaskDir,
    ensureHomeDir,
    generateSecret,
    getDbPath,
    getHome,
    getLockPath,
    getSocketPath,
    isExistingDir,
    isPathInside,
    loadConfig,
    loadPairing,
    defaultOutputAlias,
    resolveInputPath,
    resolveOutputDir,
    resolveSourceRef,
    isSupportedShortLink,
    savePairing,
    sha256File,
    verifyAuthorizedTaskOutput,
    isAllowedPageUrl,
    VERSION,
    type PairingState,
} from './security.js';
import { ChromeBridgeServer } from './ws.js';
import { sanitizedPageUrl, extractUrlFromText, parsePlatformPageUrl, douyinCollectionCarrierUrl, douyinCollectionUrl, douyinMixIdFromUrl } from '../archive/url.js';
import { ensureSafeRoot } from '../archive/index.js';
import {
    ensureAuthorizedDirectory,
    inspectCommentLinks,
    loadRules,
    manifestId,
    parseRuleTemplate,
    renderArchiveRule,
    renderObsidianMarkdown,
    resolveCollisionPath,
    safeStem,
    saveRules,
    sanitizeSegment,
    validateRuleName,
    type ArchiveRule,
} from '../advanced.js';

const PERMANENT_FAILURES = new Set<string>([
    'deleted',
    'private',
    'id_conflict',
    'platform_mismatch',
    'no_video',
    'unsupported',
    'need_source',
]);

const DEFAULT_MIN_FREE_BYTES = 50 * 1024 * 1024;
const LOCK_FRESH_GUARD_MS = 5_000;

/**
 * Recover a browser page from the persisted work identity without retaining
 * signed query parameters or direct media URLs in the database.
 */
export function recoverablePageForEntry(platform: Platform, id?: string): string | undefined {
    const page = sanitizedPageUrl(platform, id);
    return page || undefined;
}

export function shouldRetryRecoveredSource(
    status: Entry['status'],
    reason: string | undefined,
    filter: 'unfinished' | 'unverified' | 'failed' | undefined,
): boolean {
    return status === 'failed' && reason === 'need_source' && (filter === 'unfinished' || filter === 'failed');
}

export type DaemonOptions = {
    home?: string;
    port?: number;
    archive?: Archive;
    fetchFn?: FetchFn;
    resolveTimeoutMs?: number;
    fetchTimeoutMs?: number;
    fetchIdleTimeoutMs?: number;
    heartbeatTimeoutMs?: number;
    backoffBaseMs?: number;
    minFreeBytes?: number;
    maxRefreshRounds?: number;
    consecutiveDenialPauseThreshold?: number;
    revisionBatchInterval?: number;
    leaseTtlMs?: number;
    onAfterCommit?: (taskId: string, idx: number, relativePath: string) => void | Promise<void>;
};

export type DaemonHandle = {
    home: string;
    socketPath: string;
    wsPort: number;
    store: JobStore;
    chrome: ChromeBridgeServer;
    scheduler: JobScheduler;
    stop: () => Promise<void>;
    waitStopped: Promise<void>;
};

async function loadDefaultArchive(): Promise<Archive> {
    const modulePath = '../archive/index.js';
    let mod: Record<string, unknown>;
    try {
        mod = await import(modulePath) as Record<string, unknown>;
    } catch {
        throw new BridgeError('archive_unavailable', 'Archive module (bridge/archive/index.js) is not installed');
    }
    const required: Array<keyof Archive> = [
        'readRows',
        'parseSource',
        'tools',
        'verify',
        'directory',
        'commit',
        'reusable',
        'history',
        'append',
        'reports',
    ];
    for (const fn of required) {
        if (typeof mod[fn] !== 'function') {
            throw new BridgeError('archive_invalid', `Archive module is missing required export "${fn}"`);
        }
    }
    return mod as unknown as Archive;
}

function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err: unknown) {
        return (err as NodeJS.ErrnoException)?.code === 'EPERM';
    }
}

/**
 * Atomic single-instance lock using pre-populated temp file + hard link (`fsp.link`),
 * ensuring lockPath never exists in a half-written state and preventing concurrent starts
 * from deleting a freshly created lock file.
 */
async function acquireLock(lockPath: string): Promise<void> {
    const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n';
    const tmpLock = `${lockPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fsp.writeFile(tmpLock, payload, { mode: 0o600 });

    try {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                await fsp.link(tmpLock, lockPath);
                return;
            } catch (err: unknown) {
                if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;

                let st;
                try {
                    st = await fsp.lstat(lockPath);
                } catch {
                    continue;
                }

                let raw = '';
                try {
                    raw = await fsp.readFile(lockPath, 'utf8');
                } catch {
                    // File disappeared or unreadable; retry link once
                    continue;
                }

                let parsedPid: number | undefined;
                try {
                    const parsed = JSON.parse(raw) as { pid?: number };
                    if (typeof parsed.pid === 'number') parsedPid = parsed.pid;
                } catch {
                    // If lock file was just modified recently, assume another starter is actively writing it!
                    if (Date.now() - st.mtimeMs < LOCK_FRESH_GUARD_MS) {
                        throw new BridgeError('already_running', 'Another jiancai service instance is starting');
                    }
                }

                if (parsedPid !== undefined && isProcessAlive(parsedPid)) {
                    throw new BridgeError('already_running', `jiancai service is already running (pid ${parsedPid})`);
                }
                if (parsedPid === undefined && Date.now() - st.mtimeMs < LOCK_FRESH_GUARD_MS) {
                    throw new BridgeError('already_running', 'Another jiancai service instance is starting');
                }

                // Confirmed stale lock from a dead process; verify inode unchanged before unlinking
                try {
                    const st2 = await fsp.lstat(lockPath);
                    if (st2.ino === st.ino && st2.dev === st.dev) {
                        await fsp.unlink(lockPath);
                    }
                } catch {
                    // Already removed by another starter
                }
            }
        }
        throw new BridgeError('already_running', 'Failed to acquire single-instance service lock');
    } finally {
        await fsp.unlink(tmpLock).catch(() => {});
    }
}

function normalizeSelection(sheets?: string[], rows?: number[]): { sheets?: string[]; rows?: number[] } | undefined {
    const out: { sheets?: string[]; rows?: number[] } = {};
    if (sheets?.length && new Set(sheets).size === 1) out.sheets = [sheets[0]];
    if (rows?.length) out.rows = [...new Set(rows)].sort((a, b) => a - b);
    return out.sheets || out.rows ? out : undefined;
}

function csvCell(value: unknown): string {
    const text = value === undefined || value === null ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function commentCsv(result: {comments: Array<Record<string, unknown>>}): string {
    const headers = ['评论ID', '作品ID', '评论内容', '用户ID', '用户名称', '评论时间', '点赞数', '回复数', '一级评论ID', 'IP地址'];
    const rows = [headers, ...result.comments.map(comment => [
        comment.id,
        comment.workId,
        comment.text,
        comment.authorId,
        comment.authorName,
        comment.createdAt ? new Date(Number(comment.createdAt)).toISOString() : '',
        comment.likes,
        comment.replyCount,
        comment.parentId,
        comment.ip,
    ])];
    return rows.map(row => row.map(csvCell).join(',')).join('\n') + '\n';
}

type CommentArchivePayload = {
    platform: string;
    workId: string;
    page?: string;
    title: string;
    author: string;
    comments: Array<Record<string, unknown>>;
    truncated: boolean;
    extractedAt?: string;
    pages?: number;
    fetchedCount?: number;
    hasMore?: boolean;
    partial?: boolean;
    partialReason?: string;
    duplicatesRemoved?: number;
    [key: string]: unknown;
};

export async function writeCommentFiles(commentDir: string, stem: string, payload: CommentArchivePayload): Promise<{json: string; csv: string}> {
    const jsonPath = path.join(commentDir, `${stem}.json`);
    const csvPath = path.join(commentDir, `${stem}.csv`);
    await fsp.writeFile(jsonPath, JSON.stringify(payload, null, 2) + '\n', {mode: 0o600});
    await fsp.writeFile(csvPath, commentCsv(payload), {mode: 0o600});
    return {json: jsonPath, csv: csvPath};
}

async function writeMetadataSnapshot(commentDir: string, stem: string, payload: CommentArchivePayload, files: {json: string; csv: string}): Promise<string> {
    const metadataPath = path.join(commentDir, `${stem}-元数据.json`);
    const metadata = {
        platform: payload.platform,
        workId: payload.workId,
        page: payload.page,
        title: payload.title,
        author: payload.author,
        extractedAt: payload.extractedAt,
        commentCount: payload.comments.length,
        rootCommentCount: payload.comments.filter(comment => !comment.parentId).length,
        replyCount: payload.comments.filter(comment => Boolean(comment.parentId)).length,
        truncated: payload.truncated,
        partial: payload.partial ?? false,
        partialReason: payload.partialReason,
        pages: payload.pages,
        hasMore: payload.hasMore,
        sourceFiles: files,
    };
    await fsp.writeFile(metadataPath, JSON.stringify(metadata, null, 2) + '\n', {mode: 0o600});
    return metadataPath;
}

async function resolveCommentInputPath(input: string, config: Config): Promise<string> {
    if (!input || input.includes('\0')) throw new BridgeError('invalid_input', 'Comment input path is required');
    const roots = [...config.inputs, ...Object.values(config.outputs)];
    const canonicalRoots: string[] = [];
    for (const root of roots) {
        try { canonicalRoots.push(await fsp.realpath(root)); } catch { /* ignore missing configured roots */ }
    }
    if (!canonicalRoots.length) throw new BridgeError('unauthorized_input', 'No authorized comment input root is available');
    const candidate = path.isAbsolute(input) ? path.resolve(input) : path.resolve(canonicalRoots[0], input);
    let realCandidate: string;
    try { realCandidate = await fsp.realpath(candidate); }
    catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') throw new BridgeError('input_not_found', 'Comment input file does not exist');
        throw new BridgeError('input_unreadable', 'Unable to access comment input file');
    }
    if (!canonicalRoots.some(root => isPathInside(root, realCandidate))) {
        throw new BridgeError('unauthorized_input', 'Comment input path is outside authorized input and output roots');
    }
    const st = await fsp.stat(realCandidate);
    if (!st.isFile() || path.extname(realCandidate).toLowerCase() !== '.json') {
        throw new BridgeError('invalid_input', 'Comment input must be a JSON file');
    }
    return realCandidate;
}

function parseSourceStrict(archive: Archive, rawSource: string, expectedId?: string): Row {
    let row: Row;
    try {
        row = archive.parseSource(rawSource, expectedId);
    } catch (err: unknown) {
        if (err instanceof BridgeError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        const code = /^[a-z0-9_]{2,40}$/.test(msg) ? msg : 'invalid_source';
        throw new BridgeError(code, defaultAdviceForReason(code));
    }
    if (row.error) {
        throw new BridgeError(row.error, defaultAdviceForReason(row.error));
    }
    return row;
}

async function parseSourceWithShortLink(
    archive: Archive,
    rawSource: string,
    expectedId: string | undefined,
    fetchFn: FetchFn | undefined,
): Promise<Row> {
    let row = parseSourceStrict(archive, rawSource, expectedId);
    if (row.page && isSupportedShortLink(row.page, row.platform)) {
        const resolved = await resolveShortLink(row.page, row.platform, row.id ?? expectedId, {fetchFn});
        const original = row;
        const canonical = parseSourceStrict(archive, resolved.page, expectedId);
        row = {
            ...canonical,
            title: original.title || canonical.title,
            author: original.author || canonical.author,
            ...(original.duration !== undefined ? {duration: original.duration} : {}),
            ...(original.hasAudio !== undefined ? {hasAudio: original.hasAudio} : {}),
        };
    }
    return row;
}

function isReusableWorkKey(entry: { id?: string; key: string }): boolean {
    if (!entry.id) return false;
    return entry.key.startsWith('douyin:') || entry.key.startsWith('xiaohongshu:');
}

export async function createDaemon(options: DaemonOptions = {}): Promise<DaemonHandle> {
    const home = getHome(options.home);
    await ensureHomeDir(home);

    const lockPath = getLockPath(home);
    const socketPath = getSocketPath(home);
    const dbPath = getDbPath(home);

    await acquireLock(lockPath);

    let store: JobStore | null = null;
    let chrome: ChromeBridgeServer | null = null;
    let ipc: IpcServer | null = null;
    let cachedArchive: Archive | null = options.archive ?? null;
    let pairing: PairingState | undefined = await loadPairing(home);
    let stopped = false;
    let resolveStopped!: () => void;
    const waitStopped = new Promise<void>(resolve => {
        resolveStopped = resolve;
    });

    let submitChain: Promise<void> = Promise.resolve();
    const withSubmitLock = async <T>(fn: () => Promise<T>): Promise<T> => {
        let release!: () => void;
        const next = new Promise<void>(r => { release = r; });
        const prev = submitChain;
        submitChain = prev.then(() => next);
        await prev;
        try {
            return await fn();
        } finally {
            release();
        }
    };

    const getArchive = async (): Promise<Archive> => {
        if (!cachedArchive) {
            cachedArchive = await loadDefaultArchive();
        }
        return cachedArchive;
    };

    const getConfig = async (): Promise<Config> => loadConfig(home);

        const selectBatchOutputDir = (alias: string, aliasRoot: string, dedupKey: string): string => {
            const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
            const safeAlias = sanitizeSegment(alias || 'default') || 'default';
            const slug = `批次-${stamp}-${safeAlias}-${dedupKey.slice(0, 8)}`;
            return path.join(aliasRoot, slug);
        };

        type DirectBrowserKind = 'extract_comments' | 'resume_comments' | 'discover_archive_manifest' | 'inspect_work' | 'sync_comments_feishu';
        let directBrowserRequest: {
            requestId: string;
            holderKind: DirectBrowserKind;
            holderTaskId: string;
            agentId?: string;
            owner?: string;
            acquiredAt: string;
            expiresAt: string;
        } | null = null;

        const withDirectBrowserLease = async <T>(params: {
            holderKind: DirectBrowserKind;
            holderTaskId: string;
            agentId?: string;
            owner?: string;
        }, fn: () => Promise<T>): Promise<T> => {
            const ownerId = `direct-${crypto.randomUUID()}`;
            const ttlMs = options.leaseTtlMs ?? 90_000;
            const attempt = store!.acquireLease({
                resource: BROWSER_RESOURCE,
                ownerId,
                taskId: params.holderTaskId,
                agentId: params.agentId,
                owner: params.owner,
                holderKind: params.holderKind,
                ttlMs,
            });
            if (!attempt.acquired) {
                throw new BridgeError('browser_lease_busy', '浏览器资源正在被其他任务或直连请求占用，请稍后重试', {
                    holderKind: attempt.lease.holderKind ?? 'scheduler',
                    holderTaskId: attempt.lease.taskId,
                    ...(attempt.lease.agentId ? {agentId: attempt.lease.agentId} : {}),
                    ...(attempt.lease.owner ? {owner: attempt.lease.owner} : {}),
                    expiresAt: attempt.lease.expiresAt,
                });
            }
            directBrowserRequest = {
                requestId: ownerId,
                holderKind: params.holderKind,
                holderTaskId: params.holderTaskId,
                ...(params.agentId ? {agentId: params.agentId} : {}),
                ...(params.owner ? {owner: params.owner} : {}),
                acquiredAt: attempt.lease.acquiredAt,
                expiresAt: attempt.lease.expiresAt,
            };
            const renewTimer = setInterval(() => {
                store!.renewLease(BROWSER_RESOURCE, ownerId, ttlMs);
                const current = store!.getLease(BROWSER_RESOURCE);
                if (directBrowserRequest?.requestId === ownerId && current) directBrowserRequest.expiresAt = current.expiresAt;
            }, Math.max(1_000, Math.floor(ttlMs / 3)));
            renewTimer.unref?.();
            try {
                return await fn();
            } finally {
                clearInterval(renewTimer);
                store!.releaseLease(BROWSER_RESOURCE, ownerId);
                if (directBrowserRequest?.requestId === ownerId) directBrowserRequest = null;
            }
        };

    try {
        const initialConfig = await getConfig();
        const requestedPort = options.port ?? initialConfig.port ?? PORT;

        store = await JobStore.open(dbPath);
        chrome = new ChromeBridgeServer({
            port: requestedPort,
            getPairing: () => pairing,
            onPinExtension: async (extensionId: string) => {
                if (!pairing) throw new BridgeError('unpaired', 'Not paired');
                pairing = { ...pairing, extensionId };
                await savePairing(home, pairing);
            },
            resolveTimeoutMs: options.resolveTimeoutMs,
            fetchTimeoutMs: options.fetchTimeoutMs,
            fetchIdleTimeoutMs: options.fetchIdleTimeoutMs,
            heartbeatTimeoutMs: options.heartbeatTimeoutMs,
            minFreeBytes: options.minFreeBytes,
        });

        const wsPort = await chrome.listen();

        // Clear any stale browser leases from prior daemon runs and reconcile WS diagnostics.
        store.clearLeasesOnStartup();
        store.reconcileWsDiagnosticsOnStartup();

        chrome.on('connected', (info: { extensionId: string; version: string; connectedAt?: string }) => {
            store?.recordWsConnected(info);
        });
        chrome.on('disconnected', (info?: { reason?: string; disconnectedAt?: string }) => {
            store?.recordWsDisconnected({
                reason: info?.reason ?? 'disconnected',
                disconnectedAt: info?.disconnectedAt,
            });
        });

        const scheduler = new JobScheduler({
            store,
            chrome,
            getArchive,
            getConfig,
            fetchFn: options.fetchFn,
            backoffBaseMs: options.backoffBaseMs,
            minFreeBytes: options.minFreeBytes,
            maxRefreshRounds: options.maxRefreshRounds,
            consecutiveDenialPauseThreshold: options.consecutiveDenialPauseThreshold,
            revisionBatchInterval: options.revisionBatchInterval,
            leaseTtlMs: options.leaseTtlMs,
            onAfterCommit: options.onAfterCommit,
        });

        // Startup reconciliation (pending commits, interrupted tasks, and active rate-limit timers)
        const hasPendingOrActive = store.listPendingCommits().length > 0 || store.listTasksByStates(['running', 'queued']).length > 0;
        if (hasPendingOrActive) {
            try {
                await scheduler.reconcileOnStartup();
            } catch {
                store.markRunningTasksInterruptedOnStartup();
                scheduler.rescheduleRateLimitTimers();
            }
        } else {
            scheduler.rescheduleRateLimitTimers();
        }

        const runPreflight = async (
            rows: Row[],
            outputDir: string,
            config: Config,
            archive: Archive,
        ) => {
            const tools = await archive.tools(config);
            const space = await checkDirWritableAndSpace(outputDir);

            // NEVER call archive.history() when outputDir does not exist (archive.history may mkdir on missing path!).
            let historyEntries: Entry[] = [];
            if (await isExistingDir(outputDir)) {
                try {
                    historyEntries = await archive.history(outputDir);
                } catch {
                    historyEntries = [];
                }
            }

            const histByKey = new Map<string, Entry[]>();
            for (const h of historyEntries) {
                if (!isReusableWorkKey(h)) continue;
                const list = histByKey.get(h.key) ?? [];
                list.push(h);
                histByKey.set(h.key, list);
            }

            const reusableCache = new Map<string, boolean>();
            let reusableCandidates = 0;
            let missingSource = 0;
            let conflicts = 0;
            const uniqueKeys = new Set<string>();
            const platformCounts = { xhs: 0, dy: 0 };

            for (const r of rows) {
                uniqueKeys.add(r.key);
                platformCounts[r.platform] += 1;
                if (r.error && r.error !== 'need_source') {
                    conflicts += 1;
                    continue;
                }
                if (!r.direct && !r.page) missingSource += 1;
                if (isReusableWorkKey(r)) {
                    const cands = histByKey.get(r.key);
                    if (cands?.length) {
                        let ok = reusableCache.get(r.key);
                        if (ok === undefined) {
                            ok = false;
                            for (const c of cands) {
                                if (await archive.reusable(outputDir, c)) {
                                    ok = true;
                                    break;
                                }
                            }
                            reusableCache.set(r.key, ok);
                        }
                        if (ok) reusableCandidates += 1;
                    }
                }
            }

            const minFree = options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
            const warnings: string[] = [];
            const blockers: string[] = [];

            if (rows.length === 0) blockers.push('未找到所选视频行，请核对表名、表头和行号');
            if (!space.writable) {
                blockers.push('输出目录不可写，请检查目录权限或配置有效的输出别名');
            }
            if (space.freeBytes !== null && space.freeBytes < minFree) {
                blockers.push(`可用磁盘空间不足（剩余 ${Math.floor(space.freeBytes / (1024 * 1024))} MiB），请清理磁盘后再试`);
            }
            if (!tools.ffmpeg || !tools.ffprobe) {
                warnings.push('缺少 ffmpeg/ffprobe，成片将被标记为 unverified；请在 config.json 或 PATH 中配置');
            }
            if (!chrome!.connected) {
                warnings.push(pairing
                    ? 'Chrome 扩展当前离线；可先执行直链和已有文件校验，需补链行将自动等待重连'
                    : 'Chrome 扩展尚未配对；可先执行直链和已有文件校验，需要补链时请先执行 pair');
            }

            return {
                totalRows: rows.length,
                uniqueWorks: uniqueKeys.size,
                platforms: platformCounts,
                reusableCandidates,
                missingSource,
                conflicts,
                estimatedBytes: null as number | null,
                storage: {
                    writable: space.writable,
                    freeBytes: space.freeBytes,
                },
                tools,
                chrome: pairing ? (chrome!.connected ? 'connected' : 'offline') : 'unpaired',
                warnings,
                blockers,
            };
        };

        const reloadTaskSourcesAndVerifyExisting = async (
            taskId: string,
            config: Config,
            archive: Archive,
        ): Promise<{ missingSource: boolean; recoveredSource: boolean }> => {
            const task = store!.getTask(taskId);
            if (!task) throw new BridgeError('task_not_found', `Task "${taskId}" does not exist`);

            // Verify authorized output alias still points to the same real directory!
            await verifyAuthorizedTaskOutput(task.outputAlias, task.outputDir, task.kind, config);

            await scheduler.reconcileTask(taskId);

            let missingSource = false;
            let recoveredSource = false;
            if (task.kind === 'archive_excel') {
                if (!task.inputPath || !task.inputSha256) {
                    throw new BridgeError('need_source', 'Task is missing original input file metadata');
                }
                const authorizedInput = await resolveInputPath(task.inputPath, config, { requireXlsx: true });
                let currentSha: string;
                try {
                    currentSha = await sha256File(authorizedInput);
                } catch {
                    throw new BridgeError('input_not_found', 'Original input file is no longer accessible');
                }
                if (currentSha !== task.inputSha256) {
                    throw new BridgeError(
                        'input_changed',
                        '输入文件指纹已变化，禁止按旧行号续跑，请新建输出别名重新提交',
                    );
                }
                const rows = await archive.readRows(authorizedInput, task.selection);
                if (await sha256File(authorizedInput) !== currentSha) throw new BridgeError('input_changed','工作簿在读取时已变化');
                scheduler.setTransientSources(taskId, rows);
            } else if (task.kind === 'archive_manifest') {
                if (!task.inputPath || !task.inputSha256) {
                    throw new BridgeError('need_source', 'Task is missing original archive manifest metadata');
                }
                const authorizedManifest = await resolveCommentInputPath(task.inputPath, config);
                const currentSha = await sha256File(authorizedManifest);
                if (currentSha !== task.inputSha256) throw new BridgeError('input_changed', '归档清单指纹已变化，禁止按旧索引续跑');
                const built = await readManifestRows(authorizedManifest, config, archive, task.selection?.rows);
                scheduler.setTransientSources(taskId, built.rows);
            } else if (task.kind === 'download_video' || task.kind === 'download_media') {
                if (!scheduler.hasTransientSources(taskId)) {
                    if (task.sourceRef) {
                        const raw = resolveSourceRef(task.sourceRef, config);
                        const existingItem = store!.getItem(taskId, 0);
                        const row = parseSourceStrict(archive, raw, existingItem?.entry.id);
                        scheduler.setTransientSources(taskId, [row]);
                        recoveredSource = true;
                    } else {
                        const existingItem = store!.getItem(taskId, 0);
                        // Douyin IDs are self-contained page URLs. Xiaohongshu may
                        // require xsec_token, so keep requiring a registered source
                        // or a fresh URL for that platform instead of guessing.
                        const recoveredPage = existingItem?.entry.platform === 'dy'
                            ? recoverablePageForEntry('dy', existingItem.entry.id)
                            : undefined;
                        if (recoveredPage && existingItem) {
                            const row = parseSourceStrict(archive, recoveredPage, existingItem.entry.id);
                            scheduler.setTransientSources(taskId, [row]);
                            recoveredSource = true;
                        } else {
                            missingSource = true;
                        }
                    }
                }
            }

            // Re-verify already succeeded items before resuming/retrying (never delete missing/tampered files!)
            const items = store!.getItems(taskId);
            for (const item of items) {
                if (item.entry.status === 'downloaded' || item.entry.status === 'reused') {
                    const ok = await archive.reusable(task.outputDir, item.entry);
                    if (!ok) {
                        store!.updateItem(taskId, item.idx, {
                            status: 'pending',
                            relativePath: null,
                            media: null,
                            route: null,
                            reason: null,
                            stage: null,
                            advice: null,
                            rounds: 0,
                        });
                    }
                }
            }

            const remaining = store!.getItems(taskId).some(i => !['downloaded','reused','skipped'].includes(i.entry.status));
            return { missingSource: missingSource && remaining, recoveredSource };
        };

        const computePreservedPlatformStatesOnResume = (
            taskId: string,
            currentStates: PlatformStates,
        ): { nextStates: PlatformStates; activeRateLimitedPlatforms: Set<Platform> } => {
            const now = Date.now();
            const nextStates: PlatformStates = {};
            const activeRateLimitedPlatforms = new Set<Platform>();

            for (const p of Object.keys(currentStates) as Platform[]) {
                const ps = currentStates[p];
                if (ps?.state === 'paused' && ps.reason === 'rate_limit' && ps.resumeAfterMs && ps.resumeAfterMs > now) {
                    // MUST obey 429 Retry-After even on manual resume/retry — never truncate cooldown!
                    nextStates[p] = ps;
                    activeRateLimitedPlatforms.add(p);
                    scheduler.scheduleRateLimitWake(taskId, p, ps.resumeAfterMs);
                } else {
                    nextStates[p] = { state: 'idle', consecutiveDenials: 0 };
                }
            }
            return { nextStates, activeRateLimitedPlatforms };
        };

        const findValidExistingWork = async (
            platform: Platform,
            workId: string,
            archive: Archive,
            excludeTaskId?: string,
            allowSilent = false,
        ): Promise<ExistingWorkMatch | undefined> => {
            const candidates = store!.findExistingWorkCandidates(platform, workId, excludeTaskId);
            for (const cand of candidates) {
                if (!allowSilent && cand.item.entry.audioStatus === 'silent_allowed') continue;
                const st = cand.item.entry.status;
                if (st === 'downloaded' || st === 'reused') {
                    if (!(await archive.reusable(cand.task.outputDir, cand.item.entry))) {
                        continue;
                    }
                }
                return cand;
            }
            return undefined;
        };

        const formatExistingItem = (match: ExistingWorkMatch) => ({
            taskId: match.task.taskId,
            idx: match.item.idx,
            platform: match.item.entry.platform,
            ...(match.item.entry.id ? { id: match.item.entry.id } : {}),
            key: match.item.entry.key,
            status: match.item.entry.status,
            ...(match.item.entry.relativePath ? { relativePath: match.item.entry.relativePath } : {}),
        });

        const resolveManifestPath = async (manifestIdOrPath: string, config: Config): Promise<string> => {
            const raw = manifestIdOrPath.trim();
            if (!raw) throw new BridgeError('invalid_input', 'manifestId is required');
            const candidates = raw.toLowerCase().endsWith('.json') || raw.includes('/') || raw.includes(path.sep)
                ? [raw]
                : Object.values(config.outputs).map(root => path.join(root, '归档清单', `${raw}.json`));
            for (const candidate of candidates) {
                try {
                    return await resolveCommentInputPath(candidate, config);
                } catch {
                    // Try the next authorized output root.
                }
            }
            throw new BridgeError('input_not_found', '归档清单不存在或不在授权输出目录内');
        };

        const readManifestRows = async (manifestPath: string, config: Config, archive: Archive, selectedIndices?: number[]): Promise<{
            rows: Row[];
            imageRows: Row[];
            skippedExisting: number;
            totalEntries: number;
            selectedEntries: number;
            skippedNonVideo: number;
            duplicateItems: number;
            parseErrors: number;
        }> => {
            let parsed: any;
            try { parsed = JSON.parse(await fsp.readFile(manifestPath, 'utf8')); }
            catch { throw new BridgeError('invalid_input', '归档清单 JSON 无法读取'); }
            if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
                throw new BridgeError('invalid_input', '归档清单格式无效');
            }
            const requested = selectedIndices?.length ? new Set(selectedIndices) : undefined;
            const selected = parsed.entries.filter((entry: any) => requested ? requested.has(Number(entry.index)) : true);
            let skippedNonVideo = 0;
            let duplicateItems = 0;
            let parseErrors = 0;
            let skippedExisting = 0;
            const seen = new Set<string>();
            const rows: Row[] = [];
            const imageRows: Row[] = [];
            for (const entry of selected) {
                if (entry.status === 'skipped_existing') { skippedExisting += 1; continue; }
                const type = entry.contentType === 'image' ? 'image' : 'video';
                if (type !== 'video') {
                    const source = typeof entry.page === 'string' && entry.page ? entry.page : entry.url;
                    if (typeof source !== 'string' || !source) { skippedNonVideo += 1; continue; }
                    try {
                        const parsedRow = await parseSourceWithShortLink(archive, source, typeof entry.id === 'string' ? entry.id : undefined, options.fetchFn);
                        imageRows.push({...parsedRow, sheet: '归档清单', row: Number(entry.index), title: String(entry.title || parsedRow.title || ''), author: String(entry.author || parsedRow.author || ''), mediaType: 'image_gallery', ...(Array.isArray(entry.imageUrls) ? {mediaUrls: entry.imageUrls.map(String)} : {}), ...(entry.metadata && typeof entry.metadata === 'object' ? {metadata: entry.metadata} : {})});
                    } catch { skippedNonVideo += 1; }
                    continue;
                }
                const source = typeof entry.page === 'string' && entry.page ? entry.page : entry.url;
                if (typeof source !== 'string' || !source) {
                    parseErrors += 1;
                    rows.push({platform: entry.platform === 'xhs' ? 'xhs' : 'dy', sheet: '归档清单', row: Number(entry.index), key: `manifest:${entry.index}`, title: String(entry.title || ''), author: String(entry.author || ''), error: 'invalid_source'});
                    continue;
                }
                try {
                    const parsedRow = await parseSourceWithShortLink(archive, source, typeof entry.id === 'string' ? entry.id : undefined, options.fetchFn);
                    const row: Row = {
                        ...parsedRow,
                        sheet: '归档清单',
                        row: Number(entry.index),
                        title: String(entry.title || parsedRow.title || ''),
                        author: String(entry.author || parsedRow.author || ''),
                        ...(entry.metadata && typeof entry.metadata === 'object' ? {metadata: entry.metadata} : {}),
                    };
                    if (seen.has(row.key)) {
                        duplicateItems += 1;
                        continue;
                    }
                    seen.add(row.key);
                    rows.push(row);
                } catch (err: unknown) {
                    parseErrors += 1;
                    const platform: Platform = entry.platform === 'xhs' ? 'xhs' : 'dy';
                    rows.push({platform, sheet: '归档清单', row: Number(entry.index), key: `manifest:${entry.index}`, title: String(entry.title || ''), author: String(entry.author || ''), error: err instanceof BridgeError ? err.code : 'invalid_source'});
                }
            }
            return {rows, imageRows, skippedExisting, totalEntries: parsed.entries.length, selectedEntries: selected.length, skippedNonVideo, duplicateItems, parseErrors};
        };

        const extractComments = async (args: Record<string, unknown>, resume: boolean): Promise<unknown> => {
            const rawUrl = String(args.url);
            const expectedId = typeof args.expectedId === 'string' ? args.expectedId : undefined;
            const limit = typeof args.limit === 'number' ? args.limit : 1000;
            const agentId = typeof args.agentId === 'string' ? args.agentId : undefined;
            const owner = typeof args.owner === 'string' ? args.owner : undefined;
            const config = await getConfig();
            const outputAlias = typeof args.output === 'string' ? args.output : defaultOutputAlias(config, 'single');
            const archive = await getArchive();
            let row = parseSourceStrict(archive, rawUrl, expectedId);
            if (row.page && isSupportedShortLink(row.page, row.platform)) {
                const resolved = await resolveShortLink(row.page, row.platform, row.id ?? expectedId, {fetchFn: options.fetchFn});
                const original = row;
                const canonical = parseSourceStrict(archive, resolved.page, expectedId);
                row = {...canonical, title: original.title || canonical.title, author: original.author || canonical.author};
            }
            if (!row.id || !row.page) throw new BridgeError('unsupported', '评论提取需要包含作品 ID 的平台作品链接');

            const {alias, dir} = await resolveOutputDir(outputAlias, config, {create: true});
            const safeRoot = await ensureSafeRoot(dir);
            const commentDir = await ensureSafeRoot(path.join(safeRoot, '评论区'));
            const stem = `${row.platform === 'xhs' ? '小红书' : '抖音'}-${row.id}-评论`;
            let previous: CommentArchivePayload | undefined;
            if (resume) {
                try {
                    previous = JSON.parse(await fsp.readFile(path.join(commentDir, `${stem}.json`), 'utf8')) as CommentArchivePayload;
                    if (previous.workId !== row.id || !Array.isArray(previous.comments)) previous = undefined;
                } catch {
                    previous = undefined;
                }
            }

            const explicitIncludeReplies = typeof args.includeReplies === 'boolean' ? args.includeReplies : undefined;
            const includeReplies = explicitIncludeReplies ?? (resume && typeof previous?.includeReplies === 'boolean' ? previous.includeReplies : false);

            const taskId = `comment-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
            const result = await withDirectBrowserLease({
                holderKind: resume ? 'resume_comments' : 'extract_comments',
                holderTaskId: taskId,
                agentId,
                owner,
            }, () => chrome!.extractComments({taskId, platform: row.platform, expectedId: row.id!, page: row.page!, limit, includeReplies}));
            const fresh = dedupeComments(result.comments);
            const merged = previous
                ? dedupeComments([...(previous.comments as CommentRecord[]), ...fresh.comments])
                : fresh;
            const payload: CommentArchivePayload = {
                platform: row.platform,
                workId: row.id,
                page: row.page,
                title: result.title || previous?.title || row.title,
                author: result.author || previous?.author || row.author,
                comments: merged.comments,
                truncated: result.truncated,
                extractedAt: new Date().toISOString(),
                ...(result.pages !== undefined ? {pages: (previous?.pages || 0) + result.pages} : {}),
                fetchedCount: Math.max(previous?.fetchedCount || 0, result.fetchedCount || 0, merged.comments.length),
                ...(result.hasMore !== undefined ? {hasMore: result.hasMore} : {}),
                ...(result.partial !== undefined ? {partial: result.partial} : {}),
                ...(result.partialReason ? {partialReason: result.partialReason} : {}),
                duplicatesRemoved: (previous?.duplicatesRemoved || 0) + fresh.duplicatesRemoved + merged.duplicatesRemoved,
                includeReplies,
                ...(agentId ? {agentId} : {}),
                ...(owner ? {owner} : {}),
            };
            const files = await writeCommentFiles(commentDir, stem, payload);
            const metadataFile = await writeMetadataSnapshot(commentDir, stem, payload, files);
            return {
                platform: row.platform,
                workId: row.id,
                title: payload.title,
                author: payload.author,
                count: payload.comments.length,
                fetchedCount: payload.fetchedCount,
                truncated: payload.truncated,
                ...(payload.pages !== undefined ? {pages: payload.pages} : {}),
                ...(payload.hasMore !== undefined ? {hasMore: payload.hasMore} : {}),
                ...(payload.partial !== undefined ? {partial: payload.partial} : {}),
                ...(payload.partialReason ? {partialReason: payload.partialReason} : {}),
                duplicatesRemoved: payload.duplicatesRemoved,
                includeReplies,
                resumed: resume,
                ...(previous ? {previousCount: previous.comments.length} : {}),
                outputAlias: alias,
                outputDir: commentDir,
                files,
                metadataFile,
            };
        };

        const discoverArchiveManifest = async (args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
            const raw = String(args.fromWorkUrl || args.url || '');
            const url = extractUrlFromText(raw) || raw;
            const work = parsePlatformPageUrl(url);
            if (args.fromWorkUrl && !work) throw new BridgeError('unsupported', 'fromWorkUrl 必须是作品链接或分享口令');
            const row = work ? await parseSourceWithShortLink(await getArchive(), raw, undefined, options.fetchFn) : undefined;
            if (row && (!row.id || !row.page)) throw new BridgeError('unsupported', '无法识别作品链接');
            const platform: Platform = row?.platform ?? (isAllowedPageUrl(url, 'xhs') ? 'xhs' : 'dy');
            const requestedMixId = typeof args.mixId === 'string' ? args.mixId
                : typeof args.collectionId === 'string' ? args.collectionId
                    : douyinMixIdFromUrl(url);
            const directCollection = !row && platform === 'dy' && Boolean(requestedMixId);
            const wantsCollection = args.scope === 'collection' || (!args.scope && (args.kind === 'collection' || args.kind === 'series' || directCollection));
            const kind = wantsCollection ? (args.kind === 'series' ? 'series' : 'collection')
                : 'creator';
            const requireList = (page: string) => {
                if (isAllowedPageUrl(page, platform)) {
                    const target = new URL(page);
                    const valid = kind === 'creator'
                        ? platform === 'xhs' ? /^\/user\/profile\/[\da-f]{24}\/?$/i.test(target.pathname)
                            : /^\/user\/MS4w[\w-]+\/?$/.test(target.pathname) && !target.searchParams.has('modal_id')
                        : platform === 'dy' && (
                            /^\/user\/MS4w[\w-]+\/?$/.test(target.pathname) && !target.searchParams.has('modal_id') ||
                            /^\/(?:collection|mix(?:\/detail)?|series)\/[A-Za-z0-9_-]+\/?$/i.test(target.pathname)
                        );
                    if (valid) return page;
                }
                throw new BridgeError('invalid_page', '需要有效的作者主页、合集或系列 URL');
            };
            const config = await getConfig();
            const outputAlias = typeof args.output === 'string' ? args.output : defaultOutputAlias(config, 'single');
            const taskId = `discover-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
            signal?.throwIfAborted();
            const result = await withDirectBrowserLease({
                holderKind: 'discover_archive_manifest',
                holderTaskId: taskId,
                agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
                owner: typeof args.owner === 'string' ? args.owner : undefined,
            }, async () => {
                let page = url;
                let mixId = requestedMixId;
                let sourcePage = url;
                if (row?.id && row.page) {
                    const metadata = await chrome!.inspectWork({taskId: `${taskId}-inspect`, platform, expectedId: row.id, page: row.page, signal});
                    if (wantsCollection) {
                        mixId = metadata.collection?.id || mixId;
                        if (!mixId) throw new BridgeError('metadata_unavailable', '作品未返回可用合集标识');
                        sourcePage = metadata.collection?.url || douyinCollectionUrl(mixId);
                        const authorPage = metadata.author.profileUrl;
                        page = authorPage && isAllowedPageUrl(authorPage, 'dy')
                            ? authorPage
                            : douyinCollectionCarrierUrl(mixId);
                    } else {
                        const target = metadata.author.profileUrl;
                        if (!target) throw new BridgeError('metadata_unavailable', '作品未返回可用作者主页链接');
                        page = target;
                    }
                } else if (wantsCollection) {
                    if (platform !== 'dy' || !mixId) throw new BridgeError('metadata_unavailable', '需要可识别的抖音合集标识');
                    sourcePage = douyinCollectionUrl(mixId);
                    page = douyinCollectionCarrierUrl(mixId);
                }
                return chrome!.discoverArchive({
                    taskId, platform, page: requireList(page), ...(wantsCollection ? {mixId, sourcePage} : {}), kind, signal,
                    limit: typeof args.limit === 'number' ? args.limit : 20,
                    ...(typeof args.since === 'number' ? {since: args.since} : {}),
                    ...(typeof args.until === 'number' ? {until: args.until} : {}),
                    ...(typeof args.afterWorkId === 'string' ? {afterWorkId: args.afterWorkId} : {}),
                    ...(typeof args.beforeWorkId === 'string' ? {beforeWorkId: args.beforeWorkId} : {}),
                    ...(typeof args.keyword === 'string' ? {keyword: args.keyword} : {}),
                    ...(Array.isArray(args.excludeIds) ? {excludeIds: args.excludeIds.map(String)} : {}),
                    ...(Array.isArray(args.keywords) ? {keywords: args.keywords.map(String)} : {}),
                    ...(args.contentType === 'image' || args.contentType === 'video' ? {contentType: args.contentType} : {}),
                });
            });
            const {alias, dir} = await resolveOutputDir(outputAlias, config, {create: true});
            const safeDir = await ensureSafeRoot(path.join(await ensureSafeRoot(dir), '归档清单'));
            const id = manifestId();
            const entries = result.entries.map((entry: DiscoverEntry, index) => ({...entry, index: index + 1, status: entry.status === 'skipped_existing' ? 'skipped_existing' : 'pending'}));
            const payload = {
                manifestId: id,
                kind,
                sourcePage: result.sourcePage,
                platform,
                createdAt: new Date().toISOString(),
                filters: {
                    ...(typeof args.limit === 'number' ? {limit: args.limit} : {}),
                    ...(typeof args.since === 'number' ? {since: args.since} : {}),
                    ...(typeof args.until === 'number' ? {until: args.until} : {}),
                    ...(Array.isArray(args.keywords) ? {keywords: args.keywords.map(String)} : {}),
                    ...(args.contentType ? {contentType: args.contentType} : {}),
                    ...(typeof args.afterWorkId === 'string' ? {afterWorkId: args.afterWorkId} : {}),
                    ...(typeof args.beforeWorkId === 'string' ? {beforeWorkId: args.beforeWorkId} : {}),
                    ...(typeof args.keyword === 'string' ? {keyword: args.keyword} : {}),
                    ...(Array.isArray(args.excludeIds) ? {excludeIds: args.excludeIds.map(String)} : {}),
                },
                partial: Boolean(result.partial),
                ...(result.partialReason ? {partialReason: result.partialReason} : {}),
                pages: result.pages,
                truncated: result.truncated,
                agentId: args.agentId,
                owner: args.owner,
                entries,
            };
            const jsonPath = path.join(safeDir, `${id}.json`);
            const jsonlPath = path.join(safeDir, `${id}.jsonl`);
            await fsp.writeFile(jsonPath, JSON.stringify(payload, null, 2) + '\n', {mode: 0o600});
            await fsp.writeFile(jsonlPath, entries.map(entry => JSON.stringify(entry)).join('\n') + (entries.length ? '\n' : ''), {mode: 0o600});
            return {manifestId: id, outputAlias: alias, outputDir: safeDir, sourcePage: result.sourcePage, platform, kind, count: entries.length, pages: result.pages, truncated: result.truncated, ...(result.partial ? {partial: true, partialReason: result.partialReason} : {}), files: {json: jsonPath, jsonl: jsonlPath}, entries};
        };

        const inspectWork = async (args: Record<string, unknown>): Promise<WorkMetadata> => {
            const archive = await getArchive();
            const raw = String(args.url || '');
            const row = await parseSourceWithShortLink(archive, raw, typeof args.expectedId === 'string' ? args.expectedId : undefined, options.fetchFn);
            if (!row.id || !row.page) throw new BridgeError('unsupported', 'inspect_work 需要作品链接或包含作品 ID 的分享口令');
            const taskId = `inspect-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
            return withDirectBrowserLease({
                holderKind: 'inspect_work',
                holderTaskId: taskId,
                agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
                owner: typeof args.owner === 'string' ? args.owner : undefined,
            }, () => chrome!.inspectWork({taskId, platform: row.platform, expectedId: row.id!, page: row.page!}));
        };

        const syncCommentsFeishu = async (args: Record<string, unknown>): Promise<unknown> => {
            const config = await getConfig();
            const inputPath = await resolveCommentInputPath(String(args.input || ''), config);
            let source: any;
            try { source = JSON.parse(await fsp.readFile(inputPath, 'utf8')); }
            catch { throw new BridgeError('invalid_input', '评论输入 JSON 无法读取'); }
            if (!source || typeof source !== 'object' || !Array.isArray(source.comments) || typeof source.workId !== 'string') {
                throw new BridgeError('invalid_input', '评论输入 JSON 格式无效');
            }
            const maxComments = typeof args.maxComments === 'number' ? Math.max(1, Math.min(500, Math.floor(args.maxComments))) : 100;
            const mode = args.mode === 'files' || args.mode === 'selected' ? args.mode : 'summary';
            const files: Array<{name:string;content:string}> = [];
            if (args.uploadFiles !== false && mode !== 'summary') {
                const sourceFiles = source.sourceFiles && typeof source.sourceFiles === 'object' ? Object.values(source.sourceFiles) : [inputPath];
                for (const raw of sourceFiles.slice(0, 3)) {
                    if (typeof raw !== 'string') continue;
                    try {
                        const filePath = await resolveCommentInputPath(raw, config);
                        const content = await fsp.readFile(filePath, 'utf8');
                        if (Buffer.byteLength(content, 'utf8') <= 2 * 1024 * 1024) files.push({name: path.basename(filePath), content});
                    } catch { /* leave an explicit warning to Feishu only through the successful fields */ }
                }
            }
            const payload: CommentSyncPayload = {
                platform: source.platform === 'xhs' ? 'xhs' : 'dy',
                workId: String(source.workId),
                ...(typeof source.page === 'string' ? {page: source.page} : {}),
                title: String(source.title || ''),
                author: String(source.author || ''),
                ...(typeof source.extractedAt === 'string' ? {extractedAt: source.extractedAt} : {}),
                comments: source.comments.slice(0, maxComments).map((comment: any) => ({
                    id: String(comment.id || ''), workId: String(comment.workId || source.workId), text: String(comment.text || ''),
                    ...(comment.authorName ? {authorName: String(comment.authorName)} : {}),
                    ...(comment.parentId ? {parentId: String(comment.parentId)} : {}),
                    ...(typeof comment.likes === 'number' ? {likes: comment.likes} : {}),
                })),
                ...(files.length ? {files} : {}),
            };
            const targetId = String(args.targetId);
            if (config.feishuTargets?.length && !config.feishuTargets.includes(targetId)) {
                throw new BridgeError('unauthorized_target', 'targetId 不在 config.json 的 feishuTargets 白名单中');
            }
            const dryRun = args.dryRun === true;
            const mapping = {
                targetId,
                mode,
                uploadFiles: args.uploadFiles !== false && mode !== 'summary',
                commentCount: payload.comments.length,
                fileCount: files.length,
                ...(config.feishuTargets?.length ? {targetAllowlisted: true} : {authorizationRequired: true}),
                warning: config.feishuTargets?.length ? undefined : '需用户显式授权 targetId 且确认扩展飞书登录态',
            };
            if (dryRun) return {dryRun: true, ...mapping, sourceFile: inputPath};
            const taskId = `feishu-comments-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
            return withDirectBrowserLease({
                holderKind: 'sync_comments_feishu',
                holderTaskId: taskId,
                agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
                owner: typeof args.owner === 'string' ? args.owner : undefined,
            }, () => chrome!.syncComments({
                requestId: crypto.randomUUID(),
                taskId,
                platform: payload.platform,
                generation: 0,
                type: 'sync_comments',
                targetId,
                mode,
                uploadFiles: args.uploadFiles !== false && mode !== 'summary',
                payload,
            }));
        };

        const handleMethod = async (method: Method, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
            switch (method) {
                case 'jiancai_status': {
                    const config = await getConfig();
                    let tools = { ffmpeg: false, ffprobe: false };
                    try {
                        const archive = await getArchive();
                        tools = await archive.tools(config);
                    } catch {
                        // Archive module may not be present yet
                    }
                    const storage: Record<string, { path: string; freeBytes: number | null; writable: boolean }> = {};
                    for (const [alias, dir] of Object.entries(config.outputs)) {
                        const info = await checkDirWritableAndSpace(dir);
                        storage[alias] = { path: dir, freeBytes: info.freeBytes, writable: info.writable };
                    }
                    const recent = store!.listRecentTasks(5);
                    const wsDiag = store!.getWsDiagnostics();
                    const lease = store!.getLease(BROWSER_RESOURCE);
                    const platformStatus: Record<Platform, 'available' | 'paused' | 'unknown'> = {
                        xhs: chrome!.connected ? 'available' : 'unknown',
                        dy: chrome!.connected ? 'available' : 'unknown',
                    };
                    for (const t of recent) {
                        if (t.state === 'running' || t.state === 'paused') {
                            for (const p of ['xhs', 'dy'] as Platform[]) {
                                if (t.platformStates[p]?.state === 'paused') {
                                    platformStatus[p] = 'paused';
                                }
                            }
                            break;
                        }
                    }

                    return {
                        service: {
                            running: true,
                            pid: process.pid,
                            version: VERSION,
                            port: wsPort,
                            home,
                        },
                        extension: {
                            paired: Boolean(pairing),
                            ...chrome!.extensionInfo,
                            ...(pairing?.extensionId && !chrome!.connected ? { extensionId: pairing.extensionId } : {}),
                            reconnectCount: wsDiag.reconnectCount,
                            lastConnectedAt: wsDiag.lastConnectedAt,
                            lastDisconnectedAt: wsDiag.lastDisconnectedAt,
                            lastDisconnectReason: wsDiag.lastDisconnectReason,
                        },
                        browserLease: lease
                            ? {
                                resource: lease.resource,
                                locked: true,
                                holderTaskId: lease.taskId,
                                ...(lease.holderKind ? { holderKind: lease.holderKind } : {}),
                                ...(lease.agentId ? { agentId: lease.agentId, holderAgentId: lease.agentId } : {}),
                                ...(lease.owner ? { owner: lease.owner } : {}),
                                acquiredAt: lease.acquiredAt,
                                heartbeatAt: lease.heartbeatAt,
                                expiresAt: lease.expiresAt,
                            }
                            : {
                                resource: BROWSER_RESOURCE,
                                locked: false,
                            },
                        directBrowserRequest,
                        dependencies: tools,
                        storage,
                        platforms: platformStatus,
                        recentTasks: recent.map(t => {
                            const items = store!.getItems(t.taskId);
                            const pause = computePauseInfo(t, items);
                            return {
                                taskId: t.taskId,
                                state: t.state,
                                totalRows: items.length,
                                ...(t.agentId ? { agentId: t.agentId } : {}),
                                ...(t.owner ? { owner: t.owner } : {}),
                                ...(pause.pauseReason ? { pauseReason: pause.pauseReason } : {}),
                                updatedAt: t.updatedAt,
                            };
                        }),
                    };
                }

                case 'pair': {
                    if (!pairing) {
                        pairing = {
                            secret: generateSecret(),
                            createdAt: new Date().toISOString(),
                        };
                        await savePairing(home, pairing);
                    }
                    return {
                        port: wsPort,
                        secret: pairing.secret,
                        ...(pairing.extensionId ? { extensionId: pairing.extensionId } : {}),
                    };
                }

                case 'unpair': {
                    pairing = undefined;
                    await clearPairing(home);
                    chrome!.disconnectClient(1000, 'unpaired');
                    return { paired: false };
                }

                case 'stop': {
                    setImmediate(() => {
                        void stop();
                    });
                    return { stopping: true };
                }

                case 'download_video': {
                    const url = typeof args.url === 'string' ? args.url : undefined;
                    const sourceRef = typeof args.sourceRef === 'string' ? args.sourceRef : undefined;
                    const expectedId = typeof args.expectedId === 'string' ? args.expectedId : undefined;
                    const outputAlias = typeof args.output === 'string' ? args.output : undefined;
                    const agentId = typeof args.agentId === 'string' ? args.agentId : undefined;
                    const owner = typeof args.owner === 'string' ? args.owner : undefined;

                    return withSubmitLock(async () => {
                        const config = await getConfig();
                        const archive = await getArchive();
                        const { alias, dir: aliasRoot } = await resolveOutputDir(outputAlias ?? defaultOutputAlias(config, 'single'), config, { create: false });

                        let rawSource = sourceRef ? resolveSourceRef(sourceRef, config) : url!;
                        let row = parseSourceStrict(archive, rawSource, expectedId);
                        if (args.allowSilent === true) row = {...row, hasAudio: false};
                        if (row.page && isSupportedShortLink(row.page, row.platform)) {
                            const resolved = await resolveShortLink(row.page, row.platform, row.id ?? expectedId, {
                                fetchFn: options.fetchFn,
                            });
                            const original = row;
                            rawSource = resolved.page;
                            const canonical = parseSourceStrict(archive, rawSource, expectedId);
                            row = {
                                ...canonical,
                                title: original.title || canonical.title,
                                author: original.author || canonical.author,
                                ...(original.duration !== undefined ? { duration: original.duration } : {}),
                                ...(original.hasAudio !== undefined ? { hasAudio: original.hasAudio } : {}),
                            };
                        }

                        const dedupKey = computeDedupKey({
                            kind: 'download_video',
                            workKey: row.key,
                            sourceHash: row.id ? null : computeDedupKey({ rawSource }),
                            expectedId: expectedId ?? null,
                            sourceRef: sourceRef ?? null,
                            outputAliasRoot: aliasRoot,
                            forceRedownload: args.forceRedownload === true,
                            allowSilent: args.allowSilent === true,
                        });

                        // 1. Preserve existing full-task dedupKey behavior first (including need_source recovery)
                        const existingExact = store!.getTaskByDedupKey(dedupKey);
                        if (existingExact) {
                            const { task, totalRows } = existingExact;
                            if (task.state !== 'completed' && task.state !== 'running' && task.state !== 'queued' && task.state !== 'cancelled') {
                                scheduler.setTransientSources(task.taskId, [row]);
                                const entry = store!.getItem(task.taskId, 0)?.entry;
                                if (entry?.status === 'failed' && entry.reason === 'need_source' && entry.key === row.key) {
                                    const { nextStates, activeRateLimitedPlatforms } =
                                        computePreservedPlatformStatesOnResume(task.taskId, task.platformStates);
                                    const cooling = activeRateLimitedPlatforms.has(row.platform);
                                    store!.updateItem(task.taskId, 0, {
                                        status: cooling ? 'waiting' : 'pending',
                                        reason: cooling ? 'rate_limit' : null,
                                        reasonDetail: null,
                                        stage: null,
                                        advice: null,
                                        rounds: 0,
                                    });
                                    task.state = cooling ? 'paused' : 'queued';
                                    store!.updateTaskState(task.taskId, task.state, {
                                        bumpRevision: true, platformStates: nextStates,
                                    });
                                    if (!cooling) scheduler.enqueue(task.taskId);
                                }
                            }
                            return {
                                taskId: task.taskId,
                                state: task.state,
                                totalRows,
                                outputDir: task.outputDir,
                                duplicate: true,
                                dedupReason: 'dedup_key',
                                ...(task.agentId ? { agentId: task.agentId } : {}),
                                ...(task.owner ? { owner: task.owner } : {}),
                            };
                        }

                        if (row.id && args.forceRedownload !== true) {
                            const existing = await findValidExistingWork(row.platform, row.id, archive, undefined, args.allowSilent === true);
                            if (existing) {
                                return {
                                    taskId: existing.task.taskId,
                                    state: existing.task.state,
                                    totalRows: existing.totalRows,
                                    duplicate: true,
                                    dedupReason: 'work_id',
                                    existingItem: formatExistingItem(existing),
                                    outputDir: existing.task.outputDir,
                                };
                            }
                        }

                        // Ensure output directory exists only when actually creating a new task
                        await resolveOutputDir(outputAlias, config, { create: true });

                        // Isolate each distinct single download in its own stable subdirectory under aliasRoot!
                        const taskOutputDir = computeSingleTaskDir(aliasRoot, row.key, dedupKey);

                        await verifyAuthorizedTaskOutput(alias, taskOutputDir, 'download_video', config);
                        const preflight = await runPreflight([row], taskOutputDir, config, archive);
                        if (preflight.blockers.length > 0) {
                            throw new BridgeError('preflight_blocked', preflight.blockers[0], { preflight });
                        }

                        const { task, duplicate, totalRows } = store!.createTaskOrGetDuplicate({
                            kind: 'download_video',
                            sourceRef,
                            outputAlias: alias,
                            outputAliasRoot: aliasRoot,
                            outputDir: taskOutputDir,
                            dedupKey,
                            agentId,
                            owner,
                            forceRedownload: args.forceRedownload === true,
                            allowSilent: args.allowSilent === true,
                            rows: [row],
                        });

                        if (!duplicate) {
                            scheduler.setTransientSources(task.taskId, [row]);
                            scheduler.enqueue(task.taskId);
                        }

                        return {
                            taskId: task.taskId,
                            state: task.state,
                            totalRows,
                            outputDir: task.outputDir,
                            ...(task.agentId ? { agentId: task.agentId } : {}),
                            ...(task.owner ? { owner: task.owner } : {}),
                            ...(duplicate ? { duplicate: true } : {}),
                        };
                    });
                }

                case 'download_media': {
                    const config = await getConfig();
                    const archive = await getArchive();
                    const raw = String(args.url || '');
                    const expectedId = typeof args.expectedId === 'string' ? args.expectedId : undefined;
            let row = await parseSourceWithShortLink(archive, raw, expectedId, options.fetchFn);
            if (args.allowSilent === true) row = {...row, hasAudio: false};
                    const outputAlias = typeof args.output === 'string' ? args.output : defaultOutputAlias(config, 'single');
                    const {alias, dir: aliasRoot} = await resolveOutputDir(outputAlias, config, {create: true});
                    const requestedMode = args.mediaMode === 'video' || args.mediaMode === 'image' ? args.mediaMode : 'auto';
                    const mediaType = requestedMode === 'image' ? 'image_gallery' : requestedMode === 'video' ? 'video' : undefined;
                    const prepared: Row = {...row, ...(mediaType ? {mediaType} : {})};
                    const dedupKey = computeDedupKey({kind: 'download_media', workKey: row.key, outputDir: aliasRoot, mediaMode: requestedMode, forceRedownload: args.forceRedownload === true, allowSilent: args.allowSilent === true});
                    const taskOutputDir = computeSingleTaskDir(aliasRoot, row.key, dedupKey);
                    const {task, duplicate, totalRows} = store!.createTaskOrGetDuplicate({kind: 'download_media', outputAlias: alias, outputAliasRoot: aliasRoot, outputDir: taskOutputDir, dedupKey, agentId: typeof args.agentId === 'string' ? args.agentId : undefined, owner: typeof args.owner === 'string' ? args.owner : undefined, forceRedownload: args.forceRedownload === true, allowSilent: args.allowSilent === true, convertWebpToPng: args.convertWebpToPng !== false, rows: [prepared]});
                    if (!duplicate) { scheduler.setTransientSources(task.taskId, [prepared]); scheduler.enqueue(task.taskId); }
                    return {taskId: task.taskId, state: task.state, totalRows, outputDir: task.outputDir, ...(duplicate ? {duplicate: true} : {})};
                }

                case 'extract_comments': return extractComments(args, false);
                case 'resume_comments': return extractComments(args, true);
                case 'inspect_work': return inspectWork(args);
                case 'discover_archive_manifest': return discoverArchiveManifest(args, signal);
                case 'sync_comments_feishu': return syncCommentsFeishu(args);

                case 'filter_comments': {
                    const config = await getConfig();
                    const inputPath = await resolveCommentInputPath(String(args.input), config);
                    let source: any;
                    try { source = JSON.parse(await fsp.readFile(inputPath, 'utf8')); }
                    catch { throw new BridgeError('invalid_input', 'Comment input is not valid JSON'); }
                    if (!source || typeof source !== 'object' || !Array.isArray(source.comments) || typeof source.workId !== 'string') {
                        throw new BridgeError('invalid_input', 'Comment input JSON has an invalid archive shape');
                    }
                    const filter: CommentFilter = {
                        ...(Array.isArray(args.includeKeywords) ? {includeKeywords: args.includeKeywords.map(String)} : {}),
                        ...(Array.isArray(args.excludeKeywords) ? {excludeKeywords: args.excludeKeywords.map(String)} : {}),
                        ...(typeof args.author === 'string' ? {author: args.author} : {}),
                        ...(typeof args.minLikes === 'number' ? {minLikes: args.minLikes} : {}),
                        ...(typeof args.since === 'number' ? {since: args.since} : {}),
                        ...(typeof args.until === 'number' ? {until: args.until} : {}),
                        ...(typeof args.kind === 'string' ? {kind: args.kind as CommentFilter['kind']} : {}),
                    };
                    const normalized = dedupeComments(source.comments as any[]);
                    const selected = filterComments(normalized.comments, filter);
                    const {alias, dir} = await resolveOutputDir(typeof args.output === 'string' ? args.output : defaultOutputAlias(config, 'single'), config, {create: true});
                    const safeRoot = await ensureSafeRoot(dir);
                    const commentDir = await ensureSafeRoot(path.join(safeRoot, '评论区'));
                    const base = path.basename(inputPath, '.json');
                    const payload: CommentArchivePayload = {
                        platform: String(source.platform || ''),
                        workId: String(source.workId),
                        ...(typeof source.page === 'string' ? {page: source.page} : {}),
                        title: String(source.title || ''),
                        author: String(source.author || ''),
                        comments: selected,
                        truncated: Boolean(source.truncated),
                        filteredAt: new Date().toISOString(),
                        sourceFile: inputPath,
                        sourceCount: normalized.comments.length,
                        count: selected.length,
                        filter,
                        ...(source.extractedAt ? {extractedAt: source.extractedAt} : {}),
                    };
                    const files = await writeCommentFiles(commentDir, `${base}-筛选`, payload);
                    return {
                        platform: payload.platform,
                        workId: payload.workId,
                        sourceFile: inputPath,
                        sourceCount: normalized.comments.length,
                        count: selected.length,
                        duplicatesRemoved: normalized.duplicatesRemoved,
                        filter,
                        outputAlias: alias,
                        outputDir: commentDir,
                        files,
                    };
                }

                case 'parse_archive_intent':
                    return parseArchiveIntent(String(args.text));

                case 'archive_excel': {
                    const input = String(args.input);
                    const selection = normalizeSelection(
                        args.sheets as string[] | undefined,
                        args.rows as number[] | undefined,
                    );
                    const dryRun = Boolean(args.dryRun);
                    const agentId = typeof args.agentId === 'string' ? args.agentId : undefined;
                    const owner = typeof args.owner === 'string' ? args.owner : undefined;

                    const config = await getConfig();
                    const archive = await getArchive();
                    const outputAlias = typeof args.output === 'string' ? args.output : defaultOutputAlias(config, 'batch');
                    const resolvedInput = await resolveInputPath(input, config, { requireXlsx: true });
                    const { alias, dir: aliasRoot } = await resolveOutputDir(outputAlias, config, { create: !dryRun });

                    if (path.join(aliasRoot,'归档索引.xlsx').normalize('NFC').toLowerCase() === resolvedInput.normalize('NFC').toLowerCase())
                        throw new BridgeError('input_output_conflict','归档索引与输入工作簿同名，请另选输出目录');
                    const beforeRead = await sha256File(resolvedInput);
                    const rawRows = await archive.readRows(resolvedInput, selection);
                    const rows = await Promise.all(rawRows.map(row => row.page && isSupportedShortLink(row.page, row.platform)
                        ? parseSourceWithShortLink(archive, row.page, row.id, options.fetchFn).then(resolved => ({...resolved, sheet: row.sheet, row: row.row, title: row.title || resolved.title, author: row.author || resolved.author}))
                        : Promise.resolve(row)));
                    const dedupKey = computeDedupKey({
                        kind: 'archive_excel',
                        inputSha256: beforeRead,
                        selection: selection ?? null,
                        outputDir: aliasRoot,
                        forceRedownload: args.forceRedownload === true,
                        allowSilent: args.allowSilent === true,
                    });
                    const existingExact = store!.getTaskByDedupKey(dedupKey);
                    if (!dryRun && existingExact) {
                        const { task, totalRows } = existingExact;
                        if (!scheduler.hasTransientSources(task.taskId)) scheduler.setTransientSources(task.taskId, rows);
                        return {taskId: task.taskId, state: task.state, totalRows, duplicate: true, dedupReason: 'dedup_key', ...(task.agentId ? {agentId: task.agentId} : {}), ...(task.owner ? {owner: task.owner} : {})};
                    }
                    let dir = selectBatchOutputDir(alias, aliasRoot, dedupKey);
                    let preflight = await runPreflight(rows, dir, config, archive);

                    if (dryRun) {
                        return {
                            dryRun: true,
                            outputAlias: alias,
                            ...preflight,
                        };
                    }

                    if (preflight.blockers.length > 0) {
                        throw new BridgeError('preflight_blocked', preflight.blockers[0], { preflight });
                    }

                    return withSubmitLock(async () => {
                        const inputSha256 = await sha256File(resolvedInput);
                        if (beforeRead !== inputSha256) throw new BridgeError('input_changed','工作簿在预检时已变化，请重新提交');
                        const lockedDir = selectBatchOutputDir(alias, aliasRoot, dedupKey);
                        if (lockedDir !== dir) {
                            dir = lockedDir;
                            preflight = await runPreflight(rows, dir, config, archive);
                        }
                        if (preflight.blockers.length > 0) {
                            throw new BridgeError('preflight_blocked', preflight.blockers[0], { preflight });
                        }
                        // 1. Check exact dedupKey first
                        const existingExact = store!.getTaskByDedupKey(dedupKey);
                        if (existingExact) {
                            const { task, totalRows } = existingExact;
                            if (!scheduler.hasTransientSources(task.taskId)) {
                                scheduler.setTransientSources(task.taskId, rows);
                            }
                            return {
                                taskId: task.taskId,
                                state: task.state,
                                totalRows,
                                duplicate: true,
                                dedupReason: 'dedup_key',
                                ...(task.agentId ? { agentId: task.agentId } : {}),
                                ...(task.owner ? { owner: task.owner } : {}),
                                preflight: {
                                    uniqueWorks: preflight.uniqueWorks,
                                    reusableCandidates: preflight.reusableCandidates,
                                    missingSource: preflight.missingSource,
                                    conflicts: preflight.conflicts,
                                    warnings: preflight.warnings,
                                },
                            };
                        }

                        // 2. Preserve output directory conflict rules BEFORE cross-task work_id dedup for archive_excel
                        store!.assertOutputAliasAvailable({
                            kind: 'archive_excel',
                            outputAlias: alias,
                            outputAliasRoot: aliasRoot,
                            outputDir: dir,
                        });

                        // 3. Cross-task idempotency when all valid ID-bearing rows belong to the same existing active/archived task
                        if (args.forceRedownload !== true && rows.length > 0 && rows.every(r => !r.error && r.id && isReusableWorkKey(r))) {
                            const matchedList: ExistingWorkMatch[] = [];
                            let singleTaskId: string | null = null;
                            let allMatchedSameTask = true;
                            for (const r of rows) {
                                const m = await findValidExistingWork(r.platform, r.id!, archive, undefined, args.allowSilent === true);
                                if (!m) {
                                    allMatchedSameTask = false;
                                    break;
                                }
                                if (singleTaskId === null) singleTaskId = m.task.taskId;
                                else if (singleTaskId !== m.task.taskId) {
                                    allMatchedSameTask = false;
                                    break;
                                }
                                matchedList.push(m);
                            }
                            if (allMatchedSameTask && matchedList.length > 0) {
                                const existingTask = matchedList[0].task;
                                return {
                                    taskId: existingTask.taskId,
                                    state: existingTask.state,
                                    totalRows: matchedList[0].totalRows,
                                    duplicate: true,
                                    dedupReason: 'work_id',
                                    ...(existingTask.agentId ? { agentId: existingTask.agentId } : {}),
                                    ...(existingTask.owner ? { owner: existingTask.owner } : {}),
                                    ...(matchedList.length === 1
                                        ? { existingItem: formatExistingItem(matchedList[0]) }
                                        : { existingItems: matchedList.slice(0, 20).map(formatExistingItem) }),
                                    preflight: {
                                        uniqueWorks: preflight.uniqueWorks,
                                        reusableCandidates: preflight.reusableCandidates,
                                        missingSource: preflight.missingSource,
                                        conflicts: preflight.conflicts,
                                        warnings: preflight.warnings,
                                    },
                                };
                            }
                        }

                        const { task, duplicate, totalRows } = store!.createTaskOrGetDuplicate({
                            kind: 'archive_excel',
                            inputPath: resolvedInput,
                            inputSha256,
                            selection,
                            outputAlias: alias,
                            outputAliasRoot: dir,
                            outputDir: dir,
                            dedupKey,
                            agentId,
                            owner,
                            forceRedownload: args.forceRedownload === true,
                            allowSilent: args.allowSilent === true,
                            rows,
                        });

                        if (!duplicate) {
                            scheduler.setTransientSources(task.taskId, rows);
                            scheduler.enqueue(task.taskId);
                        } else if (!scheduler.hasTransientSources(task.taskId)) {
                            scheduler.setTransientSources(task.taskId, rows);
                        }

                        return {
                            taskId: task.taskId,
                            state: task.state,
                            totalRows,
                            ...(task.agentId ? { agentId: task.agentId } : {}),
                            ...(task.owner ? { owner: task.owner } : {}),
                            ...(duplicate ? { duplicate: true } : {}),
                            preflight: {
                                uniqueWorks: preflight.uniqueWorks,
                                reusableCandidates: preflight.reusableCandidates,
                                missingSource: preflight.missingSource,
                                conflicts: preflight.conflicts,
                                warnings: preflight.warnings,
                            },
                        };
                    });
                }

                case 'archive_manifest': {
                    const config = await getConfig();
                    const archive = await getArchive();
                    const manifestPath = await resolveManifestPath(String(args.manifestId), config);
                    const selectedIndices = [...new Set([
                        ...(Array.isArray(args.indices) ? args.indices.map(Number) : []),
                        ...(Array.isArray(args.rows) ? args.rows.map(Number) : []),
                    ])].sort((a, b) => a - b);
                    const dryRun = args.dryRun === true;
                    const requestedType = args.contentType === 'image' ? 'image' : args.contentType === 'all' ? 'all' : 'video';
                    const outputAlias = typeof args.output === 'string' ? args.output : defaultOutputAlias(config, 'batch');
                    const {alias, dir: aliasRoot} = await resolveOutputDir(outputAlias, config, {create: !dryRun});
                    const beforeRead = await sha256File(manifestPath);
                    const built = await readManifestRows(manifestPath, config, archive, selectedIndices);
                    const rows = requestedType === 'image' ? built.imageRows : requestedType === 'all' ? [...built.rows, ...built.imageRows] : built.rows;
                    const skippedNonVideo = requestedType === 'video' ? built.skippedNonVideo + built.imageRows.length : 0;
                    const dedupKey = computeDedupKey({kind: 'archive_manifest', manifestSha256: beforeRead, indices: selectedIndices.length ? selectedIndices : null, contentType: requestedType, outputDir: aliasRoot, forceRedownload: args.forceRedownload === true, allowSilent: args.allowSilent === true});
                    let dir = selectBatchOutputDir(alias, aliasRoot, dedupKey);
                    let preflight = await runPreflight(rows, dir, config, archive);
                    const summary = {
                        manifestId: path.basename(manifestPath, '.json'),
                        manifestPath,
                        totalEntries: built.totalEntries,
                        selectedEntries: built.selectedEntries,
                        executableRows: rows.length,
                        skipped_non_video: skippedNonVideo,
                        skipped_existing: built.skippedExisting,
                        duplicateItems: built.duplicateItems,
                        parseErrors: built.parseErrors,
                        outputAlias: alias,
                        outputDir: dir,
                        preflight,
                    };
                    if (dryRun) return {dryRun: true, ...summary};
                    if (preflight.blockers.length > 0) throw new BridgeError('preflight_blocked', preflight.blockers[0], {preflight});
                    return withSubmitLock(async () => {
                        const currentSha = await sha256File(manifestPath);
                        if (currentSha !== beforeRead) throw new BridgeError('input_changed', '归档清单在预检时已变化，请重新提交');
                        const lockedDir = selectBatchOutputDir(alias, aliasRoot, dedupKey);
                        if (lockedDir !== dir) {
                            dir = lockedDir;
                            preflight = await runPreflight(rows, dir, config, archive);
                        }
                        if (preflight.blockers.length > 0) throw new BridgeError('preflight_blocked', preflight.blockers[0], {preflight});
                        const existing = store!.getTaskByDedupKey(dedupKey);
                        if (existing) {
                            const {task, totalRows} = existing;
                            if (!scheduler.hasTransientSources(task.taskId)) scheduler.setTransientSources(task.taskId, rows);
                            return {taskId: task.taskId, state: task.state, totalRows, duplicate: true, dedupReason: 'dedup_key', outputDir: task.outputDir, skipped_non_video: skippedNonVideo};
                        }
                        store!.assertOutputAliasAvailable({kind: 'archive_manifest', outputAlias: alias, outputAliasRoot: aliasRoot, outputDir: dir});
                        const agentId = typeof args.agentId === 'string' ? args.agentId : undefined;
                        const owner = typeof args.owner === 'string' ? args.owner : undefined;
                        const {task, duplicate, totalRows} = store!.createTaskOrGetDuplicate({
                            kind: 'archive_manifest', inputPath: manifestPath, inputSha256: beforeRead,
                            selection: selectedIndices.length ? {rows: selectedIndices} : undefined,
                            outputAlias: alias, outputAliasRoot: aliasRoot, outputDir: dir, dedupKey,
                            agentId, owner, forceRedownload: args.forceRedownload === true, allowSilent: args.allowSilent === true, rows,
                        });
                        if (!duplicate) {
                            scheduler.setTransientSources(task.taskId, rows);
                            scheduler.enqueue(task.taskId);
                        }
                        return {taskId: task.taskId, state: task.state, totalRows, outputDir: task.outputDir, skipped_non_video: skippedNonVideo, ...(duplicate ? {duplicate: true} : {})};
                    });
                }

                case 'get_task': {
                    const taskId = String(args.taskId);
                    const sinceRevision = typeof args.sinceRevision === 'number' ? args.sinceRevision : undefined;
                    const waitMs = typeof args.waitMs === 'number' ? args.waitMs : 0;
                    if (!store!.getTask(taskId)) {
                        throw new BridgeError('task_not_found', `Task "${taskId}" does not exist`);
                    }
                    if (sinceRevision !== undefined && waitMs > 0) {
                        await scheduler.waitForRevision(taskId, sinceRevision, waitMs);
                    }
                    return store!.buildSummary(taskId);
                }

                case 'resume_task': {
                    const taskId = String(args.taskId);
                    const filter = (args.filter as 'unfinished' | 'unverified' | 'failed' | undefined) ?? 'unfinished';
                    return withSubmitLock(async () => {
                        const config = await getConfig();
                        const archive = await getArchive();
                        const task = store!.getTask(taskId);
                        if (!task) throw new BridgeError('task_not_found', `Task "${taskId}" does not exist`);
                        if (task.state === 'cancelled') {
                            throw new BridgeError('task_cancelled', `Task "${taskId}" was cancelled and cannot be resumed`);
                        }
                        if (task.state === 'running' || task.state === 'queued') {
                            throw new BridgeError('task_active', `Task "${taskId}" is already ${task.state}`);
                        }

                        const { missingSource, recoveredSource } = await reloadTaskSourcesAndVerifyExisting(taskId, config, archive);
                        const { nextStates, activeRateLimitedPlatforms } = computePreservedPlatformStatesOnResume(
                            taskId,
                            task.platformStates,
                        );
                        const items = store!.getItems(taskId);
                        let queuedAny = false;
                        let hasRateLimitedWaiting = false;

                        for (const item of items) {
                            const st = item.entry.status;
                            const isPlatformCooldown = activeRateLimitedPlatforms.has(item.entry.platform);

                            if (missingSource && (st === 'pending' || st === 'waiting' || st === 'failed' || st === 'unverified')) {
                                store!.updateItem(taskId, item.idx, {
                                    status: 'failed',
                                    reason: 'need_source',
                                    stage: 'resolve',
                                    advice: defaultAdviceForReason('need_source'),
                                });
                                continue;
                            }

                            if (recoveredSource && shouldRetryRecoveredSource(st, item.entry.reason, filter)) {
                                store!.updateItem(taskId, item.idx, {
                                    status: 'pending',
                                    reason: null,
                                    stage: null,
                                    advice: null,
                                    rounds: 0,
                                });
                                queuedAny = true;
                                continue;
                            }

                            if (isPlatformCooldown) {
                                if (st === 'waiting' || st === 'pending') hasRateLimitedWaiting = true;
                                continue;
                            }

                            if (filter === 'unverified') {
                                if (st === 'unverified') {
                                    store!.updateItem(taskId, item.idx, {
                                        status: 'pending',
                                        reason: null,
                                        stage: null,
                                        advice: null,
                                        rounds: 0,
                                    });
                                    queuedAny = true;
                                }
                            } else if (filter === 'failed') {
                                if (st === 'failed' && !PERMANENT_FAILURES.has(item.entry.reason ?? '')) {
                                    store!.updateItem(taskId, item.idx, {
                                        status: 'pending',
                                        reason: null,
                                        stage: null,
                                        advice: null,
                                        rounds: 0,
                                    });
                                    queuedAny = true;
                                }
                            } else {
                                if (st === 'pending') {
                                    queuedAny = true;
                                } else if (st === 'waiting' && item.entry.reason !== 'watermark_choice') {
                                    store!.updateItem(taskId, item.idx, {
                                        status: 'pending',
                                        reason: null,
                                        reasonDetail: null,
                                        stage: null,
                                        advice: null,
                                    });
                                    queuedAny = true;
                                } else if (st === 'unverified') {
                                    store!.updateItem(taskId, item.idx, {
                                        status: 'pending',
                                        reason: null,
                                        stage: null,
                                        advice: null,
                                        rounds: 0,
                                    });
                                    queuedAny = true;
                                }
                            }
                        }

                        if (missingSource) {
                            store!.updateTaskState(taskId, 'failed', { bumpRevision: true });
                            return store!.buildSummary(taskId);
                        }

                        // Also re-run finalizeTask if previous report generation/readback failed!
                        const needsReportRecovery = Boolean(task.reportError) || task.state === 'interrupted';

                        if (queuedAny || needsReportRecovery) {
                            store!.updateTaskState(taskId, 'queued', {
                                bumpRevision: true,
                                platformStates: nextStates,
                            });
                            scheduler.enqueue(taskId);
                        } else if (hasRateLimitedWaiting || activeRateLimitedPlatforms.size > 0) {
                            store!.updateTaskState(taskId, 'paused', {
                                bumpRevision: true,
                                platformStates: nextStates,
                            });
                        } else {
                            const counts = store!.computeCounts(store!.getItems(taskId));
                            const nextState = counts.unfinished === 0
                                ? 'completed'
                                : (counts.downloaded + counts.reused + counts.skipped > 0 ? 'partial' : 'failed');
                            store!.updateTaskState(taskId, nextState, {
                                bumpRevision: true,
                                platformStates: nextStates,
                            });
                        }

                        return store!.buildSummary(taskId);
                    });
                }

                case 'retry_failed': {
                    const taskId = String(args.taskId);
                    return withSubmitLock(async () => {
                        const config = await getConfig();
                        const archive = await getArchive();
                        const task = store!.getTask(taskId);
                        if (!task) throw new BridgeError('task_not_found', `Task "${taskId}" does not exist`);
                        if (task.state === 'cancelled') {
                            throw new BridgeError('task_cancelled', `Task "${taskId}" was cancelled and cannot be retried`);
                        }
                        if (task.state === 'running' || task.state === 'queued') {
                            throw new BridgeError('task_active', `Task "${taskId}" is already ${task.state}`);
                        }

                        const { missingSource, recoveredSource } = await reloadTaskSourcesAndVerifyExisting(taskId, config, archive);
                        const { nextStates, activeRateLimitedPlatforms } = computePreservedPlatformStatesOnResume(
                            taskId,
                            task.platformStates,
                        );
                        const items = store!.getItems(taskId);
                        let queuedAny = false;

                        for (const item of items) {
                            const isPlatformCooldown = activeRateLimitedPlatforms.has(item.entry.platform);
                            if (missingSource && item.entry.status !== 'downloaded' && item.entry.status !== 'reused' && item.entry.status !== 'skipped') {
                                store!.updateItem(taskId, item.idx, {
                                    status: 'failed',
                                    reason: 'need_source',
                                    stage: 'resolve',
                                    advice: defaultAdviceForReason('need_source'),
                                });
                                continue;
                            }
                            if (isPlatformCooldown) continue;
                            if (item.entry.status === 'pending') {
                                queuedAny = true;
                            } else if (item.entry.status === 'failed' &&
                                ((recoveredSource && item.entry.reason === 'need_source') || !PERMANENT_FAILURES.has(item.entry.reason ?? ''))) {
                                store!.updateItem(taskId, item.idx, {
                                    status: 'pending',
                                    reason: null,
                                    stage: null,
                                    advice: null,
                                    rounds: 0,
                                });
                                queuedAny = true;
                            }
                        }

                        if (missingSource) {
                            store!.updateTaskState(taskId, 'failed', { bumpRevision: true });
                            return store!.buildSummary(taskId);
                        }

                        if (queuedAny || task.reportError) {
                            store!.updateTaskState(taskId, 'queued', {
                                bumpRevision: true,
                                platformStates: nextStates,
                            });
                            scheduler.enqueue(taskId);
                        } else if (activeRateLimitedPlatforms.size > 0) {
                            store!.updateTaskState(taskId, 'paused', {
                                bumpRevision: true,
                                platformStates: nextStates,
                            });
                        }
                        return store!.buildSummary(taskId);
                    });
                }

                case 'get_report': {
                    const taskId = String(args.taskId);
                    const offset = typeof args.offset === 'number' ? args.offset : 0;
                    const limit = typeof args.limit === 'number' ? args.limit : args.offset === undefined ? 0 : 20;
                    return store!.buildReportPage(taskId, offset, limit);
                }

                case 'list_tasks': {
                    const limit = typeof args.limit === 'number' ? args.limit : 20;
                    const state = typeof args.state === 'string' ? (args.state as TaskState) : undefined;
                    const agentId = typeof args.agentId === 'string' ? args.agentId : undefined;
                    const listed = store!.listTasks({ limit, state, agentId });
                    return {
                        tasks: listed.tasks,
                        total: listed.total,
                        limit: listed.limit,
                        filters: {
                            ...(state ? { state } : {}),
                            ...(agentId ? { agentId } : {}),
                        },
                    };
                }

                case 'get_queue': {
                    const snap = scheduler.getQueueSnapshot();
                    const activeTask = snap.activeTaskId ? (store!.buildQueueTaskView(snap.activeTaskId) ?? null) : null;
                    const queuedIds = new Set<string>(snap.queuedTaskIds);
                    for (const t of store!.listTasksByStates(['queued'])) {
                        if (t.taskId !== snap.activeTaskId) queuedIds.add(t.taskId);
                    }
                    const queuedTasks = [...queuedIds]
                        .map(id => store!.buildQueueTaskView(id))
                        .filter((v): v is NonNullable<typeof v> => Boolean(v));
                    const pausedCount = store!.listTasksByStates(['paused']).length;
                    const interruptedCount = store!.listTasksByStates(['interrupted']).length;
                    const lease = store!.getLease(BROWSER_RESOURCE);
                    const wsDiag = store!.getWsDiagnostics();

                    return {
                        activeTask,
                        queuedTasks,
                        counts: {
                            active: activeTask ? 1 : 0,
                            queued: queuedTasks.length,
                            paused: pausedCount,
                            interrupted: interruptedCount,
                        },
                        browserLease: lease
                            ? {
                                resource: lease.resource,
                                locked: true,
                                holderTaskId: lease.taskId,
                                ...(lease.holderKind ? { holderKind: lease.holderKind } : {}),
                                ...(lease.agentId ? { agentId: lease.agentId, holderAgentId: lease.agentId } : {}),
                                ...(lease.owner ? { owner: lease.owner } : {}),
                                acquiredAt: lease.acquiredAt,
                                heartbeatAt: lease.heartbeatAt,
                                expiresAt: lease.expiresAt,
                            }
                            : {
                                resource: BROWSER_RESOURCE,
                                locked: false,
                            },
                        directBrowserRequest,
                        connection: {
                            paired: Boolean(pairing),
                            ...chrome!.extensionInfo,
                            ...(pairing?.extensionId && !chrome!.connected ? { extensionId: pairing.extensionId } : {}),
                            reconnectCount: wsDiag.reconnectCount,
                            lastConnectedAt: wsDiag.lastConnectedAt,
                            lastDisconnectedAt: wsDiag.lastDisconnectedAt,
                            lastDisconnectReason: wsDiag.lastDisconnectReason,
                        },
                    };
                }

                case 'task_console': {
                    const limit = typeof args.limit === 'number' ? args.limit : 20;
                    const state = typeof args.state === 'string' ? args.state as TaskState : undefined;
                    const agentId = typeof args.agentId === 'string' ? args.agentId : undefined;
                    const query = typeof args.query === 'string' ? args.query.trim().toLocaleLowerCase() : '';
                    const listed = store!.listTasks({limit: 100, state, agentId});
                    const tasks = listed.tasks.filter(task => !query || [task.taskId, task.kind, task.state, task.outputAlias, task.agentId, task.owner, task.pauseReason, task.stateReason]
                        .filter(Boolean).some(value => String(value).toLocaleLowerCase().includes(query))).slice(0, limit);
                    const queue = scheduler.getQueueSnapshot();
                    return {
                        tasks,
                        total: tasks.length,
                        filters: { ...(query ? {query} : {}), ...(state ? {state} : {}), ...(agentId ? {agentId} : {}) },
                        queue: {activeTaskId: queue.activeTaskId, queuedTaskIds: queue.queuedTaskIds},
                        actions: ['get_task', 'resume_task', 'retry_failed', 'get_report', 'cancel_task'],
                    };
                }

                case 'inspect_comment_links': {
                    const config = await getConfig();
                    const inputPath = await resolveCommentInputPath(String(args.input), config);
                    let source: any;
                    try { source = JSON.parse(await fsp.readFile(inputPath, 'utf8')); }
                    catch { throw new BridgeError('invalid_input', 'Comment input is not valid JSON'); }
                    if (!source || typeof source !== 'object' || !Array.isArray(source.comments)) {
                        throw new BridgeError('invalid_input', 'Comment input JSON has an invalid archive shape');
                    }
                    const inspected = inspectCommentLinks(source.comments as CommentRecord[]);
                    const {alias, dir} = await resolveOutputDir(typeof args.output === 'string' ? args.output : defaultOutputAlias(config, 'single'), config, {create: true});
                    const commentDir = await ensureSafeRoot(path.join(await ensureSafeRoot(dir), '评论区'));
                    const base = `${path.basename(inputPath, '.json')}-链接`;
                    const jsonPath = path.join(commentDir, `${base}.json`);
                    const csvPath = path.join(commentDir, `${base}.csv`);
                    const mdPath = path.join(commentDir, `${base}.md`);
                    const payload = {platform: source.platform, workId: source.workId, title: source.title, author: source.author, sourceFile: inputPath, inspectedAt: new Date().toISOString(), ...inspected};
                    await fsp.writeFile(jsonPath, JSON.stringify(payload, null, 2) + '\n', {mode: 0o600});
                    const csvRows = [['评论ID', '类型', '链接'], ...inspected.links.map(link => [link.commentId, link.kind, link.value])];
                    const csvCellSafe = (value: unknown) => { const s = String(value ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
                    await fsp.writeFile(csvPath, csvRows.map(row => row.map(csvCellSafe).join(',')).join('\n') + '\n', {mode: 0o600});
                    const md = ['# 评论区链接识别', '', `- 平台：${source.platform || ''}`, `- 作品 ID：${source.workId || ''}`, `- 评论中含链接：${inspected.commentsWithLinks}`, '', ...(inspected.links.length ? inspected.links.map(link => `- ${link.kind} · [${link.value}](${link.value}) · 评论 ${link.commentId}`) : ['未识别到链接']), '', ...(inspected.hashtags.length ? [`- 话题：${inspected.hashtags.join('、')}`] : [])].join('\n') + '\n';
                    await fsp.writeFile(mdPath, md, {mode: 0o600});
                    return {outputAlias: alias, outputDir: commentDir, ...payload, files: {json: jsonPath, csv: csvPath, markdown: mdPath}};
                }

                case 'save_archive_rule': {
                    const name = validateRuleName(String(args.name));
                    const template = String(args.template).trim();
                    parseRuleTemplate(template);
                    const collision = args.collision === 'skip' || args.collision === 'overwrite' ? args.collision : 'suffix';
                    const file = path.join(home, 'archive-rules.json');
                    const rules = await loadRules(file);
                    const now = new Date().toISOString();
                    const previous = rules.find(rule => rule.name === name);
                    const rule: ArchiveRule = {name, template, collision, ...(typeof args.description === 'string' && args.description ? {description: sanitizeSegment(args.description)} : {}), createdAt: previous?.createdAt || now, updatedAt: now};
                    const next = [...rules.filter(item => item.name !== name), rule].sort((a, b) => a.name.localeCompare(b.name));
                    await saveRules(file, next);
                    return {rule, file};
                }

                case 'list_archive_rules': {
                    return {rules: await loadRules(path.join(home, 'archive-rules.json'))};
                }

                case 'preview_archive_rule': {
                    const requested = typeof args.rule === 'string' ? args.rule : undefined;
                    const file = path.join(home, 'archive-rules.json');
                    const rules = await loadRules(file);
                    const rule = requested ? rules.find(item => item.name === requested) : undefined;
                    if (requested && !rule) throw new BridgeError('rule_not_found', `归档规则不存在: ${requested}`);
                    const template = rule?.template || String(args.template || '');
                    parseRuleTemplate(template);
                    const values = {platform: args.platform === 'dy' ? '抖音' : args.platform === 'xhs' ? '小红书' : '平台', author: args.author || '作者', title: args.title || '作品标题', workId: args.workId || '作品ID', date: args.date || new Date().toISOString().slice(0, 10), kind: args.kind || '视频', tag: args.tag || '未分类'};
                    return {template, ...(rule ? {rule: rule.name, collision: rule.collision} : {}), values, rendered: renderArchiveRule(template, values)};
                }

                case 'export_obsidian': {
                    const config = await getConfig();
                    const inputPath = await resolveCommentInputPath(String(args.input), config);
                    let payload: any;
                    try { payload = JSON.parse(await fsp.readFile(inputPath, 'utf8')); }
                    catch { throw new BridgeError('invalid_input', 'Obsidian 输入 JSON 无法读取'); }
                    const {alias, dir} = await resolveOutputDir(typeof args.output === 'string' ? args.output : defaultOutputAlias(config, 'single'), config, {create: true});
                    const ruleName = typeof args.rule === 'string' ? args.rule : undefined;
                    const rules = await loadRules(path.join(home, 'archive-rules.json'));
                    const selectedRule = ruleName ? rules.find(rule => rule.name === ruleName) : undefined;
                    if (ruleName && !selectedRule) throw new BridgeError('rule_not_found', `归档规则不存在: ${ruleName}`);
                    const values = {platform: payload.platform === 'dy' ? '抖音' : payload.platform === 'xhs' ? '小红书' : payload.platform, author: payload.author, title: payload.title, workId: payload.workId, date: String(payload.extractedAt || new Date().toISOString()).slice(0, 10), kind: payload.kind || '作品', tag: args.tag || payload.tag || '未分类'};
                    const relativeDir = selectedRule ? renderArchiveRule(selectedRule.template, values) : '';
                    const targetDir = await ensureSafeRoot(path.join(await ensureSafeRoot(dir), relativeDir));
                    const links = Array.isArray(payload.comments) ? inspectCommentLinks(payload.comments as CommentRecord[]) : undefined;
                    const markdown = renderObsidianMarkdown(payload, links, {tag: typeof args.tag === 'string' ? args.tag : undefined, includeComments: args.includeComments !== false});
                    const stem = safeStem(payload.title || payload.workId || path.basename(inputPath, '.json'));
                    const outputCandidate = path.join(targetDir, `${stem}.md`);
                    const outputPath = await resolveCollisionPath(outputCandidate, selectedRule?.collision || 'suffix');
                    if (!outputPath) {
                        return {outputAlias: alias, outputDir: targetDir, input: inputPath, skipped: true, reason: 'collision', comments: Array.isArray(payload.comments) ? payload.comments.length : 0};
                    }
                    await fsp.writeFile(outputPath, markdown, {mode: 0o600});
                    return {outputAlias: alias, outputDir: targetDir, input: inputPath, output: outputPath, bytes: Buffer.byteLength(markdown), comments: Array.isArray(payload.comments) ? payload.comments.length : 0};
                }

                case 'create_archive_manifest': {
                    const config = await getConfig();
                    const {alias, dir} = await resolveOutputDir(typeof args.output === 'string' ? args.output : defaultOutputAlias(config, 'single'), config, {create: true});
                    const safeDir = await ensureSafeRoot(path.join(await ensureSafeRoot(dir), '归档清单'));
                    const id = manifestId();
                    const cleanUrls = (args.urls as string[]).map(raw => {
                        const extracted = extractUrlFromText(raw) || raw;
                        try { const u = new URL(extracted); u.search = ''; u.hash = ''; return u.toString(); } catch { throw new BridgeError('invalid_url', '清单包含无效 URL'); }
                    });
                    const entries = cleanUrls.map((url, index) => ({index: index + 1, url, platform: url.includes('douyin.com') ? 'dy' : url.includes('xiaohongshu.com') || url.includes('xhslink.com') ? 'xhs' : 'unknown', status: 'pending'}));
                    const payload = {manifestId: id, kind: args.kind || 'mixed', title: args.title || '', author: args.author || '', createdAt: new Date().toISOString(), agentId: args.agentId, owner: args.owner, entries};
                    const jsonPath = path.join(safeDir, `${id}.json`);
                    const jsonlPath = path.join(safeDir, `${id}.jsonl`);
                    await fsp.writeFile(jsonPath, JSON.stringify(payload, null, 2) + '\n', {mode: 0o600});
                    await fsp.writeFile(jsonlPath, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n', {mode: 0o600});
                    return {manifestId: id, outputAlias: alias, outputDir: safeDir, count: entries.length, files: {json: jsonPath, jsonl: jsonlPath}, entries};
                }

                case 'cancel_task': {
                    const taskId = String(args.taskId);
                    const reason = typeof args.reason === 'string' ? args.reason : undefined;
                    return withSubmitLock(async () => {
                        return scheduler.cancelTask(taskId, reason);
                    });
                }
            }
        };

        ipc = new IpcServer(socketPath, handleMethod);
        await ipc.listen();

        const stop = async (): Promise<void> => {
            if (stopped) return;
            stopped = true;
            await scheduler.stop();
            if (ipc) await ipc.close();
            if (chrome) await chrome.close();
            if (store) store.close();
            await fsp.unlink(lockPath).catch(() => {});
            resolveStopped();
        };

        return {
            home,
            socketPath,
            wsPort,
            store,
            chrome,
            scheduler,
            stop,
            waitStopped,
        };
    } catch (err) {
        if (ipc) await ipc.close().catch(() => {});
        if (chrome) await chrome.close().catch(() => {});
        if (store) {
            try { store.close(); } catch { /* ignore */ }
        }
        await fsp.unlink(lockPath).catch(() => {});
        throw err;
    }
}

export async function start(): Promise<void> {
    const handle = await createDaemon();
    const onSignal = () => {
        void handle.stop();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
        await handle.waitStopped;
    } finally {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
    }
}
