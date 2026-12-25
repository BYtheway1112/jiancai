import path from 'node:path';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import type { Archive, Config, Entry, Method, Platform, Row } from '../contracts/index.js';
import { PORT } from '../contracts/index.js';
import type { FetchFn } from '../jobs/network.js';
import { JobScheduler } from '../jobs/scheduler.js';
import { computeDedupKey, defaultAdviceForReason, JobStore, type PlatformStates } from '../jobs/store.js';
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
    loadConfig,
    loadPairing,
    resolveInputPath,
    resolveOutputDir,
    resolveSourceRef,
    savePairing,
    sha256File,
    verifyAuthorizedTaskOutput,
    VERSION,
    type PairingState,
} from './security.js';
import { ChromeBridgeServer } from './ws.js';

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
        ): Promise<{ missingSource: boolean }> => {
            const task = store!.getTask(taskId);
            if (!task) throw new BridgeError('task_not_found', `Task "${taskId}" does not exist`);

            // Verify authorized output alias still points to the same real directory!
            await verifyAuthorizedTaskOutput(task.outputAlias, task.outputDir, task.kind, config);

            await scheduler.reconcileTask(taskId);

            let missingSource = false;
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
            } else if (task.kind === 'download_video') {
                if (!scheduler.hasTransientSources(taskId)) {
                    if (task.sourceRef) {
                        const raw = resolveSourceRef(task.sourceRef, config);
                        const existingItem = store!.getItem(taskId, 0);
                        const row = parseSourceStrict(archive, raw, existingItem?.entry.id);
                        scheduler.setTransientSources(taskId, [row]);
                    } else {
                        missingSource = true;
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
            return { missingSource: missingSource && remaining };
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

        const handleMethod = async (method: Method, args: Record<string, unknown>): Promise<unknown> => {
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
                        },
                        dependencies: tools,
                        storage,
                        platforms: platformStatus,
                        recentTasks: recent.map(t => ({
                            taskId: t.taskId,
                            state: t.state,
                            totalRows: store!.getItems(t.taskId).length,
                            updatedAt: t.updatedAt,
                        })),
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

                    return withSubmitLock(async () => {
                        const config = await getConfig();
                        const archive = await getArchive();
                        const { alias, dir: aliasRoot } = await resolveOutputDir(outputAlias, config, { create: true });

                        const rawSource = sourceRef ? resolveSourceRef(sourceRef, config) : url!;
                        const row = parseSourceStrict(archive, rawSource, expectedId);

                        const dedupKey = computeDedupKey({
                            kind: 'download_video',
                            workKey: row.key,
                            sourceHash: row.id ? null : computeDedupKey({ rawSource }),
                            expectedId: expectedId ?? null,
                            sourceRef: sourceRef ?? null,
                            outputAliasRoot: aliasRoot,
                        });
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
                            rows: [row],
                        });

                        if (!duplicate) {
                            scheduler.setTransientSources(task.taskId, [row]);
                            scheduler.enqueue(task.taskId);
                        } else if (task.state !== 'completed' && task.state !== 'running' && task.state !== 'queued') {
                            // A raw single URL lives only in memory. Re-submission can restore
                            // a lost source, but must not restart unrelated or permanent failures.
                            scheduler.setTransientSources(task.taskId, [row]);
                            const entry = store!.getItem(task.taskId, 0)?.entry;
                            if (entry?.status === 'failed' && entry.reason === 'need_source' && entry.key === row.key) {
                                const { nextStates, activeRateLimitedPlatforms } =
                                    computePreservedPlatformStatesOnResume(task.taskId, task.platformStates);
                                const cooling = activeRateLimitedPlatforms.has(row.platform);
                                store!.updateItem(task.taskId, 0, {
                                    status: cooling ? 'waiting' : 'pending',
                                    reason: cooling ? 'rate_limit' : null,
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
                            ...(duplicate ? { duplicate: true } : {}),
                        };
                    });
                }

                case 'archive_excel': {
                    const input = String(args.input);
                    const selection = normalizeSelection(
                        args.sheets as string[] | undefined,
                        args.rows as number[] | undefined,
                    );
                    const outputAlias = typeof args.output === 'string' ? args.output : undefined;
                    const dryRun = Boolean(args.dryRun);

                    const config = await getConfig();
                    const archive = await getArchive();
                    const resolvedInput = await resolveInputPath(input, config, { requireXlsx: true });
                    const { alias, dir } = await resolveOutputDir(outputAlias, config, { create: !dryRun });

                    if (path.join(dir,'归档索引.xlsx').normalize('NFC').toLowerCase() === resolvedInput.normalize('NFC').toLowerCase())
                        throw new BridgeError('input_output_conflict','归档索引与输入工作簿同名，请另选输出目录');
                    const beforeRead = await sha256File(resolvedInput);
                    const rows = await archive.readRows(resolvedInput, selection);
                    const preflight = await runPreflight(rows, dir, config, archive);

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
                        const dedupKey = computeDedupKey({
                            kind: 'archive_excel',
                            inputSha256,
                            selection: selection ?? null,
                            outputDir: dir,
                        });

                        const { task, duplicate, totalRows } = store!.createTaskOrGetDuplicate({
                            kind: 'archive_excel',
                            inputPath: resolvedInput,
                            inputSha256,
                            selection,
                            outputAlias: alias,
                            outputAliasRoot: dir,
                            outputDir: dir,
                            dedupKey,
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
                        if (task.state === 'running' || task.state === 'queued') {
                            throw new BridgeError('task_active', `Task "${taskId}" is already ${task.state}`);
                        }

                        const { missingSource } = await reloadTaskSourcesAndVerifyExisting(taskId, config, archive);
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
                        if (task.state === 'running' || task.state === 'queued') {
                            throw new BridgeError('task_active', `Task "${taskId}" is already ${task.state}`);
                        }

                        const { missingSource } = await reloadTaskSourcesAndVerifyExisting(taskId, config, archive);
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
                            } else if (item.entry.status === 'failed' && !PERMANENT_FAILURES.has(item.entry.reason ?? '')) {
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
