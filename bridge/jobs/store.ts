import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Entry, Media, Platform, Row } from '../contracts/index.js';
import { BridgeError, isPathInside, redactSecrets } from '../service/security.js';

export type TaskKind = 'archive_excel' | 'download_video';
export type TaskState = 'queued' | 'running' | 'paused' | 'interrupted' | 'completed' | 'partial' | 'failed';
export type PlatformRunState = 'idle' | 'running' | 'paused' | 'done';

export type PlatformStateEntry = {
    state: PlatformRunState;
    reason?: string;
    advice?: string;
    resumeAfterMs?: number;
    consecutiveDenials?: number;
    lastDeniedKey?: string;
};

export type PlatformStates = Partial<Record<Platform, PlatformStateEntry>>;

export type TaskRecord = {
    taskId: string;
    kind: TaskKind;
    state: TaskState;
    revision: number;
    inputPath?: string;
    inputSha256?: string;
    selection?: { sheets?: string[]; rows?: number[] };
    sourceRef?: string;
    outputAlias: string;
    outputDir: string;
    dedupKey: string;
    platformStates: PlatformStates;
    reportIndex?: string;
    reportFailures?: string;
    reportFallback?: boolean;
    reportError?: string;
    createdAt: string;
    updatedAt: string;
};

export type ItemRecord = {
    taskId: string;
    idx: number;
    entry: Entry;
    pendingCommitPart?: string;
    pendingCommitMedia?: Media;
    pendingCommitRoute?: Entry['route'];
    updatedAt: string;
};

export type TaskCounts = {
    totalRows: number;
    downloaded: number;
    reused: number;
    skipped: number;
    unfinished: number;
    pending: number;
    waiting: number;
    failed: number;
    unverified: number;
    refreshedSucceeded: number;
    uniqueWorks: number;
    newFiles: number;
};

export type TaskSummary = {
    taskId: string;
    state: TaskState;
    revision: number;
    counts: TaskCounts;
    platforms: Partial<Record<Platform, { state: PlatformRunState; total: number; done: number; unfinished: number; reason?: string; retryAfterSec?: number }>>;
    exceptions: Array<{
        sheet: string;
        row: number;
        platform: Platform;
        id?: string;
        status: Entry['status'];
        reason: string;
        advice: string;
    }>;
    nextStep: string;
    reportError?: string;
    reports?: { index: string; failures: string; fallback: boolean };
};

export type ReportPage = {
    taskId: string;
    state: TaskState;
    counts: TaskCounts;
    outputDir: string;
    reportError?: string;
    reports?: { index: string; failures: string; fallback: boolean };
    failures: Array<{
        sheet: string;
        row: number;
        platform: Platform;
        id?: string;
        status: Entry['status'];
        stage?: string;
        reason?: string;
        advice?: string;
    }>;
    totalFailures: number;
    offset: number;
    limit: number;
    hasMore: boolean;
};

function clip(text: string, max: number): string {
    const clean = redactSecrets(text);
    return clean.length <= max ? clean : clean.slice(0, Math.max(0, max - 1)) + '…';
}

export function computeDedupKey(parts: Record<string, unknown>): string {
    return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export class JobStore {
    private readonly db: DatabaseSync;
    private closed = false;

    constructor(dbPath: string) {
        this.db = new DatabaseSync(dbPath);
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA busy_timeout = 5000;');
        this.db.exec('PRAGMA foreign_keys = ON;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
        this.migrate();
    }

    static async open(dbPath: string): Promise<JobStore> {
        await fsp.mkdir(path.dirname(dbPath), { recursive: true, mode: 0o700 });
        const store = new JobStore(dbPath);
        try {
            await fsp.chmod(dbPath, 0o600);
        } catch { /* ignore */ }
        return store;
    }

    private migrate(): void {
        // Strictly omit page/direct/URLs/tokens from all persisted tables.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS tasks (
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
                report_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_tasks_output_dir ON tasks(output_dir);
            CREATE INDEX IF NOT EXISTS idx_tasks_output_alias ON tasks(output_alias);
            CREATE INDEX IF NOT EXISTS idx_tasks_updated_at ON tasks(updated_at);

            CREATE TABLE IF NOT EXISTS items (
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
            CREATE INDEX IF NOT EXISTS idx_items_task_status ON items(task_id, status);
            CREATE INDEX IF NOT EXISTS idx_items_task_key ON items(task_id, work_key);
        `);

        // Idempotent column migration for pre-existing databases
        const cols = this.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
        if (!cols.some(c => c.name === 'report_error')) {
            this.db.exec('ALTER TABLE tasks ADD COLUMN report_error TEXT');
        }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.db.close();
    }

    private withTransaction<T>(fn: () => T): T {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const res = fn();
            this.db.exec('COMMIT');
            return res;
        } catch (err) {
            try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw err;
        }
    }

    private parseTaskRow(r: Record<string, unknown>): TaskRecord {
        return {
            taskId: String(r.task_id),
            kind: r.kind as TaskKind,
            state: r.state as TaskState,
            revision: Number(r.revision),
            ...(typeof r.input_path === 'string' ? { inputPath: r.input_path } : {}),
            ...(typeof r.input_sha256 === 'string' ? { inputSha256: r.input_sha256 } : {}),
            ...(typeof r.selection_json === 'string' ? { selection: JSON.parse(r.selection_json) } : {}),
            ...(typeof r.source_ref === 'string' ? { sourceRef: r.source_ref } : {}),
            outputAlias: String(r.output_alias),
            outputDir: String(r.output_dir),
            dedupKey: String(r.dedup_key),
            platformStates: typeof r.platform_state_json === 'string' ? JSON.parse(r.platform_state_json) : {},
            ...(typeof r.report_index === 'string' ? { reportIndex: r.report_index } : {}),
            ...(typeof r.report_failures === 'string' ? { reportFailures: r.report_failures } : {}),
            ...(r.report_fallback !== null && r.report_fallback !== undefined ? { reportFallback: Boolean(r.report_fallback) } : {}),
            ...(typeof r.report_error === 'string' && r.report_error ? { reportError: r.report_error } : {}),
            createdAt: String(r.created_at),
            updatedAt: String(r.updated_at),
        };
    }

    private parseItemRow(r: Record<string, unknown>): ItemRecord {
        const entry: Entry = {
            platform: r.platform as Platform,
            sheet: String(r.sheet),
            row: Number(r.row_num),
            key: String(r.work_key),
            title: String(r.title),
            author: String(r.author),
            status: r.status as Entry['status'],
            rounds: Number(r.rounds ?? 0),
        };
        if (typeof r.work_id === 'string' && r.work_id) entry.id = r.work_id;
        if (typeof r.duration === 'number') entry.duration = r.duration;
        if (r.has_audio !== null && r.has_audio !== undefined) entry.hasAudio = Boolean(r.has_audio);
        if (typeof r.reason === 'string' && r.reason) entry.reason = r.reason;
        if (typeof r.stage === 'string' && r.stage) entry.stage = r.stage;
        if (typeof r.advice === 'string' && r.advice) entry.advice = r.advice;
        if (typeof r.relative_path === 'string' && r.relative_path) entry.relativePath = r.relative_path;
        if (typeof r.media_json === 'string' && r.media_json) entry.media = JSON.parse(r.media_json) as Media;
        if (typeof r.route === 'string' && r.route) entry.route = r.route as Entry['route'];

        return {
            taskId: String(r.task_id),
            idx: Number(r.idx),
            entry,
            ...(typeof r.pending_commit_part === 'string' && r.pending_commit_part ? { pendingCommitPart: r.pending_commit_part } : {}),
            ...(typeof r.pending_commit_media_json === 'string' && r.pending_commit_media_json
                ? { pendingCommitMedia: JSON.parse(r.pending_commit_media_json) as Media }
                : {}),
            ...(typeof r.pending_commit_route === 'string' && r.pending_commit_route
                ? { pendingCommitRoute: r.pending_commit_route as Entry['route'] }
                : {}),
            updatedAt: String(r.updated_at),
        };
    }

    createTaskOrGetDuplicate(params: {
        kind: TaskKind;
        inputPath?: string;
        inputSha256?: string;
        selection?: { sheets?: string[]; rows?: number[] };
        sourceRef?: string;
        outputAlias: string;
        outputAliasRoot: string;
        outputDir: string;
        dedupKey: string;
        rows: Row[];
    }): { task: TaskRecord; duplicate: boolean; totalRows: number } {
        return this.withTransaction(() => {
            const existingByDedup = this.db.prepare('SELECT * FROM tasks WHERE dedup_key = ?').get(params.dedupKey) as Record<string, unknown> | undefined;
            if (existingByDedup) {
                const task = this.parseTaskRow(existingByDedup);
                const cnt = this.db.prepare('SELECT COUNT(*) AS c FROM items WHERE task_id = ?').get(task.taskId) as { c: number };
                return { task, duplicate: true, totalRows: Number(cnt.c) };
            }

            // Check all tasks that share this output alias root or overlap the output directory.
            const allTasks = this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all() as Record<string, unknown>[];
            for (const row of allTasks) {
                const other = this.parseTaskRow(row);
                const sameRoot =
                    other.outputAlias === params.outputAlias ||
                    other.outputDir === params.outputDir ||
                    isPathInside(params.outputAliasRoot, other.outputDir) ||
                    isPathInside(other.outputDir, params.outputAliasRoot);
                if (!sameRoot) continue;

                if (other.state === 'queued' || other.state === 'running') {
                    throw new BridgeError(
                        'batch_busy',
                        `Output alias "${params.outputAlias}" already has an active task (${other.taskId})`,
                        { existingTaskId: other.taskId },
                    );
                }
                // archive_excel exclusively owns its batch root; no mixing with another Excel or single tasks.
                if (params.kind === 'archive_excel') {
                    throw new BridgeError(
                        'batch_conflict',
                        `Output alias "${params.outputAlias}" already belongs to task ${other.taskId}; configure a new output alias instead of appending`,
                        { existingTaskId: other.taskId },
                    );
                }
                // download_video must not write into a root owned by an archive_excel batch, nor collide with same outputDir.
                if (other.kind === 'archive_excel' || other.outputDir === params.outputDir) {
                    throw new BridgeError(
                        'batch_conflict',
                        `Output alias "${params.outputAlias}" is already owned by batch ${other.taskId}; use a separate output alias`,
                        { existingTaskId: other.taskId },
                    );
                }
            }

            const now = new Date().toISOString();
            const prefix = params.kind === 'archive_excel' ? 'arc' : 'vid';
            const taskId = `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

            const platformStates: PlatformStates = {};
            for (const r of params.rows) {
                if (!platformStates[r.platform]) {
                    platformStates[r.platform] = { state: 'idle', consecutiveDenials: 0 };
                }
            }

            this.db.prepare(`
                INSERT INTO tasks (
                    task_id, kind, state, revision, input_path, input_sha256, selection_json,
                    source_ref, output_alias, output_dir, dedup_key, platform_state_json, created_at, updated_at
                ) VALUES (?, ?, 'queued', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                taskId,
                params.kind,
                params.inputPath ?? null,
                params.inputSha256 ?? null,
                params.selection ? JSON.stringify(params.selection) : null,
                params.sourceRef ?? null,
                params.outputAlias,
                params.outputDir,
                params.dedupKey,
                JSON.stringify(platformStates),
                now,
                now,
            );

            const insertItem = this.db.prepare(`
                INSERT INTO items (
                    task_id, idx, platform, sheet, row_num, work_id, work_key,
                    title, author, duration, has_audio, status, reason, stage, advice,
                    rounds, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
            `);

            params.rows.forEach((r, idx) => {
                const hasError = Boolean(r.error);
                const status: Entry['status'] = hasError ? 'failed' : 'pending';
                const reason = hasError ? redactSecrets(String(r.error)) : null;
                const stage = hasError ? 'parse' : null;
                const advice = hasError ? defaultAdviceForReason(String(r.error)) : null;

                insertItem.run(
                    taskId,
                    idx,
                    r.platform,
                    r.sheet,
                    r.row,
                    r.id ?? null,
                    r.key,
                    redactSecrets(r.title || ''),
                    redactSecrets(r.author || ''),
                    r.duration ?? null,
                    r.hasAudio === undefined ? null : r.hasAudio ? 1 : 0,
                    status,
                    reason,
                    stage,
                    advice,
                    now,
                );
            });

            const created = this.getTask(taskId)!;
            return { task: created, duplicate: false, totalRows: params.rows.length };
        });
    }

    getTask(taskId: string): TaskRecord | undefined {
        const row = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as Record<string, unknown> | undefined;
        return row ? this.parseTaskRow(row) : undefined;
    }

    listRecentTasks(limit = 10): TaskRecord[] {
        const rows = this.db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(limit) as Record<string, unknown>[];
        return rows.map(r => this.parseTaskRow(r));
    }

    listTasksByStates(states: TaskState[]): TaskRecord[] {
        if (!states.length) return [];
        const placeholders = states.map(() => '?').join(',');
        const rows = this.db.prepare(`SELECT * FROM tasks WHERE state IN (${placeholders}) ORDER BY created_at ASC`).all(...states) as Record<string, unknown>[];
        return rows.map(r => this.parseTaskRow(r));
    }

    getItems(taskId: string): ItemRecord[] {
        const rows = this.db.prepare('SELECT * FROM items WHERE task_id = ? ORDER BY idx ASC').all(taskId) as Record<string, unknown>[];
        return rows.map(r => this.parseItemRow(r));
    }

    getItem(taskId: string, idx: number): ItemRecord | undefined {
        const row = this.db.prepare('SELECT * FROM items WHERE task_id = ? AND idx = ?').get(taskId, idx) as Record<string, unknown> | undefined;
        return row ? this.parseItemRow(row) : undefined;
    }

    listPendingCommits(): ItemRecord[] {
        const rows = this.db.prepare('SELECT * FROM items WHERE pending_commit_media_json IS NOT NULL ORDER BY task_id, idx ASC').all() as Record<string, unknown>[];
        return rows.map(r => this.parseItemRow(r));
    }

    markRunningTasksInterruptedOnStartup(): TaskRecord[] {
        return this.withTransaction(() => {
            const active = this.listTasksByStates(['running', 'queued']);
            const now = new Date().toISOString();
            const stmt = this.db.prepare(`
                UPDATE tasks SET state = 'interrupted', revision = revision + 1, updated_at = ?
                WHERE task_id = ?
            `);
            for (const t of active) {
                stmt.run(now, t.taskId);
            }
            return active.map(t => this.getTask(t.taskId)!);
        });
    }

    updateTaskState(taskId: string, state: TaskState, options?: { bumpRevision?: boolean; platformStates?: PlatformStates }): number {
        const now = new Date().toISOString();
        const bump = options?.bumpRevision !== false ? 1 : 0;
        if (options?.platformStates) {
            this.db.prepare(`
                UPDATE tasks SET state = ?, platform_state_json = ?, revision = revision + ?, updated_at = ?
                WHERE task_id = ?
            `).run(state, JSON.stringify(options.platformStates), bump, now, taskId);
        } else {
            this.db.prepare(`
                UPDATE tasks SET state = ?, revision = revision + ?, updated_at = ?
                WHERE task_id = ?
            `).run(state, bump, now, taskId);
        }
        const row = this.db.prepare('SELECT revision FROM tasks WHERE task_id = ?').get(taskId) as { revision: number } | undefined;
        return row?.revision ?? 0;
    }

    updatePlatformStates(taskId: string, platformStates: PlatformStates, bumpRevision = true): number {
        const now = new Date().toISOString();
        const bump = bumpRevision ? 1 : 0;
        this.db.prepare(`
            UPDATE tasks SET platform_state_json = ?, revision = revision + ?, updated_at = ?
            WHERE task_id = ?
        `).run(JSON.stringify(platformStates), bump, now, taskId);
        const row = this.db.prepare('SELECT revision FROM tasks WHERE task_id = ?').get(taskId) as { revision: number } | undefined;
        return row?.revision ?? 0;
    }

    saveTaskReports(taskId: string, reports: { index: string; failures: string; fallback: boolean }, bumpRevision = false): number {
        const now = new Date().toISOString();
        const bump = bumpRevision ? 1 : 0;
        this.db.prepare(`
            UPDATE tasks
            SET report_index = ?, report_failures = ?, report_fallback = ?, report_error = NULL, revision = revision + ?, updated_at = ?
            WHERE task_id = ?
        `).run(reports.index, reports.failures, reports.fallback ? 1 : 0, bump, now, taskId);
        const row = this.db.prepare('SELECT revision FROM tasks WHERE task_id = ?').get(taskId) as { revision: number } | undefined;
        return row?.revision ?? 0;
    }

    saveReportError(taskId: string, errorMessage: string | null, bumpRevision = false): number {
        const now = new Date().toISOString();
        const bump = bumpRevision ? 1 : 0;
        this.db.prepare(`
            UPDATE tasks
            SET report_error = ?, revision = revision + ?, updated_at = ?
            WHERE task_id = ?
        `).run(errorMessage ? redactSecrets(errorMessage) : null, bump, now, taskId);
        const row = this.db.prepare('SELECT revision FROM tasks WHERE task_id = ?').get(taskId) as { revision: number } | undefined;
        return row?.revision ?? 0;
    }

    recordPendingCommit(taskId: string, idx: number, partPath: string, media: Media, route: Entry['route']): void {
        const now = new Date().toISOString();
        this.db.prepare(`
            UPDATE items
            SET pending_commit_part = ?, pending_commit_media_json = ?, pending_commit_route = ?, updated_at = ?
            WHERE task_id = ? AND idx = ?
        `).run(partPath, JSON.stringify(media), route ?? 'direct', now, taskId, idx);
    }

    clearPendingCommit(taskId: string, idx: number): void {
        const now = new Date().toISOString();
        this.db.prepare(`
            UPDATE items
            SET pending_commit_part = NULL, pending_commit_media_json = NULL, pending_commit_route = NULL, updated_at = ?
            WHERE task_id = ? AND idx = ?
        `).run(now, taskId, idx);
    }

    updateItem(
        taskId: string,
        idx: number,
        patch: {
            id?: string;
            key?: string;
            title?: string;
            author?: string;
            duration?: number;
            status?: Entry['status'];
            reason?: string | null;
            stage?: string | null;
            advice?: string | null;
            relativePath?: string | null;
            media?: Media | null;
            route?: Entry['route'] | null;
            rounds?: number;
            clearPendingCommit?: boolean;
        },
        bumpRevision = false,
    ): number {
        return this.withTransaction(() => {
            const sets: string[] = [];
            const vals: Array<string | number | null> = [];
            const now = new Date().toISOString();

            if (patch.id !== undefined) { sets.push('work_id = ?'); vals.push(patch.id); }
            if (patch.key !== undefined) { sets.push('work_key = ?'); vals.push(patch.key); }
            if (patch.title !== undefined) { sets.push('title = ?'); vals.push(redactSecrets(patch.title)); }
            if (patch.author !== undefined) { sets.push('author = ?'); vals.push(redactSecrets(patch.author)); }
            if (patch.duration !== undefined) { sets.push('duration = ?'); vals.push(patch.duration); }
            if (patch.status !== undefined) { sets.push('status = ?'); vals.push(patch.status); }
            if (patch.reason !== undefined) { sets.push('reason = ?'); vals.push(patch.reason ? redactSecrets(patch.reason) : null); }
            if (patch.stage !== undefined) { sets.push('stage = ?'); vals.push(patch.stage); }
            if (patch.advice !== undefined) { sets.push('advice = ?'); vals.push(patch.advice ? redactSecrets(patch.advice) : null); }
            if (patch.relativePath !== undefined) { sets.push('relative_path = ?'); vals.push(patch.relativePath); }
            if (patch.media !== undefined) { sets.push('media_json = ?'); vals.push(patch.media ? JSON.stringify(patch.media) : null); }
            if (patch.route !== undefined) { sets.push('route = ?'); vals.push(patch.route); }
            if (patch.rounds !== undefined) { sets.push('rounds = ?'); vals.push(patch.rounds); }
            if (patch.clearPendingCommit) {
                sets.push('pending_commit_part = NULL', 'pending_commit_media_json = NULL', 'pending_commit_route = NULL');
            }
            sets.push('updated_at = ?');
            vals.push(now);
            vals.push(taskId, idx);

            this.db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE task_id = ? AND idx = ?`).run(...vals);

            if (bumpRevision) {
                this.db.prepare('UPDATE tasks SET revision = revision + 1, updated_at = ? WHERE task_id = ?').run(now, taskId);
            } else {
                this.db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(now, taskId);
            }
            const row = this.db.prepare('SELECT revision FROM tasks WHERE task_id = ?').get(taskId) as { revision: number } | undefined;
            return row?.revision ?? 0;
        });
    }

    computeCounts(items: ItemRecord[]): TaskCounts {
        let downloaded = 0;
        let reused = 0;
        let skipped = 0;
        let pending = 0;
        let waiting = 0;
        let failed = 0;
        let unverified = 0;
        let refreshedSucceeded = 0;
        const uniqueKeys = new Set<string>();
        const newFilePaths = new Set<string>();

        for (const item of items) {
            const e = item.entry;
            uniqueKeys.add(e.key);
            switch (e.status) {
                case 'downloaded':
                    downloaded += 1;
                    if (e.route === 'refresh' || e.route === 'browser') refreshedSucceeded += 1;
                    if (e.relativePath) newFilePaths.add(e.relativePath);
                    break;
                case 'reused':
                    reused += 1;
                    break;
                case 'skipped':
                    skipped += 1;
                    break;
                case 'pending':
                    pending += 1;
                    break;
                case 'waiting':
                    waiting += 1;
                    break;
                case 'failed':
                    failed += 1;
                    break;
                case 'unverified':
                    unverified += 1;
                    break;
            }
        }

        const unfinished = pending + waiting + failed + unverified;
        return {
            totalRows: items.length,
            downloaded,
            reused,
            skipped,
            unfinished,
            pending,
            waiting,
            failed,
            unverified,
            refreshedSucceeded,
            uniqueWorks: uniqueKeys.size,
            newFiles: newFilePaths.size,
        };
    }

    buildSummary(taskId: string): TaskSummary {
        const task = this.getTask(taskId);
        if (!task) {
            throw new BridgeError('task_not_found', `Task "${taskId}" does not exist`);
        }
        const items = this.getItems(taskId);
        const counts = this.computeCounts(items);

        const platforms: TaskSummary['platforms'] = {};
        const now = Date.now();
        for (const p of ['xhs', 'dy'] as Platform[]) {
            const pItems = items.filter(i => i.entry.platform === p);
            if (!pItems.length) continue;
            const done = pItems.filter(i => i.entry.status === 'downloaded' || i.entry.status === 'reused' || i.entry.status === 'skipped').length;
            const unfinished = pItems.length - done;
            const ps = task.platformStates[p];
            const retryAfterSec = ps?.reason === 'rate_limit' && ps.resumeAfterMs && ps.resumeAfterMs > now
                ? Math.ceil((ps.resumeAfterMs - now) / 1000)
                : undefined;
            platforms[p] = {
                state: ps?.state ?? (unfinished === 0 ? 'done' : 'idle'),
                total: pItems.length,
                done,
                unfinished,
                ...(ps?.reason ? { reason: clip(ps.reason, 40) } : {}),
                ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
            };
        }

        const exceptionItems = items
            .filter(i => i.entry.status === 'failed' || i.entry.status === 'unverified' || i.entry.status === 'waiting')
            .slice(0, 5);

        const exceptions = exceptionItems.map(i => ({
            sheet: clip(i.entry.sheet, 24),
            row: i.entry.row,
            platform: i.entry.platform,
            ...(i.entry.id ? { id: clip(i.entry.id, 32) } : {}),
            status: i.entry.status,
            reason: clip(i.entry.reason || i.entry.status, 32),
            advice: clip(i.entry.advice || defaultAdviceForReason(i.entry.reason || i.entry.status), 72),
        }));

        const nextStep = clip(computeNextStep(task, counts), 120);

        const summary: TaskSummary = {
            taskId: task.taskId,
            state: task.state,
            revision: task.revision,
            counts,
            platforms,
            exceptions,
            nextStep,
        };

        if (task.reportError) {
            summary.reportError = clip(task.reportError, 120);
        }

        if (task.reportIndex && task.reportFailures) {
            summary.reports = {
                index: task.reportIndex,
                failures: task.reportFailures,
                fallback: Boolean(task.reportFallback),
            };
        }

        // Enforce <= 2048 byte summary budget even with deeply nested output directories.
        if (Buffer.byteLength(JSON.stringify(summary), 'utf8') > 2048) {
            if (summary.reports) {
                summary.reports = {
                    index: path.basename(summary.reports.index),
                    failures: path.basename(summary.reports.failures),
                    fallback: summary.reports.fallback,
                };
            }
        }
        while (Buffer.byteLength(JSON.stringify(summary), 'utf8') > 2048 && summary.exceptions.length > 0) {
            for (const ex of summary.exceptions) {
                ex.advice = clip(ex.advice, 24);
            }
            if (Buffer.byteLength(JSON.stringify(summary), 'utf8') > 2048) {
                summary.exceptions.pop();
            }
        }

        return summary;
    }

    buildReportPage(taskId: string, offset = 0, limit = 20): ReportPage {
        const task = this.getTask(taskId);
        if (!task) {
            throw new BridgeError('task_not_found', `Task "${taskId}" does not exist`);
        }
        const items = this.getItems(taskId);
        const counts = this.computeCounts(items);
        const nonSuccess = items.filter(
            i => i.entry.status === 'failed' || i.entry.status === 'unverified' || i.entry.status === 'waiting',
        );
        const safeOffset = Math.max(0, offset);
        const safeLimit = Math.min(100, Math.max(0, limit));
        const slice = nonSuccess.slice(safeOffset, safeOffset + safeLimit).map(i => ({
            sheet: i.entry.sheet,
            row: i.entry.row,
            platform: i.entry.platform,
            ...(i.entry.id ? { id: i.entry.id } : {}),
            status: i.entry.status,
            ...(i.entry.stage ? { stage: i.entry.stage } : {}),
            ...(i.entry.reason ? { reason: i.entry.reason } : {}),
            ...(i.entry.advice ? { advice: i.entry.advice } : {}),
        }));

        return {
            taskId: task.taskId,
            state: task.state,
            counts,
            outputDir: task.outputDir,
            ...(task.reportError ? { reportError: task.reportError } : {}),
            ...(task.reportIndex && task.reportFailures
                ? {
                    reports: {
                        index: task.reportIndex,
                        failures: task.reportFailures,
                        fallback: Boolean(task.reportFallback),
                    },
                }
                : {}),
            failures: slice,
            totalFailures: nonSuccess.length,
            offset: safeOffset,
            limit: safeLimit,
            hasMore: safeOffset + slice.length < nonSuccess.length,
        };
    }
}

export function defaultAdviceForReason(reason: string): string {
    switch (reason) {
        case 'login':
            return '请在浏览器登录对应平台后调用 resume_task 继续';
        case 'verification':
            return '请在浏览器完成验证码或风控校验后调用 resume_task 继续';
        case 'restricted':
            return '平台访问受限，请人工检查后调用 resume_task 继续';
        case 'rate_limit':
            return '触发频率限制，请等待冷却后自动恢复或调用 resume_task';
        case 'offline':
            return '扩展离线，待连接恢复后自动继续，无需重下已完成项';
        case 'id_conflict':
            return '作品 ID 冲突，请核对原始表格链接与 ID 后修正';
        case 'need_source':
            return '缺少可用来源入口，请补充原作品链接后重新提交';
        case 'deleted':
            return '原作品已删除，已停止该条';
        case 'private':
            return '原作品为私密或不可见，已停止该条';
        case 'no_video':
            return '原作品不含可下载视频，已停止该条';
        case 'unsupported':
            return '仅检测到不支持的分片或受保护流，已停止该条';
        case 'watermark_choice':
            return '仅发现疑似角标/水印版本，需人工确认，未静默保存';
        case 'tab_taken':
            return '用户接管或关闭了专用标签，确认就绪后调用 resume_task';
        case 'unverified':
            return '缺少 ffmpeg/ffprobe 校验工具，配置后调用 resume_task(filter=unverified)';
        case 'blocked_download':
            return '多轮取址仍无法下载，请人工检查后调用 retry_failed';
        case 'integrity_mismatch':
            return '交付回读校验不一致，请调用 retry_failed 重新下载';
        case 'unauthorized_output':
            return '输出目录授权已失效或发生替换，请恢复配置后重试';
        default:
            return '请查看失败清单并按需调用 resume_task 或 retry_failed';
    }
}

function computeNextStep(task: TaskRecord, counts: TaskCounts): string {
    if (task.reportError) {
        return '报告生成或回读复核失败，请检查目录权限/文件状态后调用 resume_task 重新生成报告';
    }
    const now = Date.now();
    const pausedPlatforms = (['xhs', 'dy'] as Platform[]).filter(p => task.platformStates[p]?.state === 'paused');
    if (task.state === 'completed') {
        return '任务全部完成，可调用 get_report 查看归档索引';
    }
    if (task.state === 'running' || task.state === 'queued') {
        if (pausedPlatforms.length) {
            return `${pausedPlatforms.join('/')} 已暂停，另一平台继续中；可传 sinceRevision 等待变化`;
        }
        return '任务执行中，可传 sinceRevision 与 waitMs 等待阶段变化或稍后查询';
    }
    if (task.state === 'paused') {
        const reasons = pausedPlatforms.map(p => {
            const ps = task.platformStates[p]!;
            if (ps.reason === 'rate_limit' && ps.resumeAfterMs && ps.resumeAfterMs > now) {
                const rem = Math.ceil((ps.resumeAfterMs - now) / 1000);
                return `${p}:rate_limit(${rem}s)`;
            }
            return `${p}:${ps.reason ?? 'paused'}`;
        }).join(', ');
        if (counts.waiting > 0 && !pausedPlatforms.length) {
            return '等待浏览器扩展重连以继续补链行，或调用 resume_task';
        }
        return `已暂停(${reasons || 'waiting'})，等待冷却或完成人工处理后调用 resume_task`;
    }
    if (task.state === 'interrupted') {
        return '任务已中断，请调用 resume_task 对账并续跑未完成项';
    }
    if (counts.unverified > 0) {
        return '存在未验条目，配置校验工具后调用 resume_task(filter=unverified)';
    }
    if (counts.failed > 0) {
        return '可调用 get_report 分页查看失败原因，或调用 retry_failed 重试可恢复项';
    }
    return '可调用 get_report 查看统计与清单';
}
