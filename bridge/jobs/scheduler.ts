import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fsp, {constants} from 'node:fs/promises';
import path from 'node:path';
import type { Archive, Config, Entry, Failure, Media, Platform, Row, TabTakenDetail } from '../contracts/index.js';
import {
    BridgeError,
    isAllowedMediaUrl,
    isExistingDir,
    isSplitTrackUrl,
    isSuspectedWatermarkUrl,
    redactSecrets,
    sha256File,
    verifyAuthorizedTaskOutput,
} from '../service/security.js';
import { ChromeBridgeServer, ChromeRequestError } from '../service/ws.js';
import { downloadDirectToPart, resolveShortLink, type FetchFn } from './network.js';
import { verifyImage } from '../archive/media.js';
import { commitImage } from '../archive/storage.js';
import {
    BROWSER_RESOURCE,
    defaultAdviceForReason,
    JobStore,
    isBatchTaskKind,
    type ItemRecord,
    type PlatformStates,
    type TaskRecord,
    type TaskState,
    type TaskSummary,
} from './store.js';

export type TransientRowSource = {
    page?: string;
    direct?: string;
    mediaUrls?: string[];
    mediaType?: 'video'|'image_gallery';
};

export type SchedulerOptions = {
    store: JobStore;
    chrome: ChromeBridgeServer;
    getArchive: () => Promise<Archive>;
    getConfig: () => Promise<Config>;
    fetchFn?: FetchFn;
    backoffBaseMs?: number;
    minFreeBytes?: number;
    maxRefreshRounds?: number;
    consecutiveDenialPauseThreshold?: number;
    revisionBatchInterval?: number;
    leaseTtlMs?: number;
    /** Optional test hook invoked immediately after archive.commit succeeds and before DB state is updated. */
    onAfterCommit?: (taskId: string, idx: number, relativePath: string) => void | Promise<void>;
};

const PERMANENT_FAILURES = new Set<string>([
    'deleted',
    'private',
    'id_conflict',
    'no_video',
    'unsupported',
    'need_source',
]);

const PLATFORM_PAUSE_REASONS = new Set<Failure>(['login', 'verification', 'restricted']);
// A CDN URL can be reachable from Node but still require the logged-in browser
// session. HTML challenges, expired signed responses and transient non-media
// responses must still get one browser-fetch attempt.
const BROWSER_FALLBACK_DOWNLOAD_KINDS = new Set(['auth_required', 'expired', 'invalid_media', 'transient']);
const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_DENIAL_THRESHOLD = 3;
const DEFAULT_REVISION_BATCH_INTERVAL = 25;
const MAX_TIMEOUT_MS = 2_147_483_647; // Max 32-bit signed int for setTimeout

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function canReuseAudio(taskAllowSilent: boolean, audioStatus?: Entry['audioStatus'] | null): boolean {
    return taskAllowSilent || audioStatus !== 'silent_allowed';
}
export function shouldEnterImageDirectBranch(mediaType: Row['mediaType'] | undefined, mediaUrls?: string[]): boolean {
    return mediaType === 'image_gallery' && Boolean(mediaUrls?.length);
}

function isReusableWorkKey(entry: { platform: Platform; id?: string; key: string }): boolean {
    if (!entry.id) return false;
    return entry.key === (entry.platform === 'dy' ? 'douyin:' : 'xiaohongshu:') + entry.id;
}

export function isTaskOwnedPartFile(taskId: string, fileName: string): boolean {
    const re = new RegExp(`^\\.jiancai-${escapeRegExp(taskId)}-\\d+-[0-9a-f]{12}\\.part$`);
    return re.test(fileName);
}

export class JobScheduler extends EventEmitter {
    private readonly options: SchedulerOptions;
    private readonly queue: string[] = [];
    private readonly pendingRequeue = new Set<string>();
    private readonly transientSources = new Map<string, Map<number, TransientRowSource>>();
    private readonly failedDirectUrlsByItem = new Map<string, Set<string>>();
    private readonly failedBrowserUrlsByItem = new Map<string, Set<string>>();
    private readonly rateLimitTimers = new Map<string, NodeJS.Timeout>();
    private readonly verifiedHistoryCache = new Map<string, Media>();
    private readonly cancelledTasks = new Set<string>();
    private readonly cancelReasons = new Map<string, string>();
    private readonly taskSettledWaiters = new Map<string, Array<() => void>>();
    private activeLeaseOwnerId: string | null = null;
    private activeTaskId: string | null = null;
    private pumping = false;
    private stopping = false;
    private activeAbort: AbortController | null = null;

    constructor(options: SchedulerOptions) {
        super();
        this.options = options;

        this.options.chrome.on('connected', () => {
            if (!this.stopping) {
                void this.onChromeConnected();
            }
        });
    }

    setTransientSources(taskId: string, rows: Row[]): void {
        const map = new Map<number, TransientRowSource>();
        rows.forEach((r, idx) => {
            if (r.page || r.direct || r.mediaUrls?.length) {
                map.set(idx, { ...(r.page ? { page: r.page } : {}), ...(r.direct ? { direct: r.direct } : {}), ...(r.mediaUrls?.length ? {mediaUrls: r.mediaUrls} : {}), ...(r.mediaType ? {mediaType: r.mediaType} : {}) });
            }
        });
        this.transientSources.set(taskId, map);
    }

    hasTransientSources(taskId: string): boolean {
        return this.transientSources.has(taskId);
    }

    enqueue(taskId: string): void {
        if (this.stopping) return;
        if (this.cancelledTasks.has(taskId)) return;
        const task = this.options.store.getTask(taskId);
        if (task?.state === 'cancelled') return;
        if (this.activeTaskId === taskId) {
            // Do NOT drop self-enqueue while currently active (e.g. mid-task WS reconnect or 429 timer)!
            this.pendingRequeue.add(taskId);
            return;
        }
        if (this.queue.includes(taskId)) return;
        this.queue.push(taskId);
        void this.pump();
    }

    getQueueSnapshot(): { activeTaskId: string | null; queuedTaskIds: string[] } {
        return {
            activeTaskId: this.activeTaskId,
            queuedTaskIds: [...this.queue],
        };
    }

    private clearTaskRateLimitTimers(taskId: string): void {
        for (const p of ['xhs', 'dy'] as Platform[]) {
            const key = `${taskId}:${p}`;
            const t = this.rateLimitTimers.get(key);
            if (t) {
                clearTimeout(t);
                this.rateLimitTimers.delete(key);
            }
        }
    }

    private resolveTaskSettled(taskId: string): void {
        const waiters = this.taskSettledWaiters.get(taskId);
        if (!waiters) return;
        this.taskSettledWaiters.delete(taskId);
        for (const w of waiters) w();
    }

    private waitForTaskSettled(taskId: string, waitMs: number): Promise<void> {
        if (this.activeTaskId !== taskId || waitMs <= 0) return Promise.resolve();
        return new Promise<void>(resolve => {
            const finish = () => {
                clearTimeout(timer);
                const list = this.taskSettledWaiters.get(taskId);
                if (list) {
                    const idx = list.indexOf(finish);
                    if (idx !== -1) list.splice(idx, 1);
                    if (list.length === 0) this.taskSettledWaiters.delete(taskId);
                }
                resolve();
            };
            const timer = setTimeout(finish, waitMs);
            timer.unref?.();
            const list = this.taskSettledWaiters.get(taskId) ?? [];
            list.push(finish);
            this.taskSettledWaiters.set(taskId, list);
        });
    }

    private finalizeCancelledTask(taskId: string): void {
        const reason = this.cancelReasons.get(taskId) ?? 'cancelled_by_user';
        this.cancelledTasks.delete(taskId);
        this.cancelReasons.delete(taskId);
        this.clearTaskRateLimitTimers(taskId);
        const items = this.options.store.getItems(taskId);
        for (const item of items) {
            this.failedDirectUrlsByItem.delete(taskId + ':' + item.idx);
            this.failedBrowserUrlsByItem.delete(taskId + ':' + item.idx);
        }
        this.transientSources.delete(taskId);
        this.options.store.updateTaskState(taskId, 'cancelled', {
            bumpRevision: true,
            stateReason: reason,
        });
        this.notifyRevision(taskId);
    }

    /**
     * Cooperative task cancellation:
     * - Queued/paused/interrupted tasks transition immediately to `cancelled`.
     * - Running tasks mark cancellation and stop at the next safe checkpoint without brutally killing an in-progress file write or commit.
     */
    async cancelTask(taskId: string, reason?: string, waitMs = 3_000): Promise<TaskSummary> {
        const task = this.options.store.getTask(taskId);
        if (!task) {
            throw new BridgeError('task_not_found', `Task "${taskId}" does not exist`);
        }
        if (task.state === 'cancelled') {
            return this.options.store.buildSummary(taskId);
        }
        if (task.state === 'completed' || task.state === 'partial' || task.state === 'failed') {
            throw new BridgeError('task_terminal', `Task "${taskId}" is already ${task.state} and cannot be cancelled`);
        }

        const safeReason = reason ? redactSecrets(reason).trim().slice(0, 128) || 'cancelled_by_user' : 'cancelled_by_user';
        this.clearTaskRateLimitTimers(taskId);
        this.pendingRequeue.delete(taskId);
        const qIdx = this.queue.indexOf(taskId);
        if (qIdx !== -1) {
            this.queue.splice(qIdx, 1);
        }

        if (this.activeTaskId !== taskId) {
            this.cancelReasons.set(taskId, safeReason);
            this.finalizeCancelledTask(taskId);
            return this.options.store.buildSummary(taskId);
        }

        // Cooperatively request stop at safe checkpoint (never kill active file writes mid-commit).
        this.cancelledTasks.add(taskId);
        this.cancelReasons.set(taskId, safeReason);
        await this.waitForTaskSettled(taskId, waitMs);
        return this.options.store.buildSummary(taskId);
    }

    async stop(): Promise<void> {
        this.stopping = true;
        this.activeAbort?.abort();
        for (const t of this.rateLimitTimers.values()) clearTimeout(t);
        this.rateLimitTimers.clear();
        this.queue.length = 0;
        this.pendingRequeue.clear();

        const start = Date.now();
        while (this.pumping && Date.now() - start < 5000) {
            await new Promise(r => setTimeout(r, 20));
        }

        if (this.activeLeaseOwnerId) {
            this.options.store.releaseLease(BROWSER_RESOURCE, this.activeLeaseOwnerId);
            this.activeLeaseOwnerId = null;
        }

        if (this.activeTaskId) {
            const task = this.options.store.getTask(this.activeTaskId);
            if (task && (task.state === 'running' || task.state === 'queued')) {
                this.options.store.updateTaskState(task.taskId, 'interrupted', { bumpRevision: true });
                this.notifyRevision(task.taskId);
            }
        }
        for (const taskId of [...this.taskSettledWaiters.keys()]) {
            this.resolveTaskSettled(taskId);
        }
        this.emit('stopped');
    }

    async waitForRevision(taskId: string, sinceRevision: number, waitMs: number): Promise<void> {
        const cappedWait = Math.min(Math.max(0, waitMs), 30_000);
        const task = this.options.store.getTask(taskId);
        if (!task || cappedWait <= 0) return;
        if (task.revision > sinceRevision) return;
        if (task.state === 'completed' || task.state === 'partial' || task.state === 'failed' || task.state === 'cancelled') return;

        await new Promise<void>(resolve => {
            const onRev = (changedTaskId: string) => {
                if (changedTaskId !== taskId) return;
                const latest = this.options.store.getTask(taskId);
                if (!latest || latest.revision > sinceRevision) {
                    cleanup();
                    resolve();
                }
            };
            const onStop = () => {
                cleanup();
                resolve();
            };
            const timer = setTimeout(() => {
                cleanup();
                resolve();
            }, cappedWait);
            timer.unref?.();

            const cleanup = () => {
                clearTimeout(timer);
                this.off('revision', onRev);
                this.off('stopped', onStop);
            };

            this.on('revision', onRev);
            this.on('stopped', onStop);
        });
    }

    private notifyRevision(taskId: string): void {
        this.emit('revision', taskId);
    }

    /**
     * Startup crash-window reconciliation:
     * 1. Marks previously running/queued tasks as interrupted.
     * 2. Reconciles pending commits ONLY after verifying the output alias still points to the same real directory.
     * 3. Cleans up ONLY task-owned temporary .part files (never arbitrary user .part files!).
     * 4. Reschedules any active 429 rate-limit timers for paused tasks.
     */
    async reconcileOnStartup(): Promise<{ reconciled: number; interruptedTasks: string[] }> {
        this.options.store.clearLeasesOnStartup();
        this.options.store.reconcileWsDiagnosticsOnStartup();
        const interrupted = this.options.store.markRunningTasksInterruptedOnStartup();
        const config = await this.options.getConfig();
        const pending = this.options.store.listPendingCommits();
        let reconciled = 0;

        if (pending.length > 0 || interrupted.length > 0) {
            const archive = await this.options.getArchive();
            for (const item of pending) {
                const task = this.options.store.getTask(item.taskId);
                if (!task) continue;
                try {
                    await verifyAuthorizedTaskOutput(task.outputAlias, task.outputDir, task.kind, config);
                } catch {
                    // Output alias revoked or replaced with symlink -> refuse to touch disk!
                    this.options.store.clearPendingCommit(task.taskId, item.idx);
                    continue;
                }
                const ok = await this.reconcilePendingCommitItem(task, item, archive);
                if (ok) reconciled += 1;
            }

            for (const task of interrupted) {
                try {
                    await verifyAuthorizedTaskOutput(task.outputAlias, task.outputDir, task.kind, config);
                    await this.cleanupTaskOwnedParts(task.taskId, task.outputDir, archive);
                } catch {
                    // Never touch disk when output alias authorization is invalid.
                }
            }
        }

        this.rescheduleRateLimitTimers();
        return { reconciled, interruptedTasks: interrupted.map(t => t.taskId) };
    }

    rescheduleRateLimitTimers(): void {
        const pausedTasks = this.options.store.listTasksByStates(['paused']);
        for (const task of pausedTasks) {
            for (const p of ['xhs', 'dy'] as Platform[]) {
                const ps = task.platformStates[p];
                if (ps?.state === 'paused' && ps.reason === 'rate_limit' && ps.resumeAfterMs) {
                    this.scheduleRateLimitWake(task.taskId, p, ps.resumeAfterMs);
                }
            }
        }
    }

    async reconcileTask(taskId: string): Promise<{ reconciled: number }> {
        const task = this.options.store.getTask(taskId);
        if (!task) return { reconciled: 0 };
        const config = await this.options.getConfig();
        await verifyAuthorizedTaskOutput(task.outputAlias, task.outputDir, task.kind, config);

        const archive = await this.options.getArchive();
        const items = this.options.store.getItems(taskId);
        let reconciled = 0;
        for (const item of items) {
            if (item.pendingCommitMedia) {
                if (await this.reconcilePendingCommitItem(task, item, archive)) {
                    reconciled += 1;
                }
            }
        }
        return { reconciled };
    }

    private async reconcilePendingCommitItem(task: TaskRecord, item: ItemRecord, archive: Archive): Promise<boolean> {
        const media = item.pendingCommitMedia;
        if (!media) return false;


        if (!(await isExistingDir(task.outputDir))) {
            this.options.store.clearPendingCommit(task.taskId, item.idx);
            return false;
        }

        let platformDir: string;
        try {
            platformDir = await archive.directory(task.outputDir, item.entry.platform);
        } catch {
            this.options.store.clearPendingCommit(task.taskId, item.idx);
            return false;
        }

        if (item.pendingCommitPart && path.dirname(item.pendingCommitPart) === platformDir &&
            isTaskOwnedPartFile(task.taskId, path.basename(item.pendingCommitPart))) {
            await fsp.unlink(item.pendingCommitPart).catch(() => {});
        }
        const matchedRelPath = await this.findCommittedFileByMedia(task.outputDir, platformDir, item.entry, media, archive);
        if (matchedRelPath) {
            this.options.store.updateItem(
                task.taskId,
                item.idx,
                {
                    status: 'downloaded',
                    relativePath: matchedRelPath,
                    media,
                    route: item.pendingCommitRoute ?? 'direct',
                    reason: null,
                    stage: null,
                    advice: null,
                    clearPendingCommit: true,
                },
                true,
            );
            const updated = this.options.store.getItem(task.taskId, item.idx);
            if (updated) {
                await archive.append(task.outputDir, updated.entry).catch(() => {});
            }
            this.notifyRevision(task.taskId);
            return true;
        }

        this.options.store.clearPendingCommit(task.taskId, item.idx);
        return false;
    }

    private async findCommittedFileByMedia(
        rootDir: string,
        platformDir: string,
        entry: Entry,
        media: Media,
        archive: Archive,
    ): Promise<string | undefined> {
        let dirEntries: string[];
        try {
            dirEntries = await fsp.readdir(platformDir);
        } catch {
            return undefined;
        }

        const idPrefix = entry.id ? `${entry.id}_` : '';
        const sorted = dirEntries
            .filter(name => !name.endsWith('.part'))
            .sort((a, b) => {
                const aMatch = idPrefix && a.startsWith(idPrefix) ? 0 : 1;
                const bMatch = idPrefix && b.startsWith(idPrefix) ? 0 : 1;
                return aMatch - bMatch;
            });

        for (const name of sorted) {
            const fullPath = path.join(platformDir, name);
            try {
                const st = await fsp.lstat(fullPath);
                if (st.isSymbolicLink() || !st.isFile() || st.size !== media.bytes) continue;
                const digest = await sha256File(fullPath);
                if (digest !== media.sha256) continue;
                const relativePath = path.relative(rootDir, fullPath).split(path.sep).join('/');
                const candidate: Entry = {
                    ...entry,
                    status: 'downloaded',
                    relativePath,
                    media,
                };
                if (await archive.reusable(rootDir, candidate)) {
                    return relativePath;
                }
            } catch {
                // Continue scanning other candidates
            }
        }
        return undefined;
    }

    /**
     * Strictly removes ONLY `.jiancai-<taskId>-<idx>-<hex>.part` files created by this task.
     * Never deletes arbitrary user `.part` files!
     */
    private async cleanupTaskOwnedParts(taskId: string, rootDir: string, archive: Archive): Promise<void> {
        if (!(await isExistingDir(rootDir))) return;
        for (const platform of ['xhs', 'dy'] as Platform[]) {
            try {
                const dir = await archive.directory(rootDir, platform);
                const files = await fsp.readdir(dir);
                for (const name of files) {
                    if (isTaskOwnedPartFile(taskId, name)) {
                        await fsp.unlink(path.join(dir, name)).catch(() => {});
                    }
                }
            } catch {
                // Ignore missing subdirs
            }
        }
    }

    private async onChromeConnected(): Promise<void> {
        // Wake up offline-waiting rows whose OWN platform is NOT paused, even if the OTHER platform IS paused!
        const candidates = this.options.store.listTasksByStates(['paused', 'running']);
        for (const task of candidates) {
            const items = this.options.store.getItems(task.taskId);
            const wokenItems = items.filter(i => {
                if (i.entry.status !== 'waiting' || i.entry.reason !== 'offline') return false;
                const pState = task.platformStates[i.entry.platform];
                return pState?.state !== 'paused';
            });
            if (!wokenItems.length) continue;

            for (const item of wokenItems) {
                this.options.store.updateItem(task.taskId, item.idx, {
                    status: 'pending',
                    reason: null,
                    stage: null,
                    advice: null,
                });
            }
            if (task.state === 'paused') {
                this.options.store.updateTaskState(task.taskId, 'queued', { bumpRevision: true });
                this.notifyRevision(task.taskId);
            }
            this.enqueue(task.taskId);
        }
    }

    scheduleRateLimitWake(taskId: string, platform: Platform, resumeAfterMs: number): void {
        const timerKey = `${taskId}:${platform}`;
        const prev = this.rateLimitTimers.get(timerKey);
        if (prev) clearTimeout(prev);

        const remainingMs = resumeAfterMs - Date.now();
        if (remainingMs <= 0) {
            this.onRateLimitExpired(taskId, platform);
            return;
        }

        // Preserve full Retry-After without truncating; chunk timers exceeding 32-bit setTimeout limit.
        const stepMs = Math.min(remainingMs, MAX_TIMEOUT_MS);
        const timer = setTimeout(() => {
            this.rateLimitTimers.delete(timerKey);
            if (this.stopping) return;
            if (Date.now() < resumeAfterMs) {
                this.scheduleRateLimitWake(taskId, platform, resumeAfterMs);
                return;
            }
            this.onRateLimitExpired(taskId, platform);
        }, stepMs);
        timer.unref?.();
        this.rateLimitTimers.set(timerKey, timer);
    }

    private onRateLimitExpired(taskId: string, platform: Platform): void {
        if (this.stopping) return;
        const t = this.options.store.getTask(taskId);
        if (!t) return;
        const ps = t.platformStates[platform];
        if (!ps || ps.state !== 'paused' || ps.reason !== 'rate_limit') return;
        if (ps.resumeAfterMs && Date.now() < ps.resumeAfterMs) {
            this.scheduleRateLimitWake(taskId, platform, ps.resumeAfterMs);
            return;
        }

        const states: PlatformStates = {
            ...t.platformStates,
            [platform]: { state: 'running', consecutiveDenials: 0 },
        };
        const items = this.options.store.getItems(taskId);
        let wokeAny = false;
        for (const it of items) {
            if (it.entry.platform === platform && it.entry.status === 'waiting' && it.entry.reason === 'rate_limit') {
                this.options.store.updateItem(taskId, it.idx, {
                    status: 'pending',
                    reason: null,
                    stage: null,
                    advice: null,
                });
                wokeAny = true;
            } else if (it.entry.platform === platform && it.entry.status === 'pending') {
                wokeAny = true;
            }
        }
        this.options.store.updatePlatformStates(taskId, states, true);
        if (wokeAny) {
            if (t.state === 'paused') {
                this.options.store.updateTaskState(taskId, 'queued', { bumpRevision: true });
            }
            this.enqueue(taskId);
        }
        this.notifyRevision(taskId);
    }

    private async pump(): Promise<void> {
        if (this.pumping || this.stopping) return;
        this.pumping = true;
        try {
            while (!this.stopping && this.queue.length > 0) {
                const taskId = this.queue.shift()!;
                this.pendingRequeue.delete(taskId);
                if (this.cancelledTasks.has(taskId)) {
                    this.finalizeCancelledTask(taskId);
                    this.resolveTaskSettled(taskId);
                    continue;
                }
                const preTask = this.options.store.getTask(taskId);
                if (!preTask || preTask.state === 'cancelled') {
                    this.resolveTaskSettled(taskId);
                    continue;
                }
                this.activeTaskId = taskId;
                this.activeAbort = new AbortController();
                try {
                    await this.runTask(taskId, this.activeAbort.signal);
                } catch (err) {
                    if (!this.stopping) {
                        const task = this.options.store.getTask(taskId);
                        if (task && (task.state === 'running' || task.state === 'queued')) {
                            if (err instanceof BridgeError && err.code === 'unauthorized_output') {
                                this.options.store.saveReportError(taskId, err.message, false);
                            }
                            this.options.store.updateTaskState(taskId, 'failed', { bumpRevision: true });
                            this.notifyRevision(taskId);
                        }
                    }
                } finally {
                    this.activeTaskId = null;
                    this.activeAbort = null;
                    this.resolveTaskSettled(taskId);
                    const latest = this.options.store.getTask(taskId);
                    if (
                        this.pendingRequeue.delete(taskId) &&
                        !this.stopping &&
                        latest?.state !== 'cancelled' &&
                        !this.cancelledTasks.has(taskId) &&
                        !this.queue.includes(taskId)
                    ) {
                        this.queue.push(taskId);
                    }
                }
            }
        } finally {
            this.pumping = false;
        }
    }

    private async runTask(taskId: string, signal: AbortSignal): Promise<void> {
        const task = this.options.store.getTask(taskId);
        if (!task) return;

        const config = await this.options.getConfig();
        // Verify output alias is still authorized & un-symlinked BEFORE touching disk!
        await verifyAuthorizedTaskOutput(task.outputAlias, task.outputDir, task.kind, config);
        await fsp.mkdir(task.outputDir, { recursive: true });
        // Preserve pre-existing reports before this task first writes to its authorized batch directory.
        if (!task.reportIndex) {
            for (const name of ['归档索引.xlsx','归档索引.csv','失败清单.csv','manifest.jsonl']) {
                const file = path.join(task.outputDir,name);
                try {
                    const st = await fsp.lstat(file);
                    if (!st.isFile() || st.nlink !== 1) throw new BridgeError('unsafe_report','请移除报告位置上的链接或特殊文件');
                    await fsp.copyFile(file,file+'.'+taskId+'.bak',constants.COPYFILE_EXCL);
                } catch (error) {
                    if (!['ENOENT','EEXIST'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
                }
            }
        }

        const archive = await this.options.getArchive();

        // Transition to running (preserving any platform still paused!)
        const platformStates: PlatformStates = { ...task.platformStates };
        for (const p of Object.keys(platformStates) as Platform[]) {
            if (platformStates[p]?.state === 'idle') {
                platformStates[p] = { ...platformStates[p]!, state: 'running' };
            }
        }
        this.options.store.updateTaskState(taskId, 'running', { bumpRevision: true, platformStates });
        this.notifyRevision(taskId);

        // Load the new isolated batch directory plus legacy alias-root history.
        // v0.9.0 writes every new batch below a dedicated directory, while old
        // releases may still have manifest/report files directly under the alias.
        let historyEntries: Entry[] = [];
        const historyRoots = new Set<string>([task.outputDir]);
        if (isBatchTaskKind(task.kind)) {
            const legacyRoot = config.outputs[task.outputAlias];
            if (legacyRoot) historyRoots.add(path.resolve(legacyRoot));
            for (const prior of this.options.store.listTasksByOutputAlias(task.outputAlias)) {
                if (isBatchTaskKind(prior.kind)) historyRoots.add(prior.outputDir);
            }
        }
        for (const root of historyRoots) {
            if (!(await isExistingDir(root))) continue;
            try {
                const loaded = await archive.history(root);
                for (const entry of loaded) {
                    if (root !== task.outputDir && entry.relativePath) {
                        const internal = entry as Entry & {__sourceRoot?: string; __sourceRelativePath?: string};
                        internal.__sourceRoot = root;
                        internal.__sourceRelativePath = entry.relativePath;
                    }
                    historyEntries.push(entry);
                }
            } catch {
                // A malformed historical report must not block the current task.
            }
        }
        // Only index historical candidates with a real work ID (NEVER cross-workbook sheet:row!).
        const historyByKey = new Map<string, Entry[]>();
        const historyBySha = new Map<string, Entry>();
        for (const h of historyEntries) {
            if (!h.relativePath || !h.media?.sha256) continue;
            if (isReusableWorkKey(h)) {
                const list = historyByKey.get(h.key) ?? [];
                list.push(h);
                historyByKey.set(h.key, list);
            }
            if (!historyBySha.has(h.media.sha256)) {
                historyBySha.set(h.media.sha256, h);
            }
        }

        // Track verified entries already confirmed in this batch (by ID-bearing key and by sha256)
        const batchByKey = new Map<string, Entry>();
        const batchBySha = new Map<string, Entry>();
        const initialItems = this.options.store.getItems(taskId);
        for (const item of initialItems) {
            if ((item.entry.status === 'downloaded' || item.entry.status === 'reused') && item.entry.relativePath && item.entry.media?.sha256) {
                if (isReusableWorkKey(item.entry)) batchByKey.set(item.entry.key, item.entry);
                batchBySha.set(item.entry.media.sha256, item.entry);
            }
        }

        const batchInterval = this.options.revisionBatchInterval ?? DEFAULT_REVISION_BATCH_INTERVAL;
        let processedSinceBump = 0;
        const warmupRemaining = new Set<Platform>(['xhs', 'dy']);

        // Loop passes so mid-task WS reconnects / 429 expirations run immediately without stalling.
        while (!signal.aborted && !this.stopping && !this.cancelledTasks.has(taskId)) {
            const passItems = this.options.store.getItems(taskId);
            const currentTaskBeforePass = this.options.store.getTask(taskId)!;
            const order = this.buildInterleavedOrder(passItems, currentTaskBeforePass.platformStates);
            if (!order.length) break;

            let didWorkInPass = false;
            for (const idx of order) {
                if (this.cancelledTasks.has(taskId)) {
                    this.finalizeCancelledTask(taskId);
                    return;
                }
                if (signal.aborted || this.stopping) {
                    this.options.store.updateTaskState(taskId, 'interrupted', { bumpRevision: true });
                    this.notifyRevision(taskId);
                    return;
                }

                const currentTask = this.options.store.getTask(taskId)!;
                const item = this.options.store.getItem(taskId, idx);
                if (!item || item.entry.status !== 'pending') continue;

                const pState = currentTask.platformStates[item.entry.platform];
                if (pState?.state === 'paused') {
                    if (pState.reason === 'rate_limit' && pState.resumeAfterMs && Date.now() >= pState.resumeAfterMs) {
                        const updatedStates: PlatformStates = {
                            ...currentTask.platformStates,
                            [item.entry.platform]: { state: 'running', consecutiveDenials: 0 },
                        };
                        this.options.store.updatePlatformStates(taskId, updatedStates, true);
                        this.notifyRevision(taskId);
                    } else {
                        continue;
                    }
                }

                didWorkInPass = true;
                await this.processItem(taskId, currentTask, item, {
                    archive,
                    config,
                    batchByKey,
                    batchBySha,
                    historyByKey,
                    historyBySha,
                    signal,
                });

                if (this.cancelledTasks.has(taskId)) {
                    this.finalizeCancelledTask(taskId);
                    return;
                }

                processedSinceBump += 1;
                const justFinishedWarmup = warmupRemaining.delete(item.entry.platform);
                if (justFinishedWarmup || processedSinceBump >= batchInterval) {
                    processedSinceBump = 0;
                    const latest = this.options.store.getTask(taskId)!;
                    this.options.store.updateTaskState(taskId, latest.state, { bumpRevision: true });
                    this.notifyRevision(taskId);
                }
            }

            if (!didWorkInPass) break;
        }

        if (this.cancelledTasks.has(taskId)) {
            this.finalizeCancelledTask(taskId);
            return;
        }
        if (signal.aborted || this.stopping) {
            this.options.store.updateTaskState(taskId, 'interrupted', { bumpRevision: true });
            this.notifyRevision(taskId);
            return;
        }

        await this.finalizeTask(taskId, archive);
    }

    private buildInterleavedOrder(items: ItemRecord[], platformStates: PlatformStates): number[] {
        const byPlatform: Record<Platform, number[]> = { xhs: [], dy: [] };
        const now = Date.now();
        for (const item of items) {
            if (item.entry.status !== 'pending') continue;
            const ps = platformStates[item.entry.platform];
            if (ps?.state === 'paused') {
                if (!(ps.reason === 'rate_limit' && ps.resumeAfterMs && now >= ps.resumeAfterMs)) {
                    continue;
                }
            }
            byPlatform[item.entry.platform].push(item.idx);
        }
        const result: number[] = [];
        let xi = 0;
        let di = 0;
        while (xi < byPlatform.xhs.length || di < byPlatform.dy.length) {
            if (xi < byPlatform.xhs.length) result.push(byPlatform.xhs[xi++]);
            if (di < byPlatform.dy.length) result.push(byPlatform.dy[di++]);
        }
        return result;
    }

    /**
     * Re-verifies an unconfirmed historical manifest candidate with archive.verify() on first reuse,
     * defeating forged old manifest.jsonl entries pointing to non-video / tampered files.
     */
    private async verifyHistoricalCandidate(
        outputDir: string,
        cand: Entry,
        rowForVerify: Row,
        archive: Archive,
        config: Config,
    ): Promise<boolean> {
        if (!cand.relativePath || !cand.media?.sha256) return false;
        const internal = cand as Entry & {__sourceRoot?: string; __sourceRelativePath?: string};
        const sourceRoot = internal.__sourceRoot || outputDir;
        const sourceRelativePath = internal.__sourceRelativePath || cand.relativePath;
        const sourceCandidate = sourceRoot === outputDir
            ? cand
            : {...cand, relativePath: sourceRelativePath};
        if (!(await archive.reusable(sourceRoot, sourceCandidate))) return false;

        const fullPath = path.resolve(sourceRoot, sourceRelativePath);
        const cacheKey = JSON.stringify([fullPath,cand.media.sha256,rowForVerify.duration,rowForVerify.hasAudio]);
        const cached = this.verifiedHistoryCache.get(cacheKey);
        if (cached) { cand.media = cached; return true; }

        try {
            const verified = await archive.verify(fullPath, rowForVerify, config);
            if (verified.bytes !== cand.media.bytes || verified.sha256 !== cand.media.sha256) {
                return false;
            }
            cand.media = verified;
            this.verifiedHistoryCache.set(cacheKey, verified);
            return true;
        } catch {
            return false;
        }
    }

    private async processItem(
        taskId: string,
        task: TaskRecord,
        item: ItemRecord,
        ctx: {
            archive: Archive;
            config: Config;
            batchByKey: Map<string, Entry>;
            batchBySha: Map<string, Entry>;
            historyByKey: Map<string, Entry[]>;
            historyBySha: Map<string, Entry>;
            signal: AbortSignal;
        },
    ): Promise<void> {
        const { archive, config, batchByKey, batchBySha, historyByKey, historyBySha, signal } = ctx;
        const entry = item.entry;

        const source = this.transientSources.get(taskId)?.get(item.idx);
        const directUrl = source?.direct;
        const pageUrl = source?.page;

        const rowForArchive: Row = {
            platform: entry.platform,
            sheet: entry.sheet,
            row: entry.row,
            ...(entry.id ? { id: entry.id } : {}),
            key: entry.key,
            title: entry.title,
            author: entry.author,
            ...(entry.duration !== undefined ? { duration: entry.duration } : {}),
            ...(entry.hasAudio !== undefined ? { hasAudio: entry.hasAudio } : {}),
            ...(entry.mediaType ? {mediaType: entry.mediaType} : {}),
            ...(entry.mediaUrls ? {mediaUrls: entry.mediaUrls} : {}),
            ...(pageUrl ? { page: pageUrl } : {}),
            ...(directUrl ? { direct: directUrl } : {}),
        };
        if (task.allowSilent) rowForArchive.hasAudio = false;
        const mediaUrls = source?.mediaUrls || rowForArchive.mediaUrls;

        // Global verified cache is checked before task-local history. The cache is
        // invalidated on any missing, size-mismatched, or hash-mismatched source.
        if (!task.forceRedownload && isReusableWorkKey(entry) && (task.kind === 'archive_manifest' || task.kind === 'archive_excel' || task.kind === 'download_media' || task.kind === 'download_video')) {
            const cached = this.options.store.getMediaCache(entry.key);
            if (cached && canReuseAudio(task.allowSilent === true, cached.audioStatus)) {
                try {
                    const st = await fsp.lstat(cached.filePath);
                    const hash = st.isFile() && st.size === cached.bytes ? await sha256File(cached.filePath) : '';
                    if (st.isFile() && st.size === cached.bytes && hash.toLowerCase() === cached.sha256.toLowerCase()) {
                        const rel = cached.relativePath;
                        const target = path.join(task.outputDir, rel);
                        await fsp.mkdir(path.dirname(target), {recursive: true});
                        await fsp.copyFile(cached.filePath, target, constants.COPYFILE_FICLONE).catch(async () => { await fsp.copyFile(cached.filePath, target); });
                        const reused: Entry = {...entry, relativePath: rel, media: cached.media, metadata: cached.metadata, audioStatus: cached.audioStatus, status: 'reused', route: 'cache', ...(cached.sourceTaskId ? {reusedFromTaskId: cached.sourceTaskId} : {}), reusedFromPath: cached.filePath};
                        this.options.store.updateItem(taskId, item.idx, {status: 'reused', relativePath: rel, media: cached.media, metadata: cached.metadata ?? null, audioStatus: cached.audioStatus ?? null, route: 'cache', reusedFromTaskId: cached.sourceTaskId ?? null, reusedFromPath: cached.filePath, reason: null, stage: null, advice: null});
                        const updated = this.options.store.getItem(taskId, item.idx);
                        if (updated) await archive.append(task.outputDir, updated.entry);
                        return;
                    }
                    this.options.store.deleteMediaCache(entry.key);
                } catch { this.options.store.deleteMediaCache(entry.key); }
            }
        }

        // 1. Check in-batch verified reuse by ID-bearing work key (NEVER by sheet:row!)
        if (!task.forceRedownload && isReusableWorkKey(entry)) {
            const batchReuse = batchByKey.get(entry.key);
            if (batchReuse && batchReuse.relativePath && batchReuse.media) {
                if (canReuseAudio(task.allowSilent === true, batchReuse.audioStatus) && await archive.reusable(task.outputDir, batchReuse)) {
                    await this.markReused(taskId, item.idx, batchReuse, task.outputDir, archive);
                    return;
                }
                batchByKey.delete(entry.key);
            }
        }

        // 2. Check historical verified reuse ONLY for ID-bearing work keys, with media verify on first reuse!
        if (!task.forceRedownload && isReusableWorkKey(entry)) {
            const histCandidates = historyByKey.get(entry.key) ?? [];
            for (const cand of histCandidates) {
                if (canReuseAudio(task.allowSilent === true, cand.audioStatus) && await this.verifyHistoricalCandidate(task.outputDir, cand, rowForArchive, archive, config)) {
                    await this.markReused(taskId, item.idx, cand, task.outputDir, archive);
                    batchByKey.set(entry.key, cand);
                    if (cand.media?.sha256) batchBySha.set(cand.media.sha256, cand);
                    return;
                }
            }
        }

        // 2.5 Cross-task idempotency by (platform, work_id): never duplicate-download work already active or archived in another task
        if (!task.forceRedownload && await this.skipIfCrossTaskDuplicate(taskId, item.idx, rowForArchive, task.outputDir, archive, task.allowSilent === true)) {
            return;
        }

        if (!directUrl && !pageUrl) {
            this.options.store.updateItem(taskId, item.idx, {
                status: 'failed',
                reason: 'need_source',
                stage: 'resolve',
                advice: defaultAdviceForReason('need_source'),
            });
            return;
        }

        if (shouldEnterImageDirectBranch(rowForArchive.mediaType || source?.mediaType, mediaUrls)) {
            const urls = mediaUrls || [];
            if (!urls.length) {
                this.options.store.updateItem(taskId, item.idx, {status: 'failed', reason: 'need_source', stage: 'resolve', advice: defaultAdviceForReason('need_source')});
                return;
            }
            try {
                let first: {relativePath: string; media: Media} | undefined;
                const failedImages: number[] = [];
                for (let imageIndex = 0; imageIndex < urls.length; imageIndex += 1) {
                    const imageKey = `${entry.key}:image-${imageIndex + 1}`;
                    const cached = !task.forceRedownload ? this.options.store.getMediaCache(imageKey) : undefined;
                    if (cached && canReuseAudio(task.allowSilent === true, cached.audioStatus)) {
                        try {
                            const cachedStat = await fsp.lstat(cached.filePath);
                            const cachedHash = cachedStat.isFile() && cachedStat.size === cached.bytes ? await sha256File(cached.filePath) : '';
                            if (cachedStat.isFile() && cachedStat.size === cached.bytes && cachedHash.toLowerCase() === cached.sha256.toLowerCase()) {
                                const relativePath = cached.relativePath;
                                const target = path.join(task.outputDir, relativePath);
                                await fsp.mkdir(path.dirname(target), {recursive: true});
                                if (path.resolve(cached.filePath) !== path.resolve(target)) {
                                    await fsp.copyFile(cached.filePath, target, constants.COPYFILE_FICLONE).catch(async () => { await fsp.copyFile(cached.filePath, target); });
                                }
                                const imageEntry: Entry = {...entry, key: imageKey, row: entry.row, relativePath, media: cached.media, status: 'reused', route: 'cache', metadata: cached.metadata};
                                await archive.append(task.outputDir, imageEntry);
                                if (!first) first = {relativePath, media: cached.media};
                                continue;
                            }
                            this.options.store.deleteMediaCache(imageKey);
                        } catch {
                            this.options.store.deleteMediaCache(imageKey);
                        }
                    }
                    const imageUrl = urls[imageIndex];
                    try {
                        const platformDir = await archive.directory(task.outputDir, entry.platform);
                        const partPath = path.join(platformDir, `.jiancai-${taskId}-${item.idx}-${imageIndex}-${crypto.randomBytes(6).toString('hex')}.part`);
                        const response = await (this.options.fetchFn || globalThis.fetch)(imageUrl, {redirect: 'error', cache: 'no-store'});
                        if (!response.ok || !response.body) throw new Error('image_download_failed');
                        await fsp.writeFile(partPath, Buffer.from(await response.arrayBuffer()), {flag: 'wx', mode: 0o600});
                        const media = await verifyImage(partPath, config, task.convertWebpToPng !== false);
                        const relativePath = await commitImage(task.outputDir, partPath, rowForArchive, media, imageIndex + 1);
                        if (!first) first = {relativePath, media};
                        const imageEntry: Entry = {...entry, key: imageKey, row: entry.row, relativePath, media, status: 'downloaded', route: 'refresh', metadata: rowForArchive.metadata};
                        await archive.append(task.outputDir, imageEntry);
                        this.options.store.upsertMediaCache({workKey: imageKey, filePath: path.join(task.outputDir, relativePath), relativePath, bytes: media.bytes, sha256: media.sha256, media, metadata: rowForArchive.metadata, sourceTaskId: taskId});
                    } catch {
                        failedImages.push(imageIndex + 1);
                    }
                }
                if (!first) throw new Error('image_download_failed');
                this.options.store.updateItem(taskId, item.idx, {
                    status: failedImages.length ? 'failed' : 'downloaded',
                    relativePath: first.relativePath,
                    media: first.media,
                    metadata: rowForArchive.metadata ?? null,
                    route: failedImages.length ? 'refresh' : 'refresh',
                    reason: failedImages.length ? 'blocked_download' : null,
                    reasonDetail: failedImages.length ? `image_failed:${failedImages.join(',')}` : null,
                    stage: failedImages.length ? 'download' : null,
                    advice: failedImages.length ? defaultAdviceForReason('blocked_download') : null,
                });
                const updated = this.options.store.getItem(taskId, item.idx);
                if (updated) await archive.append(task.outputDir, updated.entry);
                return;
            } catch {
                this.options.store.updateItem(taskId, item.idx, {status: 'failed', reason: 'blocked_download', stage: 'download', advice: defaultAdviceForReason('blocked_download')});
                return;
            }
        }

        // Track already-expired / failed URLs in memory per item across retries & offline wakes (never persisted to DB)
        const itemFailKey = `${taskId}:${item.idx}`;
        let failedDirectUrls = this.failedDirectUrlsByItem.get(itemFailKey);
        if (!failedDirectUrls) {
            failedDirectUrls = new Set<string>();
            this.failedDirectUrlsByItem.set(itemFailKey, failedDirectUrls);
        }
        let failedBrowserUrls = this.failedBrowserUrlsByItem.get(itemFailKey);
        if (!failedBrowserUrls) {
            failedBrowserUrls = new Set<string>();
            this.failedBrowserUrlsByItem.set(itemFailKey, failedBrowserUrls);
        }

        // 3. Try row's direct link first — UNLESS it hits known suspected watermark or split-track rules!
        let sawSuspectedWatermark = false;
        let sawSplitTrackOnly = false;
        const directNeedsRefresh = directUrl
            ? (isSuspectedWatermarkUrl(directUrl, entry.platform) || isSplitTrackUrl(directUrl))
            : false;

        if (directUrl && isSuspectedWatermarkUrl(directUrl, entry.platform)) {
            sawSuspectedWatermark = true;
        }
        if (directUrl && isSplitTrackUrl(directUrl)) {
            sawSplitTrackOnly = true;
        }

        if (directUrl && !directNeedsRefresh && !failedDirectUrls.has(directUrl) && isAllowedMediaUrl(directUrl, entry.platform)) {
            const directOutcome = await this.tryDownloadAndCommit({
                taskId,
                task,
                idx: item.idx,
                row: rowForArchive,
                route: 'direct',
                downloadToPart: async partPath => {
                    const res = await downloadDirectToPart(directUrl, entry.platform, partPath, {
                        fetchFn: this.options.fetchFn,
                        backoffBaseMs: this.options.backoffBaseMs,
                        minFreeBytes: this.options.minFreeBytes,
                        signal,
                    });
                    if (!res.ok) {
                        if (res.kind === 'expired' || res.kind === 'auth_required' || res.kind === 'invalid_media' || res.kind === 'out_of_scope') {
                            failedDirectUrls.add(directUrl);
                        }
                        if (res.kind === 'rate_limit') {
                            return { ok: false, kind: 'rate_limit', retryAfter: res.retryAfter, message: res.message };
                        }
                        if (res.kind === 'insufficient_space') {
                            return { ok: false, kind: 'insufficient_space', message: res.message };
                        }
                        return { ok: false, kind: 'retry_refresh', message: res.message };
                    }
                    return { ok: true, bytes: res.bytes };
                },
                archive,
                config,
                batchByKey,
                batchBySha,
                historyBySha,
            });

            if (directOutcome.kind === 'committed') {
                this.resetPlatformDenials(taskId, entry.platform);
                return;
            }
            if (directOutcome.kind === 'unverified') {
                return;
            }
            if (directOutcome.kind === 'insufficient_space') {
                this.pausePlatform(taskId, entry.platform, 'restricted', '磁盘可用空间不足，清理后调用 resume_task');
                this.options.store.updateItem(taskId, item.idx, {
                    status: 'waiting',
                    reason: 'restricted',
                    stage: 'download',
                    advice: '磁盘可用空间不足，清理后调用 resume_task',
                }, true);
                this.notifyRevision(taskId);
                return;
            }
            if (directOutcome.kind === 'rate_limit') {
                this.handlePlatformRateLimit(taskId, item.idx, entry.platform, directOutcome.retryAfter);
                return;
            }
        }

        // 4. Refresh via paired Chrome extension (up to maxRefreshRounds = 3)
        if (!pageUrl) {
            if (sawSuspectedWatermark) {
                this.options.store.updateItem(taskId, item.idx, {
                    status: 'waiting',
                    reason: 'watermark_choice',
                    stage: 'resolve',
                    advice: defaultAdviceForReason('watermark_choice'),
                });
                return;
            }
            this.options.store.updateItem(taskId, item.idx, {
                status: 'failed',
                reason: sawSplitTrackOnly ? 'unsupported' : 'need_source',
                stage: 'resolve',
                advice: defaultAdviceForReason(sawSplitTrackOnly ? 'unsupported' : 'need_source'),
            });
            return;
        }

        // Resolve short links with validated hops first (service-side)
        let resolvedPage: string;
        try {
            const hopRes = await resolveShortLink(pageUrl, entry.platform, entry.id, {
                fetchFn: this.options.fetchFn,
                signal,
            });
            resolvedPage = hopRes.page;
            if (!rowForArchive.id && hopRes.resolvedId) {
                rowForArchive.id = hopRes.resolvedId;
                const newKey = `${entry.platform === 'dy' ? 'douyin' : 'xiaohongshu'}:${hopRes.resolvedId}`;
                rowForArchive.key = newKey;
                this.options.store.updateItem(taskId, item.idx, { id: hopRes.resolvedId, key: newKey });
                if (await this.skipIfCrossTaskDuplicate(taskId, item.idx, rowForArchive, task.outputDir, archive, task.allowSilent === true)) {
                    return;
                }
            }
        } catch (err: unknown) {
            const code = err instanceof BridgeError ? err.code : 'blocked_download';
            const reason: Failure = code === 'id_conflict' ? 'id_conflict' : code === 'out_of_scope' ? 'unsupported' : 'blocked_download';
            this.options.store.updateItem(taskId, item.idx, {
                status: 'failed',
                reason,
                stage: 'resolve',
                advice: defaultAdviceForReason(reason),
            });
            return;
        }

        const maxRounds = this.options.maxRefreshRounds ?? DEFAULT_MAX_ROUNDS;
        let rounds = item.entry.rounds ?? 0;
        let lastDownloadDetail: string | undefined;

        while (rounds < maxRounds) {
            if (signal.aborted || this.stopping || this.cancelledTasks.has(taskId)) return;

            if (!this.options.chrome.connected) {
                this.options.store.updateItem(taskId, item.idx, {
                    status: 'waiting',
                    reason: 'offline',
                    stage: 'resolve',
                    advice: defaultAdviceForReason('offline'),
                }, true);
                this.notifyRevision(taskId);
                return;
            }

            rounds += 1;
            this.options.store.updateItem(taskId, item.idx, { rounds });

            // Acquire persistent browser resource lease so only one holder drives Chrome at a time.
            const leaseOwnerId = crypto.randomUUID();
            const leaseTtlMs = this.options.leaseTtlMs ?? 90_000;
            const leaseAttempt = this.options.store.acquireLease({
                resource: BROWSER_RESOURCE,
                ownerId: leaseOwnerId,
                taskId,
                agentId: task.agentId,
                holderKind: 'scheduler',
                owner: task.owner,
                ttlMs: leaseTtlMs,
            });
            if (!leaseAttempt.acquired) {
                this.options.store.updateItem(taskId, item.idx, {
                    status: 'waiting',
                    reason: 'browser_lease_busy',
                    stage: 'resolve',
                    advice: defaultAdviceForReason('browser_lease_busy'),
                    rounds: Math.max(0, rounds - 1),
                }, true);
                this.notifyRevision(taskId);
                return;
            }
            this.activeLeaseOwnerId = leaseOwnerId;
            const renewIntervalMs = Math.max(1_000, Math.floor(leaseTtlMs / 3));
            const renewTimer = setInterval(() => {
                this.options.store.renewLease(BROWSER_RESOURCE, leaseOwnerId, leaseTtlMs);
            }, renewIntervalMs);
            renewTimer.unref?.();

            try {
                const outcome = await this.options.chrome.withBoundSession(
                    {
                        taskId,
                        platform: entry.platform,
                        expectedId: rowForArchive.id ?? '',
                        page: resolvedPage,
                    },
                    async (resolved, fetchIndexToPart) => {
                        if (rowForArchive.id && resolved.id && resolved.id !== rowForArchive.id) {
                            return { kind: 'permanent' as const, reason: 'id_conflict' as Failure };
                        }
                        let newlyResolvedId = false;
                        if (!rowForArchive.id && resolved.id) {
                            rowForArchive.id = resolved.id;
                            rowForArchive.key = `${entry.platform === 'dy' ? 'douyin' : 'xiaohongshu'}:${resolved.id}`;
                            newlyResolvedId = true;
                        }
                        if (resolved.title && !rowForArchive.title) rowForArchive.title = redactSecrets(resolved.title);
                        if (resolved.author && !rowForArchive.author) rowForArchive.author = redactSecrets(resolved.author);
                        if (resolved.duration !== undefined && rowForArchive.duration === undefined) {
                            rowForArchive.duration = resolved.duration;
                        }
                        if (resolved.mediaType) rowForArchive.mediaType = resolved.mediaType === 'image_gallery' ? 'image_gallery' : 'video';
                        if (resolved.workMetadata) rowForArchive.metadata = resolved.workMetadata;
                        if (resolved.imageUrls?.length) rowForArchive.mediaUrls = resolved.imageUrls;
                        this.options.store.updateItem(taskId, item.idx, {
                            ...(rowForArchive.id ? { id: rowForArchive.id, key: rowForArchive.key } : {}),
                            title: rowForArchive.title,
                            author: rowForArchive.author,
                            ...(rowForArchive.duration !== undefined ? { duration: rowForArchive.duration } : {}),
                            ...(rowForArchive.metadata ? { metadata: rowForArchive.metadata } : {}),
                        });
                        if (newlyResolvedId && await this.skipIfCrossTaskDuplicate(taskId, item.idx, rowForArchive, task.outputDir, archive)) {
                            return { kind: 'duplicate_work' as const };
                        }

                        if (resolved.mediaType === 'image_gallery') {
                            const urls = resolved.imageUrls || [];
                            if (!urls.length) return {kind: 'round_failed' as const};
                            try {
                                let first: {relativePath: string; media: Media} | undefined;
                                const failedImages: number[] = [];
                                for (let imageIndex = 0; imageIndex < urls.length; imageIndex += 1) {
                                    const imageKey = `${entry.key}:image-${imageIndex + 1}`;
                                    const cached = !task.forceRedownload ? this.options.store.getMediaCache(imageKey) : undefined;
                                    if (cached && canReuseAudio(task.allowSilent === true, cached.audioStatus)) {
                                        try {
                                            const cachedStat = await fsp.lstat(cached.filePath);
                                            const cachedHash = cachedStat.isFile() && cachedStat.size === cached.bytes ? await sha256File(cached.filePath) : '';
                                            if (cachedStat.isFile() && cachedStat.size === cached.bytes && cachedHash.toLowerCase() === cached.sha256.toLowerCase()) {
                                                const target = path.join(task.outputDir, cached.relativePath);
                                                await fsp.mkdir(path.dirname(target), {recursive: true});
                                                if (path.resolve(cached.filePath) !== path.resolve(target)) await fsp.copyFile(cached.filePath, target, constants.COPYFILE_FICLONE).catch(async () => { await fsp.copyFile(cached.filePath, target); });
                                                const imageEntry: Entry = {...entry, key: imageKey, relativePath: cached.relativePath, media: cached.media, status: 'reused', route: 'cache', metadata: cached.metadata};
                                                await archive.append(task.outputDir, imageEntry);
                                                if (!first) first = {relativePath: cached.relativePath, media: cached.media};
                                                continue;
                                            }
                                            this.options.store.deleteMediaCache(imageKey);
                                        } catch { this.options.store.deleteMediaCache(imageKey); }
                                    }
                                    try {
                                        const imageDir = await archive.directory(task.outputDir, entry.platform);
                                        const partPath = path.join(imageDir, `.jiancai-${taskId}-${item.idx}-${imageIndex}-${crypto.randomBytes(6).toString('hex')}.part`);
                                        const response = await (this.options.fetchFn || globalThis.fetch)(urls[imageIndex], {redirect: 'error', cache: 'no-store'});
                                        if (!response.ok || !response.body) throw new Error('image_download_failed');
                                        await fsp.writeFile(partPath, Buffer.from(await response.arrayBuffer()), {flag: 'wx', mode: 0o600});
                                        const media = await verifyImage(partPath, config, task.convertWebpToPng !== false);
                                        const relativePath = await commitImage(task.outputDir, partPath, rowForArchive, media, imageIndex + 1);
                                        if (!first) first = {relativePath, media};
                                        const imageEntry: Entry = {...entry, key: imageKey, relativePath, media, status: 'downloaded', route: 'refresh', metadata: resolved.workMetadata};
                                        await archive.append(task.outputDir, imageEntry);
                                        this.options.store.upsertMediaCache({workKey: imageKey, filePath: path.join(task.outputDir, relativePath), relativePath, bytes: media.bytes, sha256: media.sha256, media, metadata: resolved.workMetadata, sourceTaskId: taskId});
                                    } catch { failedImages.push(imageIndex + 1); }
                                }
                                if (!first) throw new Error('image_download_failed');
                                this.options.store.updateItem(taskId, item.idx, {status: failedImages.length ? 'failed' : 'downloaded', relativePath: first.relativePath, media: first.media, route: 'refresh', metadata: resolved.workMetadata, reason: failedImages.length ? 'blocked_download' : null, reasonDetail: failedImages.length ? `image_failed:${failedImages.join(',')}` : null, stage: failedImages.length ? 'download' : null, advice: failedImages.length ? defaultAdviceForReason('blocked_download') : null});
                                const updated = this.options.store.getItem(taskId, item.idx);
                                if (updated) await archive.append(task.outputDir, updated.entry);
                                return {kind: 'committed' as const};
                            } catch {
                                return {kind: 'round_failed' as const};
                            }
                        }

                        const cleanCandidates: Array<{ index: number; url: string }> = [];
                        let roundHadWatermark = false;
                        let roundHadSplit = false;

                        for (const { index, url: u } of resolved.candidates) {
                            if (isSplitTrackUrl(u)) {
                                roundHadSplit = true;
                                continue;
                            }
                            if (isSuspectedWatermarkUrl(u, entry.platform)) {
                                roundHadWatermark = true;
                                continue;
                            }
                            cleanCandidates.push({ index, url: u });
                        }

                        if (roundHadWatermark) sawSuspectedWatermark = true;
                        if (roundHadSplit && cleanCandidates.length === 0) sawSplitTrackOnly = true;

                        for (const cand of cleanCandidates) {
                            if (this.cancelledTasks.has(taskId)) {
                                return { kind: 'cancelled' as const };
                            }
                            let needBrowserFetch = false;

                            // Do NOT re-hammer the exact same expired/denied direct URL across rounds!
                            if (!failedDirectUrls.has(cand.url)) {
                                const directRes = await this.tryDownloadAndCommit({
                                    taskId,
                                    task,
                                    idx: item.idx,
                                    row: rowForArchive,
                                    route: 'refresh',
                                    downloadToPart: async partPath => {
                                        const r = await downloadDirectToPart(cand.url, entry.platform, partPath, {
                                            fetchFn: this.options.fetchFn,
                                            backoffBaseMs: this.options.backoffBaseMs,
                                            minFreeBytes: this.options.minFreeBytes,
                                            signal,
                                        });
                                        if (!r.ok) {
                                            lastDownloadDetail = redactSecrets(r.message).trim().slice(0, 128) || r.kind;
                                            if (BROWSER_FALLBACK_DOWNLOAD_KINDS.has(r.kind)) {
                                                needBrowserFetch = true;
                                                failedDirectUrls.add(cand.url);
                                            } else if (r.kind === 'out_of_scope') {
                                                failedDirectUrls.add(cand.url);
                                            }
                                            if (r.kind === 'rate_limit') {
                                                return { ok: false, kind: 'rate_limit', retryAfter: r.retryAfter, message: r.message };
                                            }
                                            if (r.kind === 'insufficient_space') {
                                                return { ok: false, kind: 'insufficient_space', message: r.message };
                                            }
                                            return { ok: false, kind: 'retry_refresh', message: r.message };
                                        }
                                        return { ok: true, bytes: r.bytes };
                                    },
                                    archive,
                                    config,
                                    batchByKey,
                                    batchBySha,
                                    historyBySha,
                                });

                                if (directRes.kind === 'committed' || directRes.kind === 'unverified' || directRes.kind === 'rate_limit' || directRes.kind === 'insufficient_space') {
                                    return directRes;
                                }
                            }

                            if (needBrowserFetch && resolved.tabId >= 0 && !failedBrowserUrls.has(cand.url)) {
                                failedBrowserUrls.add(cand.url);
                                const browserRes = await this.tryDownloadAndCommit({
                                    taskId,
                                    task,
                                    idx: item.idx,
                                    row: rowForArchive,
                                    route: 'browser',
                                    downloadToPart: async partPath => {
                                        try {
                                            const bytes = await fetchIndexToPart(cand.index, partPath);
                                            return { ok: true, bytes };
                                        } catch (error: unknown) {
                                            lastDownloadDetail = redactSecrets(error instanceof Error ? error.message : String(error)).trim().slice(0, 128) || 'browser_fetch_failed';
                                            return { ok: false, kind: 'retry_refresh', message: lastDownloadDetail };
                                        }
                                    },
                                    archive,
                                    config,
                                    batchByKey,
                                    batchBySha,
                                    historyBySha,
                                });
                                if (browserRes.kind === 'committed' || browserRes.kind === 'unverified' || browserRes.kind === 'insufficient_space') {
                                    return browserRes;
                                }
                            }
                        }

                        return { kind: 'round_failed' as const };
                    },
                );

                if (outcome.kind === 'committed') {
                    this.resetPlatformDenials(taskId, entry.platform);
                    return;
                }
                if (outcome.kind === 'duplicate_work' || outcome.kind === 'cancelled') {
                    return;
                }
                if (outcome.kind === 'unverified') {
                    return;
                }
                if (outcome.kind === 'permanent') {
                    this.options.store.updateItem(taskId, item.idx, {
                        status: 'failed',
                        reason: outcome.reason,
                        stage: 'resolve',
                        advice: defaultAdviceForReason(outcome.reason),
                    });
                    return;
                }
                if (outcome.kind === 'rate_limit') {
                    this.options.store.updateItem(taskId, item.idx, { rounds: Math.max(0, rounds - 1) });
                    this.handlePlatformRateLimit(taskId, item.idx, entry.platform, outcome.retryAfter);
                    return;
                }
                if (outcome.kind === 'insufficient_space') {
                    this.options.store.updateItem(taskId, item.idx, { rounds: Math.max(0, rounds - 1) });
                    this.pausePlatform(taskId, entry.platform, 'restricted', '磁盘可用空间不足，清理后调用 resume_task');
                    this.options.store.updateItem(taskId, item.idx, {
                        status: 'waiting',
                        reason: 'restricted',
                        stage: 'download',
                        advice: '磁盘可用空间不足，清理后调用 resume_task',
                    }, true);
                    this.notifyRevision(taskId);
                    return;
                }
            } catch (err: unknown) {
                if (err instanceof BridgeError && err.code === 'insufficient_space') {
                    this.options.store.updateItem(taskId, item.idx, { rounds: Math.max(0, rounds - 1) });
                    this.pausePlatform(taskId, entry.platform, 'restricted', '磁盘可用空间不足，清理后调用 resume_task');
                    this.options.store.updateItem(taskId, item.idx, {
                        status: 'waiting',
                        reason: 'restricted',
                        stage: 'download',
                        advice: '磁盘可用空间不足，清理后调用 resume_task',
                    }, true);
                    this.notifyRevision(taskId);
                    return;
                }
                if (err instanceof ChromeRequestError) {
                    const reason = err.reason;
                    if (reason === 'offline') {
                        this.options.store.updateItem(taskId, item.idx, {
                            status: 'waiting',
                            reason: 'offline',
                            stage: 'resolve',
                            advice: defaultAdviceForReason('offline'),
                            rounds: Math.max(0, rounds - 1),
                        }, true);
                        this.notifyRevision(taskId);
                        return;
                    }
                    if (PLATFORM_PAUSE_REASONS.has(reason)) {
                        this.options.store.updateItem(taskId, item.idx, {
                            status: 'waiting',
                            reason,
                            stage: 'resolve',
                            advice: defaultAdviceForReason(reason),
                            rounds: Math.max(0, rounds - 1),
                        });
                        this.pausePlatform(taskId, entry.platform, reason, defaultAdviceForReason(reason));
                        return;
                    }
                    if (reason === 'rate_limit') {
                        this.options.store.updateItem(taskId, item.idx, { rounds: Math.max(0, rounds - 1) });
                        this.handlePlatformRateLimit(taskId, item.idx, entry.platform, err.retryAfter);
                        return;
                    }
                    if (reason === 'tab_taken') {
                        const detail: TabTakenDetail = err.detail ?? 'unknown';
                        this.options.store.updateItem(taskId, item.idx, {
                            status: 'waiting',
                            reason: 'tab_taken',
                            reasonDetail: detail,
                            stage: 'resolve',
                            advice: defaultAdviceForReason('tab_taken', detail),
                            rounds: Math.max(0, rounds - 1),
                        }, true);
                        this.notifyRevision(taskId);
                        return;
                    }
                    if (reason === 'watermark_choice') {
                        this.options.store.updateItem(taskId, item.idx, {
                            status: 'waiting',
                            reason: 'watermark_choice',
                            stage: 'resolve',
                            advice: defaultAdviceForReason('watermark_choice'),
                        });
                        return;
                    }
                    if (PERMANENT_FAILURES.has(reason)) {
                        this.options.store.updateItem(taskId, item.idx, {
                            status: 'failed',
                            reason,
                            stage: 'resolve',
                            advice: defaultAdviceForReason(reason),
                        });
                        return;
                    }
                    lastDownloadDetail = redactSecrets(err.message).trim().slice(0, 128) || reason;
                } else {
                    if (rounds >= maxRounds) break;
                }
            } finally {
                clearInterval(renewTimer);
                this.options.store.releaseLease(BROWSER_RESOURCE, leaseOwnerId);
                if (this.activeLeaseOwnerId === leaseOwnerId) {
                    this.activeLeaseOwnerId = null;
                }
            }
        }

        if (sawSuspectedWatermark) {
            this.options.store.updateItem(taskId, item.idx, {
                status: 'waiting',
                reason: 'watermark_choice',
                stage: 'resolve',
                advice: defaultAdviceForReason('watermark_choice'),
            });
            return;
        }
        if (sawSplitTrackOnly) {
            this.options.store.updateItem(taskId, item.idx, {
                status: 'failed',
                reason: 'unsupported',
                stage: 'resolve',
                advice: defaultAdviceForReason('unsupported'),
            });
            return;
        }

        this.options.store.updateItem(taskId, item.idx, {
            status: 'failed',
            reason: 'blocked_download',
            ...(lastDownloadDetail ? { reasonDetail: lastDownloadDetail } : {}),
            stage: 'download',
            advice: defaultAdviceForReason('blocked_download'),
        });
        this.recordPlatformDenial(taskId, entry.platform, entry.key);
    }

    private async tryDownloadAndCommit(params: {
        taskId: string;
        task: TaskRecord;
        idx: number;
        row: Row;
        route: 'direct' | 'refresh' | 'browser';
        downloadToPart: (partPath: string) => Promise<
            | { ok: true; bytes: number }
            | { ok: false; kind: 'rate_limit' | 'insufficient_space' | 'retry_refresh'; retryAfter?: number; message: string }
        >;
        archive: Archive;
        config: Config;
        batchByKey: Map<string, Entry>;
        batchBySha: Map<string, Entry>;
        historyBySha: Map<string, Entry>;
    }): Promise<
        | { kind: 'committed' }
        | { kind: 'unverified' }
        | { kind: 'rate_limit'; retryAfter?: number }
        | { kind: 'insufficient_space' }
        | { kind: 'retry' }
    > {
        const { taskId, task, idx, row, route, downloadToPart, archive, config, batchByKey, batchBySha, historyBySha } = params;
        const platformDir = await archive.directory(task.outputDir, row.platform);
        const partName = `.jiancai-${taskId}-${idx}-${crypto.randomBytes(6).toString('hex')}.part`;
        const partPath = path.join(platformDir, partName);

        const dl = await downloadToPart(partPath);
        if (!dl.ok) {
            await fsp.unlink(partPath).catch(() => {});
            if (dl.kind === 'rate_limit') return { kind: 'rate_limit', retryAfter: dl.retryAfter };
            if (dl.kind === 'insufficient_space') return { kind: 'insufficient_space' };
            return { kind: 'retry' };
        }

        let media: Media;
        try {
            media = await archive.verify(partPath, row, config);
        } catch (err: unknown) {
            await fsp.unlink(partPath).catch(() => {});
            const msg = err instanceof Error ? err.message : String(err);
            if (msg === 'unverified' || (err as { code?: string })?.code === 'unverified') {
                this.options.store.updateItem(taskId, idx, {
                    status: 'unverified',
                    reason: 'unverified',
                    stage: 'verify',
                    advice: defaultAdviceForReason('unverified'),
                });
                return { kind: 'unverified' };
            }
            return { kind: 'retry' };
        }

        // Same-SHA256 file sharing: prefer in-batch verified file, or re-verified historical file.
        const batchShaEntry = batchBySha.get(media.sha256);
        if (batchShaEntry && batchShaEntry.relativePath && canReuseAudio(task.allowSilent === true, batchShaEntry.audioStatus) && await archive.reusable(task.outputDir, batchShaEntry)) {
            await fsp.unlink(partPath).catch(() => {});
            await this.markReused(taskId, idx, batchShaEntry, task.outputDir, archive);
            if (isReusableWorkKey(row)) batchByKey.set(row.key, batchShaEntry);
            return { kind: 'committed' };
        }
        const histShaEntry = historyBySha.get(media.sha256);
        if (histShaEntry && canReuseAudio(task.allowSilent === true, histShaEntry.audioStatus) && await this.verifyHistoricalCandidate(task.outputDir, histShaEntry, row, archive, config)) {
            await fsp.unlink(partPath).catch(() => {});
            await this.markReused(taskId, idx, histShaEntry, task.outputDir, archive);
            if (isReusableWorkKey(row)) batchByKey.set(row.key, histShaEntry);
            batchBySha.set(media.sha256, histShaEntry);
            return { kind: 'committed' };
        }

        // Pre-commit crash-window journal: persist verified media digest BEFORE committing file to final path!
        this.options.store.recordPendingCommit(taskId, idx, partPath, media, route);

        let relativePath: string;
        try {
            relativePath = await archive.commit(task.outputDir, partPath, row, media);
        } catch {
            this.options.store.clearPendingCommit(taskId, idx);
            await fsp.unlink(partPath).catch(() => {});
            return { kind: 'retry' };
        }

        if (this.options.onAfterCommit) {
            await this.options.onAfterCommit(taskId, idx, relativePath);
        }

        this.options.store.updateItem(taskId, idx, {
            status: 'downloaded',
            relativePath,
            media,
            metadata: row.metadata ?? null,
            audioStatus: media.audioCodec ? 'verified' : 'silent_allowed',
            route,
            reason: null,
            stage: null,
            advice: null,
            clearPendingCommit: true,
        });

        const updated = this.options.store.getItem(taskId, idx);
        if (updated) {
            if (isReusableWorkKey(row)) batchByKey.set(row.key, updated.entry);
            batchBySha.set(media.sha256, updated.entry);
            if (isReusableWorkKey(row)) {
                this.options.store.upsertMediaCache({
                    workKey: row.key,
                    filePath: path.join(task.outputDir, relativePath),
                    relativePath,
                    bytes: media.bytes,
                    sha256: media.sha256,
                    media,
                    metadata: row.metadata,
                    audioStatus: media.audioCodec ? 'verified' : 'silent_allowed',
                    sourceTaskId: taskId,
                });
            }
            await archive.append(task.outputDir, updated.entry);
        }

        return { kind: 'committed' };
    }

    private async skipIfCrossTaskDuplicate(
        taskId: string,
        idx: number,
        row: Row,
        outputDir: string,
        archive: Archive,
        allowSilent = false,
    ): Promise<boolean> {
        if (!row.id || !isReusableWorkKey(row)) return false;
        const candidates = this.options.store.findExistingWorkCandidates(row.platform, row.id, taskId);
        for (const cand of candidates) {
            const st = cand.item.entry.status;
            if (!canReuseAudio(allowSilent, cand.item.entry.audioStatus)) continue;
            if (st === 'downloaded' || st === 'reused') {
                if (!(await archive.reusable(cand.task.outputDir, cand.item.entry))) {
                    continue;
                }
            }
            const currentTask = this.options.store.getTask(taskId);
            if ((currentTask?.kind === 'archive_manifest' || currentTask?.kind === 'download_media') && (st === 'downloaded' || st === 'reused') && cand.item.entry.relativePath) {
                const sourcePath = path.join(cand.task.outputDir, cand.item.entry.relativePath);
                const targetPath = path.join(outputDir, cand.item.entry.relativePath);
                try {
                    await fsp.mkdir(path.dirname(targetPath), {recursive: true});
                    await fsp.copyFile(sourcePath, targetPath, constants.COPYFILE_FICLONE);
                    const cloned: Entry = {...cand.item.entry, relativePath: cand.item.entry.relativePath, route: 'cache', status: 'reused', reusedFromTaskId: cand.task.taskId, reusedFromPath: sourcePath};
                    this.options.store.updateItem(taskId, idx, {status: 'reused', relativePath: cloned.relativePath, media: cloned.media, route: 'cache', reusedFromTaskId: cand.task.taskId, reusedFromPath: sourcePath, reason: null, stage: null, advice: null});
                    const updated = this.options.store.getItem(taskId, idx);
                    if (updated) await archive.append(outputDir, updated.entry);
                    return true;
                } catch {
                    // Fall through to a safe skip when cloning cannot be completed.
                }
            }
            this.options.store.updateItem(taskId, idx, {
                status: 'skipped',
                reason: 'duplicate_work',
                reasonDetail: null,
                stage: 'dedup',
                advice: `作品已在任务 ${cand.task.taskId} 中存在，已跳过重复下载`,
            });
            const updated = this.options.store.getItem(taskId, idx);
            if (updated) {
                await archive.append(outputDir, updated.entry).catch(() => {});
            }
            return true;
        }
        return false;
    }

    private async markReused(
        taskId: string,
        idx: number,
        sourceEntry: Entry,
        outputDir: string,
        archive: Archive,
    ): Promise<void> {
        const internal = sourceEntry as Entry & {__sourceRoot?: string; __sourceRelativePath?: string};
        if (internal.__sourceRoot && internal.__sourceRoot !== outputDir && sourceEntry.relativePath) {
            const sourcePath = path.resolve(internal.__sourceRoot, internal.__sourceRelativePath || sourceEntry.relativePath);
            const targetPath = path.resolve(outputDir, sourceEntry.relativePath);
            await fsp.mkdir(path.dirname(targetPath), {recursive: true});
            await fsp.copyFile(sourcePath, targetPath, constants.COPYFILE_FICLONE).catch(async () => { await fsp.copyFile(sourcePath, targetPath); });
        }
        const sourcePath = internal.__sourceRoot
            ? path.resolve(internal.__sourceRoot, internal.__sourceRelativePath || sourceEntry.relativePath || '')
            : sourceEntry.relativePath ? path.resolve(outputDir, sourceEntry.relativePath) : undefined;
        this.options.store.updateItem(taskId, idx, {
            status: 'reused',
            relativePath: sourceEntry.relativePath ?? null,
            media: sourceEntry.media ?? null,
            route: 'reuse',
            reusedFromPath: sourcePath ?? null,
            reason: null,
            stage: null,
            advice: null,
        });
        const updated = this.options.store.getItem(taskId, idx);
        if (updated) {
            await archive.append(outputDir, updated.entry);
        }
    }

    private pausePlatform(taskId: string, platform: Platform, reason: string, advice: string, resumeAfterMs?: number): void {
        const task = this.options.store.getTask(taskId);
        if (!task) return;
        const states: PlatformStates = {
            ...task.platformStates,
            [platform]: {
                ...(task.platformStates[platform] ?? {}),
                state: 'paused',
                reason,
                advice,
                ...(resumeAfterMs !== undefined ? { resumeAfterMs } : {}),
            },
        };
        this.options.store.updatePlatformStates(taskId, states, true);
        this.notifyRevision(taskId);
    }

    private handlePlatformRateLimit(taskId: string, idx: number, platform: Platform, retryAfterSec?: number): void {
        // Never truncate valid Retry-After!
        const waitSec = retryAfterSec !== undefined && Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? retryAfterSec
            : 30;
        const resumeAfterMs = Date.now() + waitSec * 1000;
        this.options.store.updateItem(taskId, idx, {
            status: 'waiting',
            reason: 'rate_limit',
            stage: 'download',
            advice: `触发限流，等待 ${waitSec} 秒后自动恢复`,
        });
        this.pausePlatform(taskId, platform, 'rate_limit', `触发限流，等待 ${waitSec} 秒`, resumeAfterMs);
        this.scheduleRateLimitWake(taskId, platform, resumeAfterMs);
    }

    private resetPlatformDenials(taskId: string, platform: Platform): void {
        const task = this.options.store.getTask(taskId);
        if (!task) return;
        const ps = task.platformStates[platform];
        if (!ps || !ps.consecutiveDenials) return;
        const states: PlatformStates = {
            ...task.platformStates,
            [platform]: { ...ps, consecutiveDenials: 0, lastDeniedKey: undefined },
        };
        this.options.store.updatePlatformStates(taskId, states, false);
    }

    private recordPlatformDenial(taskId: string, platform: Platform, workKey: string): void {
        const task = this.options.store.getTask(taskId);
        if (!task) return;
        const ps = task.platformStates[platform] ?? { state: 'running', consecutiveDenials: 0 };
        const nextCount = ps.lastDeniedKey === workKey
            ? (ps.consecutiveDenials ?? 1)
            : (ps.consecutiveDenials ?? 0) + 1;
        const threshold = this.options.consecutiveDenialPauseThreshold ?? DEFAULT_DENIAL_THRESHOLD;

        if (nextCount >= threshold) {
            this.pausePlatform(
                taskId,
                platform,
                'blocked_download',
                `连续 ${nextCount} 个不同作品补链被拒，已暂停 ${platform}，请检查登录/风控后调用 resume_task`,
            );
        } else {
            const states: PlatformStates = {
                ...task.platformStates,
                [platform]: { ...ps, consecutiveDenials: nextCount, lastDeniedKey: workKey },
            };
            this.options.store.updatePlatformStates(taskId, states, false);
        }
    }

    private async finalizeTask(taskId: string, archive: Archive): Promise<void> {
        const task = this.options.store.getTask(taskId);
        if (!task) return;
        let items = this.options.store.getItems(taskId);

        let reportFailedMsg: string | null = null;
        try {
            let reports = await archive.reports(task.outputDir, items.map(i => i.entry));
            if (Array.isArray(reports.invalid) && reports.invalid.length > 0) {
                for (const badIdx of reports.invalid) {
                    if (Number.isInteger(badIdx) && badIdx >= 0 && badIdx < items.length) {
                        this.options.store.updateItem(taskId, badIdx, {
                            status: 'failed',
                            reason: 'integrity_mismatch',
                            stage: 'verify',
                            advice: defaultAdviceForReason('integrity_mismatch'),
                            relativePath: null,
                            media: null,
                        });
                    }
                }
                items = this.options.store.getItems(taskId);
                reports = await archive.reports(task.outputDir, items.map(i => i.entry));
                if (Array.isArray(reports.invalid) && reports.invalid.length > 0) {
                    reportFailedMsg = `report_readback_invalid: ${reports.invalid.length} rows still failed readback verification`;
                }
            }
            this.options.store.saveTaskReports(taskId, {
                index: reports.index,
                failures: reports.failures,
                fallback: reports.fallback,
            });
            if (reportFailedMsg) {
                this.options.store.saveReportError(taskId, reportFailedMsg);
            }
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            reportFailedMsg = `report_generation_failed: ${redactSecrets(msg)}`;
            this.options.store.saveReportError(taskId, reportFailedMsg);
        }

        const refreshedTask = this.options.store.getTask(taskId)!;
        const counts = this.options.store.computeCounts(items);
        const platformStates: PlatformStates = { ...refreshedTask.platformStates };
        let hasPausedPlatform = false;

        for (const p of ['xhs', 'dy'] as Platform[]) {
            const pItems = items.filter(i => i.entry.platform === p);
            if (!pItems.length) continue;
            const ps = platformStates[p];
            if (ps?.state === 'paused') {
                const pHasRemaining = pItems.some(i => i.entry.status === 'pending' || i.entry.status === 'waiting');
                if (pHasRemaining) {
                    hasPausedPlatform = true;
                } else {
                    platformStates[p] = { ...ps, state: 'done' };
                }
            } else {
                platformStates[p] = { ...(ps ?? { state: 'done' }), state: 'done' };
            }
        }

        const hasActionableWaiting = items.some(
            i => i.entry.status === 'waiting' && i.entry.reason !== 'watermark_choice',
        );

        let finalState: TaskState;
        if (hasPausedPlatform || hasActionableWaiting) {
            finalState = 'paused';
        } else if (reportFailedMsg) {
            // NEVER silently mark completed when report generation or readback failed!
            finalState = counts.downloaded + counts.reused + counts.skipped > 0 ? 'partial' : 'failed';
        } else if (counts.unfinished === 0) {
            finalState = 'completed';
        } else if (counts.downloaded + counts.reused + counts.skipped > 0) {
            finalState = 'partial';
        } else {
            finalState = 'failed';
        }

        if (finalState !== 'paused') {
            for (const item of items) {
                this.failedDirectUrlsByItem.delete(taskId + ':' + item.idx);
                this.failedBrowserUrlsByItem.delete(taskId + ':' + item.idx);
            }
            if (isBatchTaskKind(task.kind) || finalState === 'completed') this.transientSources.delete(taskId);
        }
        this.verifiedHistoryCache.clear();
        this.options.store.updateTaskState(taskId, finalState, { bumpRevision: true, platformStates });
        this.notifyRevision(taskId);
    }
}
