import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Entry, Media, Platform, Row, TaskState } from '../contracts/index.js';
import { BridgeError, isPathInside, redactSecrets } from '../service/security.js';

export type { TaskState };
export const BROWSER_RESOURCE = 'chrome_browser';
const DEFAULT_LEASE_TTL_MS = 90_000;
const WS_DIAG_NAME = 'chrome';

export type TaskKind = 'archive_excel' | 'archive_manifest' | 'download_video' | 'download_media';
export function isBatchTaskKind(kind: TaskKind): boolean {
    return kind === 'archive_excel' || kind === 'archive_manifest';
}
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
    agentId?: string;
    owner?: string;
    forceRedownload?: boolean;
    allowSilent?: boolean;
    convertWebpToPng?: boolean;
    stateReason?: string;
    platformStates: PlatformStates;
    reportIndex?: string;
    reportFailures?: string;
    reportFallback?: boolean;
    reportError?: string;
    createdAt: string;
    updatedAt: string;
};

export type ResourceLeaseRecord = {
    resource: string;
    ownerId: string;
    taskId: string;
    agentId?: string;
    holderKind?: string;
    owner?: string;
    pid: number;
    acquiredAt: string;
    heartbeatAt: string;
    expiresAt: string;
};

export type WsDiagnosticsRecord = {
    connected: boolean;
    extensionId?: string;
    extensionVersion?: string;
    reconnectCount: number;
    lastConnectedAt: string | null;
    lastDisconnectedAt: string | null;
    lastDisconnectReason: string | null;
    updatedAt: string;
};

export type ExistingWorkMatch = {
    task: TaskRecord;
    item: ItemRecord;
    totalRows: number;
};

export type TaskListItem = {
    taskId: string;
    kind: TaskKind;
    state: TaskState;
    revision: number;
    outputAlias: string;
    totalRows: number;
    counts: TaskCounts;
    agentId?: string;
    owner?: string;
    pauseReason?: string;
    pauseDetail?: string;
    stateReason?: string;
    createdAt: string;
    updatedAt: string;
};

export type QueueTaskView = {
    taskId: string;
    kind: TaskKind;
    state: TaskState;
    revision: number;
    outputAlias: string;
    totalRows: number;
    unfinished: number;
    agentId?: string;
    owner?: string;
    pauseReason?: string;
    pauseDetail?: string;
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
    agentId?: string;
    owner?: string;
    pauseReason?: string;
    pauseDetail?: string;
    stateReason?: string;
    counts: TaskCounts;
    platforms: Partial<Record<Platform, { state: PlatformRunState; total: number; done: number; unfinished: number; reason?: string; retryAfterSec?: number }>>;
    exceptions: Array<{
        sheet: string;
        row: number;
        platform: Platform;
        id?: string;
        status: Entry['status'];
        reason: string;
        reasonDetail?: string;
        advice: string;
    }>;
    nextStep: string;
    reportError?: string;
    reports?: { index: string; failures: string; fallback: boolean };
};

export type ReportPage = {
    taskId: string;
    state: TaskState;
    agentId?: string;
    owner?: string;
    pauseReason?: string;
    pauseDetail?: string;
    stateReason?: string;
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
        reasonDetail?: string;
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
                agent_id TEXT,
                owner TEXT,
                force_redownload INTEGER NOT NULL DEFAULT 0,
                allow_silent INTEGER NOT NULL DEFAULT 0,
                convert_webp_to_png INTEGER NOT NULL DEFAULT 1,
                state_reason TEXT,
                platform_state_json TEXT NOT NULL DEFAULT '{}',
                report_index TEXT,
                report_failures TEXT,
                report_fallback INTEGER,
                report_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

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
                reason_detail TEXT,
                stage TEXT,
                advice TEXT,
                relative_path TEXT,
                media_json TEXT,
                metadata_json TEXT,
                audio_status TEXT,
                route TEXT,
                reused_from_task_id TEXT,
                reused_from_path TEXT,
                rounds INTEGER NOT NULL DEFAULT 0,
                pending_commit_part TEXT,
                pending_commit_media_json TEXT,
                pending_commit_route TEXT,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (task_id, idx)
            );

            CREATE TABLE IF NOT EXISTS resource_leases (
                resource TEXT PRIMARY KEY,
                owner_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                agent_id TEXT,
                holder_kind TEXT,
                owner TEXT,
                pid INTEGER NOT NULL,
                acquired_at TEXT NOT NULL,
                heartbeat_at TEXT NOT NULL,
                expires_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS ws_diagnostics (
                name TEXT PRIMARY KEY,
                connected INTEGER NOT NULL DEFAULT 0,
                extension_id TEXT,
                extension_version TEXT,
                reconnect_count INTEGER NOT NULL DEFAULT 0,
                last_connected_at TEXT,
                last_disconnected_at TEXT,
                last_disconnect_reason TEXT,
                updated_at TEXT NOT NULL
            );
        `);

        // Idempotent column migration for pre-existing databases (must run BEFORE creating indexes on new columns)
        const taskCols = this.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
        if (!taskCols.some(c => c.name === 'report_error')) {
            this.db.exec('ALTER TABLE tasks ADD COLUMN report_error TEXT');
        }
        if (!taskCols.some(c => c.name === 'agent_id')) {
            this.db.exec('ALTER TABLE tasks ADD COLUMN agent_id TEXT');
        }
        if (!taskCols.some(c => c.name === 'owner')) {
            this.db.exec('ALTER TABLE tasks ADD COLUMN owner TEXT');
        }
        if (!taskCols.some(c => c.name === 'state_reason')) {
            this.db.exec('ALTER TABLE tasks ADD COLUMN state_reason TEXT');
        }
        if (!taskCols.some(c => c.name === 'force_redownload')) this.db.exec('ALTER TABLE tasks ADD COLUMN force_redownload INTEGER NOT NULL DEFAULT 0');
        if (!taskCols.some(c => c.name === 'allow_silent')) this.db.exec('ALTER TABLE tasks ADD COLUMN allow_silent INTEGER NOT NULL DEFAULT 0');
        if (!taskCols.some(c => c.name === 'convert_webp_to_png')) this.db.exec('ALTER TABLE tasks ADD COLUMN convert_webp_to_png INTEGER NOT NULL DEFAULT 1');
        const itemCols = this.db.prepare('PRAGMA table_info(items)').all() as Array<{ name: string }>;
        if (!itemCols.some(c => c.name === 'reason_detail')) {
            this.db.exec('ALTER TABLE items ADD COLUMN reason_detail TEXT');
        }
        if (!itemCols.some(c => c.name === 'metadata_json')) this.db.exec('ALTER TABLE items ADD COLUMN metadata_json TEXT');
        if (!itemCols.some(c => c.name === 'audio_status')) this.db.exec('ALTER TABLE items ADD COLUMN audio_status TEXT');
        if (!itemCols.some(c => c.name === 'reused_from_task_id')) this.db.exec('ALTER TABLE items ADD COLUMN reused_from_task_id TEXT');
        if (!itemCols.some(c => c.name === 'reused_from_path')) this.db.exec('ALTER TABLE items ADD COLUMN reused_from_path TEXT');
        const cacheCols = this.db.prepare('PRAGMA table_info(media_cache)').all() as Array<{ name: string }>;
        if (cacheCols.length && !cacheCols.some(c => c.name === 'relative_path')) this.db.exec("ALTER TABLE media_cache ADD COLUMN relative_path TEXT NOT NULL DEFAULT ''");
        const leaseCols = this.db.prepare('PRAGMA table_info(resource_leases)').all() as Array<{ name: string }>;
        if (!leaseCols.some(c => c.name === 'holder_kind')) this.db.exec('ALTER TABLE resource_leases ADD COLUMN holder_kind TEXT');
        if (!leaseCols.some(c => c.name === 'owner')) this.db.exec('ALTER TABLE resource_leases ADD COLUMN owner TEXT');

        // Create indexes after all columns are guaranteed to exist on both fresh and migrated databases
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS media_cache (
                work_key TEXT PRIMARY KEY,
                file_path TEXT NOT NULL,
                relative_path TEXT NOT NULL,
                bytes INTEGER NOT NULL,
                sha256 TEXT NOT NULL,
                media_json TEXT NOT NULL,
                metadata_json TEXT,
                audio_status TEXT,
                verified_at TEXT NOT NULL,
                source_task_id TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_tasks_output_dir ON tasks(output_dir);
            CREATE INDEX IF NOT EXISTS idx_tasks_output_alias ON tasks(output_alias);
            CREATE INDEX IF NOT EXISTS idx_tasks_updated_at ON tasks(updated_at);
            CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
            CREATE INDEX IF NOT EXISTS idx_tasks_agent_id ON tasks(agent_id);
            CREATE INDEX IF NOT EXISTS idx_items_task_status ON items(task_id, status);
            CREATE INDEX IF NOT EXISTS idx_items_task_key ON items(task_id, work_key);
            CREATE INDEX IF NOT EXISTS idx_items_platform_work_id ON items(platform, work_id);
            CREATE INDEX IF NOT EXISTS idx_media_cache_verified_at ON media_cache(verified_at);
        `);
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
            ...(typeof r.agent_id === 'string' && r.agent_id ? { agentId: r.agent_id } : {}),
            ...(typeof r.holder_kind === 'string' && r.holder_kind ? { holderKind: r.holder_kind } : {}),
            ...(typeof r.owner === 'string' && r.owner ? { owner: r.owner } : {}),
            ...(Boolean(r.force_redownload) ? { forceRedownload: true } : {}),
            ...(Boolean(r.allow_silent) ? { allowSilent: true } : {}),
            ...(r.convert_webp_to_png === 0 ? { convertWebpToPng: false } : {}),
            ...(typeof r.state_reason === 'string' && r.state_reason ? { stateReason: r.state_reason } : {}),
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
        if (typeof r.reason_detail === 'string' && r.reason_detail) entry.reasonDetail = r.reason_detail;
        if (typeof r.stage === 'string' && r.stage) entry.stage = r.stage;
        if (typeof r.advice === 'string' && r.advice) entry.advice = r.advice;
        if (typeof r.relative_path === 'string' && r.relative_path) entry.relativePath = r.relative_path;
        if (typeof r.media_json === 'string' && r.media_json) entry.media = JSON.parse(r.media_json) as Media;
        if (typeof r.metadata_json === 'string' && r.metadata_json) entry.metadata = JSON.parse(r.metadata_json);
        if (typeof r.audio_status === 'string' && r.audio_status) entry.audioStatus = r.audio_status as Entry['audioStatus'];
        if (typeof r.route === 'string' && r.route) entry.route = r.route as Entry['route'];
        if (typeof r.reused_from_task_id === 'string' && r.reused_from_task_id) entry.reusedFromTaskId = r.reused_from_task_id;
        if (typeof r.reused_from_path === 'string' && r.reused_from_path) entry.reusedFromPath = r.reused_from_path;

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

    assertOutputAliasAvailable(params: {
        kind: TaskKind;
        outputAlias: string;
        outputAliasRoot: string;
        outputDir: string;
    }): void {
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
            if (isBatchTaskKind(params.kind)) {
                if (other.kind === 'download_video') {
                    throw new BridgeError(
                        'batch_conflict',
                        `Output alias "${params.outputAlias}" is already used by single-task output ${other.taskId}; configure a separate batch alias`,
                        { existingTaskId: other.taskId },
                    );
                }
                continue;
            }
            if (isBatchTaskKind(other.kind) || other.outputDir === params.outputDir) {
                throw new BridgeError(
                    'batch_conflict',
                    `Output alias "${params.outputAlias}" is already owned by batch ${other.taskId}; use a separate output alias`,
                    { existingTaskId: other.taskId },
                );
            }
        }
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
        agentId?: string;
        owner?: string;
        forceRedownload?: boolean;
        allowSilent?: boolean;
        convertWebpToPng?: boolean;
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
                // Batch tasks get an isolated directory after a completed historical batch.
                if (isBatchTaskKind(params.kind)) {
                    if (other.kind === 'download_video') {
                        throw new BridgeError(
                            'batch_conflict',
                            `Output alias "${params.outputAlias}" is already used by single-task output ${other.taskId}; configure a separate batch alias`,
                            { existingTaskId: other.taskId },
                        );
                    }
                    continue;
                }
                // download_video must not write into a root owned by a batch, nor collide with same outputDir.
                if (isBatchTaskKind(other.kind) || other.outputDir === params.outputDir) {
                    throw new BridgeError(
                        'batch_conflict',
                        `Output alias "${params.outputAlias}" is already owned by batch ${other.taskId}; use a separate output alias`,
                        { existingTaskId: other.taskId },
                    );
                }
            }

            const now = new Date().toISOString();
            const prefix = isBatchTaskKind(params.kind) ? 'arc' : 'vid';
            const taskId = `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

            const platformStates: PlatformStates = {};
            for (const r of params.rows) {
                if (!platformStates[r.platform]) {
                    platformStates[r.platform] = { state: 'idle', consecutiveDenials: 0 };
                }
            }

            const safeAgentId = params.agentId ? clip(params.agentId, 64) : null;
            const safeOwner = params.owner ? clip(params.owner, 64) : null;

            this.db.prepare(`
                INSERT INTO tasks (
                    task_id, kind, state, revision, input_path, input_sha256, selection_json,
                    source_ref, output_alias, output_dir, dedup_key, agent_id, owner,
                    force_redownload, allow_silent, convert_webp_to_png,
                    platform_state_json, created_at, updated_at
                ) VALUES (?, ?, 'queued', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                safeAgentId,
                safeOwner,
                params.forceRedownload ? 1 : 0,
                params.allowSilent ? 1 : 0,
                params.convertWebpToPng !== false ? 1 : 0,
                JSON.stringify(platformStates),
                now,
                now,
            );

            const insertItem = this.db.prepare(`
                INSERT INTO items (
                    task_id, idx, platform, sheet, row_num, work_id, work_key,
                    title, author, duration, has_audio, status, reason, stage, advice,
                    metadata_json, audio_status, rounds, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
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
                    r.metadata ? JSON.stringify(r.metadata) : null,
                    r.hasAudio === false ? 'silent_allowed' : null,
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

    getTaskByDedupKey(dedupKey: string): { task: TaskRecord; totalRows: number } | undefined {
        const row = this.db.prepare('SELECT * FROM tasks WHERE dedup_key = ?').get(dedupKey) as Record<string, unknown> | undefined;
        if (!row) return undefined;
        const task = this.parseTaskRow(row);
        const cnt = this.db.prepare('SELECT COUNT(*) AS c FROM items WHERE task_id = ?').get(task.taskId) as { c: number };
        return { task, totalRows: Number(cnt.c) };
    }

    listTasksByOutputAlias(outputAlias: string): TaskRecord[] {
        const rows = this.db.prepare('SELECT * FROM tasks WHERE output_alias = ? ORDER BY created_at ASC').all(outputAlias) as Record<string, unknown>[];
        return rows.map(row => this.parseTaskRow(row));
    }

    findExistingWorkCandidates(platform: Platform, workId: string, excludeTaskId?: string): ExistingWorkMatch[] {
        if (!workId) return [];
        const baseSql = `
            SELECT i.*
            FROM items i
            JOIN tasks t ON t.task_id = i.task_id
            WHERE i.platform = ?
              AND i.work_id = ?
              ${excludeTaskId ? 'AND i.task_id != ?' : ''}
              AND (
                  i.status IN ('downloaded', 'reused')
                  OR (t.state IN ('queued', 'running', 'paused', 'interrupted') AND i.status IN ('pending', 'waiting', 'unverified'))
                  OR (t.state != 'cancelled' AND i.status IN ('waiting', 'unverified'))
              )
            ORDER BY
                CASE
                    WHEN i.status IN ('downloaded', 'reused') THEN 0
                    WHEN t.state IN ('running', 'queued') THEN 1
                    WHEN t.state IN ('paused', 'interrupted') THEN 2
                    ELSE 3
                END ASC,
                i.updated_at DESC
        `;
        const rows = (excludeTaskId
            ? this.db.prepare(baseSql).all(platform, workId, excludeTaskId)
            : this.db.prepare(baseSql).all(platform, workId)) as Record<string, unknown>[];

        const matches: ExistingWorkMatch[] = [];
        for (const row of rows) {
            const item = this.parseItemRow(row);
            const task = this.getTask(item.taskId);
            if (!task) continue;
            const cnt = this.db.prepare('SELECT COUNT(*) AS c FROM items WHERE task_id = ?').get(task.taskId) as { c: number };
            matches.push({ task, item, totalRows: Number(cnt.c) });
        }
        return matches;
    }

    listRecentTasks(limit = 10): TaskRecord[] {
        const rows = this.db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(limit) as Record<string, unknown>[];
        return rows.map(r => this.parseTaskRow(r));
    }

    listTasks(filters?: { limit?: number; state?: TaskState; agentId?: string }): { tasks: TaskListItem[]; total: number; limit: number } {
        const limit = Math.min(100, Math.max(1, filters?.limit ?? 20));
        const clauses: string[] = [];
        const params: Array<string | number> = [];

        if (filters?.state) {
            clauses.push('state = ?');
            params.push(filters.state);
        }
        if (filters?.agentId) {
            clauses.push('agent_id = ?');
            params.push(filters.agentId);
        }
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
        const countRow = this.db.prepare(`SELECT COUNT(*) AS c FROM tasks ${where}`).get(...params) as { c: number };
        const rows = this.db.prepare(
            `SELECT * FROM tasks ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
        ).all(...params, limit) as Record<string, unknown>[];

        const tasks: TaskListItem[] = rows.map(r => {
            const task = this.parseTaskRow(r);
            const items = this.getItems(task.taskId);
            const counts = this.computeCounts(items);
            const pause = computePauseInfo(task, items);
            return {
                taskId: task.taskId,
                kind: task.kind,
                state: task.state,
                revision: task.revision,
                outputAlias: task.outputAlias,
                totalRows: items.length,
                counts,
                ...(task.agentId ? { agentId: task.agentId } : {}),
                ...(task.owner ? { owner: task.owner } : {}),
                ...(pause.pauseReason ? { pauseReason: pause.pauseReason } : {}),
                ...(pause.pauseDetail ? { pauseDetail: pause.pauseDetail } : {}),
                ...(task.stateReason ? { stateReason: task.stateReason } : {}),
                createdAt: task.createdAt,
                updatedAt: task.updatedAt,
            };
        });

        return { tasks, total: Number(countRow.c), limit };
    }

    buildQueueTaskView(taskId: string): QueueTaskView | undefined {
        const task = this.getTask(taskId);
        if (!task) return undefined;
        const items = this.getItems(taskId);
        const counts = this.computeCounts(items);
        const pause = computePauseInfo(task, items);
        return {
            taskId: task.taskId,
            kind: task.kind,
            state: task.state,
            revision: task.revision,
            outputAlias: task.outputAlias,
            totalRows: items.length,
            unfinished: counts.unfinished,
            ...(task.agentId ? { agentId: task.agentId } : {}),
            ...(task.owner ? { owner: task.owner } : {}),
            ...(pause.pauseReason ? { pauseReason: pause.pauseReason } : {}),
            ...(pause.pauseDetail ? { pauseDetail: pause.pauseDetail } : {}),
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
        };
    }

    // --- Persistent browser/resource leases ---

    private parseLeaseRow(r: Record<string, unknown>): ResourceLeaseRecord {
        return {
            resource: String(r.resource),
            ownerId: String(r.owner_id),
            taskId: String(r.task_id),
            ...(typeof r.agent_id === 'string' && r.agent_id ? { agentId: r.agent_id } : {}),
            ...(typeof r.holder_kind === 'string' && r.holder_kind ? { holderKind: r.holder_kind } : {}),
            ...(typeof r.owner === 'string' && r.owner ? { owner: r.owner } : {}),
            pid: Number(r.pid),
            acquiredAt: String(r.acquired_at),
            heartbeatAt: String(r.heartbeat_at),
            expiresAt: String(r.expires_at),
        };
    }

    acquireLease(params: {
        resource: string;
        ownerId: string;
        taskId: string;
        agentId?: string;
        holderKind?: string;
        owner?: string;
        pid?: number;
        ttlMs?: number;
        nowMs?: number;
    }): { acquired: boolean; lease: ResourceLeaseRecord } {
        return this.withTransaction(() => {
            const nowMs = params.nowMs ?? Date.now();
            const ttlMs = Math.max(1_000, params.ttlMs ?? DEFAULT_LEASE_TTL_MS);
            const existingRow = this.db.prepare('SELECT * FROM resource_leases WHERE resource = ?').get(params.resource) as Record<string, unknown> | undefined;
            if (existingRow) {
                const existing = this.parseLeaseRow(existingRow);
                const expMs = Date.parse(existing.expiresAt);
                if (Number.isFinite(expMs) && expMs > nowMs && existing.ownerId !== params.ownerId) {
                    return { acquired: false, lease: existing };
                }
            }
            const nowIso = new Date(nowMs).toISOString();
            const expIso = new Date(nowMs + ttlMs).toISOString();
            const safeAgent = params.agentId ? clip(params.agentId, 64) : null;
            const safeHolderKind = params.holderKind ? clip(params.holderKind, 64) : null;
            const safeOwner = params.owner ? clip(params.owner, 64) : null;
            this.db.prepare(`
                INSERT INTO resource_leases (resource, owner_id, task_id, agent_id, holder_kind, owner, pid, acquired_at, heartbeat_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(resource) DO UPDATE SET
                    owner_id = excluded.owner_id,
                    task_id = excluded.task_id,
                    agent_id = excluded.agent_id,
                    holder_kind = excluded.holder_kind,
                    owner = excluded.owner,
                    pid = excluded.pid,
                    acquired_at = excluded.acquired_at,
                    heartbeat_at = excluded.heartbeat_at,
                    expires_at = excluded.expires_at
            `).run(
                params.resource,
                params.ownerId,
                params.taskId,
                safeAgent,
                safeHolderKind,
                safeOwner,
                params.pid ?? process.pid,
                nowIso,
                nowIso,
                expIso,
            );
            const saved = this.db.prepare('SELECT * FROM resource_leases WHERE resource = ?').get(params.resource) as Record<string, unknown>;
            return { acquired: true, lease: this.parseLeaseRow(saved) };
        });
    }

    renewLease(resource: string, ownerId: string, ttlMs = DEFAULT_LEASE_TTL_MS, nowMs = Date.now()): boolean {
        if (this.closed) return false;
        const nowIso = new Date(nowMs).toISOString();
        const expIso = new Date(nowMs + Math.max(1_000, ttlMs)).toISOString();
        const res = this.db.prepare(`
            UPDATE resource_leases
            SET heartbeat_at = ?, expires_at = ?
            WHERE resource = ? AND owner_id = ?
        `).run(nowIso, expIso, resource, ownerId);
        return Number(res.changes) > 0;
    }

    releaseLease(resource: string, ownerId?: string): boolean {
        if (this.closed) return false;
        const res = ownerId
            ? this.db.prepare('DELETE FROM resource_leases WHERE resource = ? AND owner_id = ?').run(resource, ownerId)
            : this.db.prepare('DELETE FROM resource_leases WHERE resource = ?').run(resource);
        return Number(res.changes) > 0;
    }

    getLease(resource: string, nowMs = Date.now()): ResourceLeaseRecord | undefined {
        const row = this.db.prepare('SELECT * FROM resource_leases WHERE resource = ?').get(resource) as Record<string, unknown> | undefined;
        if (!row) return undefined;
        const lease = this.parseLeaseRow(row);
        const expMs = Date.parse(lease.expiresAt);
        if (!Number.isFinite(expMs) || expMs <= nowMs) {
            return undefined;
        }
        return lease;
    }

    clearLeasesOnStartup(): number {
        return this.withTransaction(() => {
            const res = this.db.prepare('DELETE FROM resource_leases').run();
            return Number(res.changes);
        });
    }

    // --- Persistent WebSocket diagnostics (never stores pairing secrets) ---

    private parseWsDiagRow(r: Record<string, unknown>): WsDiagnosticsRecord {
        return {
            connected: Boolean(r.connected),
            ...(typeof r.extension_id === 'string' && r.extension_id ? { extensionId: r.extension_id } : {}),
            ...(typeof r.extension_version === 'string' && r.extension_version ? { extensionVersion: r.extension_version } : {}),
            reconnectCount: Number(r.reconnect_count ?? 0),
            lastConnectedAt: typeof r.last_connected_at === 'string' ? r.last_connected_at : null,
            lastDisconnectedAt: typeof r.last_disconnected_at === 'string' ? r.last_disconnected_at : null,
            lastDisconnectReason: typeof r.last_disconnect_reason === 'string' ? r.last_disconnect_reason : null,
            updatedAt: String(r.updated_at),
        };
    }

    getWsDiagnostics(): WsDiagnosticsRecord {
        const row = this.db.prepare('SELECT * FROM ws_diagnostics WHERE name = ?').get(WS_DIAG_NAME) as Record<string, unknown> | undefined;
        if (row) return this.parseWsDiagRow(row);
        return {
            connected: false,
            reconnectCount: 0,
            lastConnectedAt: null,
            lastDisconnectedAt: null,
            lastDisconnectReason: null,
            updatedAt: new Date(0).toISOString(),
        };
    }

    recordWsConnected(info: { extensionId: string; version: string; connectedAt?: string }): WsDiagnosticsRecord {
        if (this.closed) return this.getWsDiagnostics();
        return this.withTransaction(() => {
            const now = info.connectedAt ?? new Date().toISOString();
            const existing = this.db.prepare('SELECT * FROM ws_diagnostics WHERE name = ?').get(WS_DIAG_NAME) as Record<string, unknown> | undefined;
            const prevReconnects = existing ? Number(existing.reconnect_count ?? 0) : 0;
            const hadPriorConnection = Boolean(existing && typeof existing.last_connected_at === 'string' && existing.last_connected_at);
            const nextReconnects = hadPriorConnection ? prevReconnects + 1 : 0;

            this.db.prepare(`
                INSERT INTO ws_diagnostics (
                    name, connected, extension_id, extension_version, reconnect_count,
                    last_connected_at, last_disconnected_at, last_disconnect_reason, updated_at
                ) VALUES (?, 1, ?, ?, ?, ?, NULL, NULL, ?)
                ON CONFLICT(name) DO UPDATE SET
                    connected = 1,
                    extension_id = excluded.extension_id,
                    extension_version = excluded.extension_version,
                    reconnect_count = excluded.reconnect_count,
                    last_connected_at = excluded.last_connected_at,
                    updated_at = excluded.updated_at
            `).run(
                WS_DIAG_NAME,
                clip(info.extensionId, 64),
                clip(info.version, 64),
                nextReconnects,
                now,
                now,
            );
            return this.getWsDiagnostics();
        });
    }

    recordWsDisconnected(info: { reason: string; disconnectedAt?: string }): WsDiagnosticsRecord {
        if (this.closed) {
            return {
                connected: false,
                reconnectCount: 0,
                lastConnectedAt: null,
                lastDisconnectedAt: null,
                lastDisconnectReason: null,
                updatedAt: new Date().toISOString(),
            };
        }
        return this.withTransaction(() => {
            const now = info.disconnectedAt ?? new Date().toISOString();
            const safeReason = clip(info.reason || 'disconnected', 64);
            this.db.prepare(`
                INSERT INTO ws_diagnostics (
                    name, connected, reconnect_count, last_disconnected_at, last_disconnect_reason, updated_at
                ) VALUES (?, 0, 0, ?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET
                    connected = 0,
                    last_disconnected_at = excluded.last_disconnected_at,
                    last_disconnect_reason = excluded.last_disconnect_reason,
                    updated_at = excluded.updated_at
            `).run(WS_DIAG_NAME, now, safeReason, now);
            return this.getWsDiagnostics();
        });
    }

    reconcileWsDiagnosticsOnStartup(): WsDiagnosticsRecord {
        return this.withTransaction(() => {
            const existing = this.db.prepare('SELECT * FROM ws_diagnostics WHERE name = ?').get(WS_DIAG_NAME) as Record<string, unknown> | undefined;
            if (existing && Boolean(existing.connected)) {
                const now = new Date().toISOString();
                this.db.prepare(`
                    UPDATE ws_diagnostics
                    SET connected = 0, last_disconnected_at = ?, last_disconnect_reason = 'daemon_restarted', updated_at = ?
                    WHERE name = ?
                `).run(now, now, WS_DIAG_NAME);
            }
            return this.getWsDiagnostics();
        });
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

    updateTaskState(
        taskId: string,
        state: TaskState,
        options?: { bumpRevision?: boolean; platformStates?: PlatformStates; stateReason?: string | null },
    ): number {
        const now = new Date().toISOString();
        const bump = options?.bumpRevision !== false ? 1 : 0;
        const sets = ['state = ?', 'revision = revision + ?', 'updated_at = ?'];
        const vals: Array<string | number | null> = [state, bump, now];
        if (options?.platformStates) {
            sets.push('platform_state_json = ?');
            vals.push(JSON.stringify(options.platformStates));
        }
        if (options?.stateReason !== undefined) {
            sets.push('state_reason = ?');
            vals.push(options.stateReason ? clip(options.stateReason, 128) : null);
        }
        vals.push(taskId);
        this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE task_id = ?`).run(...vals);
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
            reasonDetail?: string | null;
            stage?: string | null;
            advice?: string | null;
            relativePath?: string | null;
            media?: Media | null;
            metadata?: import('../contracts/index.js').WorkMetadata | null;
            audioStatus?: Entry['audioStatus'] | null;
            route?: Entry['route'] | null;
            reusedFromTaskId?: string | null;
            reusedFromPath?: string | null;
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
            if (patch.reasonDetail !== undefined) { sets.push('reason_detail = ?'); vals.push(patch.reasonDetail ? clip(patch.reasonDetail, 64) : null); }
            if (patch.stage !== undefined) { sets.push('stage = ?'); vals.push(patch.stage); }
            if (patch.advice !== undefined) { sets.push('advice = ?'); vals.push(patch.advice ? redactSecrets(patch.advice) : null); }
            if (patch.relativePath !== undefined) { sets.push('relative_path = ?'); vals.push(patch.relativePath); }
            if (patch.media !== undefined) { sets.push('media_json = ?'); vals.push(patch.media ? JSON.stringify(patch.media) : null); }
            if (patch.metadata !== undefined) { sets.push('metadata_json = ?'); vals.push(patch.metadata ? JSON.stringify(patch.metadata) : null); }
            if (patch.audioStatus !== undefined) { sets.push('audio_status = ?'); vals.push(patch.audioStatus ?? null); }
            if (patch.route !== undefined) { sets.push('route = ?'); vals.push(patch.route); }
            if (patch.reusedFromTaskId !== undefined) { sets.push('reused_from_task_id = ?'); vals.push(patch.reusedFromTaskId ?? null); }
            if (patch.reusedFromPath !== undefined) { sets.push('reused_from_path = ?'); vals.push(patch.reusedFromPath ?? null); }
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

    getMediaCache(workKey: string): {
        workKey: string; filePath: string; relativePath: string; bytes: number; sha256: string; media: Media;
        metadata?: import('../contracts/index.js').WorkMetadata; audioStatus?: Entry['audioStatus'];
        verifiedAt: string; sourceTaskId?: string;
    } | undefined {
        const row = this.db.prepare('SELECT * FROM media_cache WHERE work_key = ?').get(workKey) as Record<string, unknown> | undefined;
        if (!row) return undefined;
        try {
            return {
                workKey: String(row.work_key), filePath: String(row.file_path), relativePath: String(row.relative_path), bytes: Number(row.bytes), sha256: String(row.sha256),
                media: JSON.parse(String(row.media_json)) as Media,
                ...(typeof row.metadata_json === 'string' ? {metadata: JSON.parse(row.metadata_json)} : {}),
                ...(typeof row.audio_status === 'string' ? {audioStatus: row.audio_status as Entry['audioStatus']} : {}),
                verifiedAt: String(row.verified_at),
                ...(typeof row.source_task_id === 'string' ? {sourceTaskId: row.source_task_id} : {}),
            };
        } catch { return undefined; }
    }

    upsertMediaCache(params: {
        workKey: string; filePath: string; relativePath: string; bytes: number; sha256: string; media: Media;
        metadata?: import('../contracts/index.js').WorkMetadata; audioStatus?: Entry['audioStatus']; sourceTaskId?: string;
    }): void {
        this.db.prepare(`
            INSERT INTO media_cache(work_key,file_path,relative_path,bytes,sha256,media_json,metadata_json,audio_status,verified_at,source_task_id)
            VALUES(?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(work_key) DO UPDATE SET file_path=excluded.file_path,relative_path=excluded.relative_path,bytes=excluded.bytes,sha256=excluded.sha256,
              media_json=excluded.media_json,metadata_json=excluded.metadata_json,audio_status=excluded.audio_status,
              verified_at=excluded.verified_at,source_task_id=excluded.source_task_id
        `).run(params.workKey, params.filePath, params.relativePath, params.bytes, params.sha256, JSON.stringify(params.media), params.metadata ? JSON.stringify(params.metadata) : null,
            params.audioStatus ?? null, new Date().toISOString(), params.sourceTaskId ?? null);
    }

    deleteMediaCache(workKey: string): void {
        this.db.prepare('DELETE FROM media_cache WHERE work_key = ?').run(workKey);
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
            ...(i.entry.reasonDetail ? { reasonDetail: clip(i.entry.reasonDetail, 32) } : {}),
            advice: clip(i.entry.advice || defaultAdviceForReason(i.entry.reason || i.entry.status, i.entry.reasonDetail), 72),
        }));

        const pause = computePauseInfo(task, items);
        const nextStep = clip(computeNextStep(task, counts, pause), 120);

        const summary: TaskSummary = {
            taskId: task.taskId,
            state: task.state,
            revision: task.revision,
            ...(task.agentId ? { agentId: clip(task.agentId, 64) } : {}),
            ...(task.owner ? { owner: clip(task.owner, 64) } : {}),
            ...(pause.pauseReason ? { pauseReason: clip(pause.pauseReason, 40) } : {}),
            ...(pause.pauseDetail ? { pauseDetail: clip(pause.pauseDetail, 40) } : {}),
            ...(task.stateReason ? { stateReason: clip(task.stateReason, 64) } : {}),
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
            ...(i.entry.reasonDetail ? { reasonDetail: i.entry.reasonDetail } : {}),
            ...(i.entry.advice ? { advice: i.entry.advice } : {}),
        }));
        const pause = computePauseInfo(task, items);

        return {
            taskId: task.taskId,
            state: task.state,
            ...(task.agentId ? { agentId: task.agentId } : {}),
            ...(task.owner ? { owner: task.owner } : {}),
            ...(pause.pauseReason ? { pauseReason: pause.pauseReason } : {}),
            ...(pause.pauseDetail ? { pauseDetail: pause.pauseDetail } : {}),
            ...(task.stateReason ? { stateReason: task.stateReason } : {}),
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

export function computePauseInfo(task: TaskRecord, items: ItemRecord[]): { pauseReason?: string; pauseDetail?: string } {
    if (task.state !== 'paused') return {};
    const pausedPlatforms = (['xhs', 'dy'] as Platform[])
        .map(p => task.platformStates[p])
        .filter((ps): ps is PlatformStateEntry => ps?.state === 'paused');
    if (pausedPlatforms.length > 0) {
        const primary = pausedPlatforms[0];
        return { pauseReason: primary.reason ?? 'paused' };
    }
    const waitingItem = items.find(i => i.entry.status === 'waiting' && i.entry.reason !== 'watermark_choice');
    if (waitingItem) {
        return {
            pauseReason: waitingItem.entry.reason ?? 'waiting',
            ...(waitingItem.entry.reasonDetail ? { pauseDetail: waitingItem.entry.reasonDetail } : {}),
        };
    }
    return { pauseReason: 'waiting' };
}

export function defaultAdviceForReason(reason: string, reasonDetail?: string): string {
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
            switch (reasonDetail) {
                case 'user_activated':
                    return '用户手动切换并接管了专用标签页，确认就绪后调用 resume_task';
                case 'tab_closed':
                    return '专用抓取标签页已被关闭，确认浏览器就绪后调用 resume_task';
                case 'tab_navigated':
                    return '专用抓取标签页被手动跳转到其他页面，确认就绪后调用 resume_task';
                case 'window_closed':
                    return '承载专用标签页的浏览器窗口已关闭，重新打开浏览器后调用 resume_task';
                case 'page_refreshed':
                    return '专用抓取标签页反复刷新或重载中断，确认页面稳定后调用 resume_task';
                default:
                    return '用户接管或关闭了专用标签，确认就绪后调用 resume_task';
            }
        case 'browser_lease_busy':
            return '浏览器资源租约被其他任务占用，等待释放后自动继续或调用 resume_task';
        case 'duplicate_work':
            return '作品已在其他任务中处理或归档，已跳过重复下载';
        case 'cancelled_by_user':
            return '任务已取消，已完成的条目文件已保留';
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

function computeNextStep(
    task: TaskRecord,
    counts: TaskCounts,
    pause?: { pauseReason?: string; pauseDetail?: string },
): string {
    if (task.reportError) {
        return '报告生成或回读复核失败，请检查目录权限/文件状态后调用 resume_task 重新生成报告';
    }
    const now = Date.now();
    const pausedPlatforms = (['xhs', 'dy'] as Platform[]).filter(p => task.platformStates[p]?.state === 'paused');
    if (task.state === 'completed') {
        return '任务全部完成，可调用 get_report 查看归档索引';
    }
    if (task.state === 'cancelled') {
        return '任务已取消，已完成文件已保留；可调用 get_report 查看或重新提交新任务';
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
            if (pause?.pauseReason === 'tab_taken') {
                const suffix = pause.pauseDetail && pause.pauseDetail !== 'unknown' ? `(${pause.pauseDetail})` : '';
                return `专用标签被接管${suffix}，确认就绪后调用 resume_task`;
            }
            if (pause?.pauseReason === 'browser_lease_busy') {
                return '浏览器资源租约被占用，等待释放后调用 resume_task';
            }
            return '等待浏览器扩展重连以继续补链行，或调用 resume_task';
        }
        return `已暂停(${reasons || pause?.pauseReason || 'waiting'})，等待冷却或完成人工处理后调用 resume_task`;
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
