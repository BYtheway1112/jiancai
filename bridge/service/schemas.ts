import { z } from 'zod';
import type { Failure, FromChrome, Method, Platform, TabTakenDetail, TaskState } from '../contracts/index.js';

export const nonEmptyString = z.string().trim().min(1).max(4096);
export const safeTaskIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, 'Invalid taskId');
export const safeAliasSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, 'Invalid alias');
export const safeActorSchema = z.string().trim().regex(/^[A-Za-z0-9._:@-]{1,64}$/, 'Invalid actor identifier');
export const safeReasonSchema = z.string().trim().regex(/^[A-Za-z0-9._: -]{1,128}$/, 'Invalid reason');

export const TASK_STATES = [
    'queued',
    'running',
    'paused',
    'interrupted',
    'completed',
    'partial',
    'failed',
    'cancelled',
] as const;

export const taskStateSchema: z.ZodType<TaskState> = z.enum(TASK_STATES);

export const TAB_TAKEN_DETAILS = [
    'user_activated',
    'tab_closed',
    'tab_navigated',
    'window_closed',
    'page_refreshed',
    'unknown',
] as const;

export const tabTakenDetailSchema: z.ZodType<TabTakenDetail> = z.enum(TAB_TAKEN_DETAILS);

export const jiancaiStatusArgsSchema = z.object({}).strict();

export const downloadVideoArgsSchema = z.object({
    url: z.string().trim().min(1).max(4096).optional(),
    sourceRef: safeAliasSchema.optional(),
    expectedId: z.string().trim().min(1).max(64).optional(),
    output: safeAliasSchema.optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
    forceRedownload: z.boolean().optional(),
    allowSilent: z.boolean().optional(),
}).strict().refine(
    data => Boolean(data.url) !== Boolean(data.sourceRef),
    { message: 'Provide exactly one of url or sourceRef' },
);

export const inspectWorkArgsSchema = z.object({
    url: z.string().trim().min(1).max(4096),
    expectedId: z.string().trim().min(1).max(64).optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
}).strict();

export const downloadMediaArgsSchema = z.object({
    url: z.string().trim().min(1).max(4096),
    expectedId: z.string().trim().min(1).max(64).optional(),
    output: safeAliasSchema.optional(),
    mediaMode: z.enum(['auto', 'video', 'image']).optional(),
    convertWebpToPng: z.boolean().optional(),
    forceRedownload: z.boolean().optional(),
    allowSilent: z.boolean().optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
}).strict();

export const extractCommentsArgsSchema = z.object({
    url: z.string().trim().min(1).max(4096),
    expectedId: z.string().trim().min(1).max(64).optional(),
    limit: z.number().int().positive().max(5000).optional(),
    includeReplies: z.boolean().optional(),
    output: safeAliasSchema.optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
}).strict();

export const resumeCommentsArgsSchema = z.object({
    url: z.string().trim().min(1).max(4096),
    expectedId: z.string().trim().min(1).max(64).optional(),
    limit: z.number().int().positive().max(5000).optional(),
    includeReplies: z.boolean().optional(),
    output: safeAliasSchema.optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
}).strict();

export const commentFilterFields = {
    includeKeywords: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
    excludeKeywords: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
    author: z.string().trim().min(1).max(256).optional(),
    minLikes: z.number().int().nonnegative().max(10_000_000).optional(),
    since: z.number().int().nonnegative().optional(),
    until: z.number().int().nonnegative().optional(),
    kind: z.enum(['all', 'root', 'reply']).optional(),
};

export const filterCommentsArgsSchema = z.object({
    input: z.string().trim().min(1).max(4096),
    ...commentFilterFields,
    output: safeAliasSchema.optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
}).strict().refine(data => data.since === undefined || data.until === undefined || data.since <= data.until, {
    message: 'since must be earlier than or equal to until',
});

export const parseArchiveIntentArgsSchema = z.object({
    text: z.string().trim().min(1).max(4096),
}).strict();

export const ALLOWED_SHEETS = ['小红书视频', '抖音视频'] as const;

export const archiveExcelArgsSchema = z.object({
    input: z.string().trim().min(1).max(1024).refine(
        v => v.toLowerCase().endsWith('.xlsx'),
        { message: 'Input workbook must have a .xlsx extension' },
    ),
    sheets: z.array(z.enum(ALLOWED_SHEETS)).min(1).max(2).optional(),
    rows: z.array(z.number().int().positive().max(1_000_000)).min(1).max(100_000).optional(),
    output: safeAliasSchema.optional(),
    dryRun: z.boolean().optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
    forceRedownload: z.boolean().optional(),
    allowSilent: z.boolean().optional(),
}).strict();

export const getTaskArgsSchema = z.object({
    taskId: safeTaskIdSchema,
    sinceRevision: z.number().int().nonnegative().optional(),
    waitMs: z.number().int().nonnegative().max(60_000).optional(),
}).strict();

export const resumeTaskArgsSchema = z.object({
    taskId: safeTaskIdSchema,
    filter: z.enum(['unfinished', 'unverified', 'failed']).optional(),
}).strict();

export const retryFailedArgsSchema = z.object({
    taskId: safeTaskIdSchema,
}).strict();

export const getReportArgsSchema = z.object({
    taskId: safeTaskIdSchema,
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().max(100).optional(),
}).strict();

export const listTasksArgsSchema = z.object({
    limit: z.number().int().positive().max(100).optional(),
    state: taskStateSchema.optional(),
    agentId: safeActorSchema.optional(),
}).strict();

export const getQueueArgsSchema = z.object({}).strict();

export const cancelTaskArgsSchema = z.object({
    taskId: safeTaskIdSchema,
    reason: safeReasonSchema.optional(),
}).strict();

export const taskConsoleArgsSchema = z.object({
    limit: z.number().int().positive().max(100).optional(),
    query: z.string().trim().max(256).optional(),
    state: taskStateSchema.optional(),
    agentId: safeActorSchema.optional(),
}).strict();

export const inspectCommentLinksArgsSchema = z.object({
    input: nonEmptyString.max(4096),
    output: safeAliasSchema.optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
}).strict();

export const saveArchiveRuleArgsSchema = z.object({
    name: z.string().trim().min(1).max(80),
    template: z.string().trim().min(1).max(512),
    collision: z.enum(['suffix', 'skip', 'overwrite']).optional(),
    description: z.string().trim().max(512).optional(),
}).strict();

export const listArchiveRulesArgsSchema = z.object({}).strict();

export const previewArchiveRuleArgsSchema = z.object({
    rule: z.string().trim().min(1).max(80).optional(),
    template: z.string().trim().min(1).max(512).optional(),
    platform: z.enum(['xhs', 'dy']).optional(),
    author: z.string().max(256).optional(),
    title: z.string().max(512).optional(),
    workId: z.string().max(128).optional(),
    date: z.string().max(64).optional(),
    kind: z.string().max(64).optional(),
    tag: z.string().max(128).optional(),
}).strict().refine(data => Boolean(data.rule) !== Boolean(data.template), {message: 'Provide exactly one of rule or template'});

export const exportObsidianArgsSchema = z.object({
    input: nonEmptyString.max(4096),
    output: safeAliasSchema.optional(),
    rule: z.string().trim().max(80).optional(),
    tag: z.string().trim().max(128).optional(),
    includeComments: z.boolean().optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
}).strict();

export const createArchiveManifestArgsSchema = z.object({
    urls: z.array(z.string().trim().min(1).max(4096)).min(1).max(5000),
    output: safeAliasSchema.optional(),
    kind: z.enum(['creator', 'collection', 'series', 'mixed']).optional(),
    title: z.string().trim().max(512).optional(),
    author: z.string().trim().max(256).optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
}).strict();

export const archiveManifestArgsSchema = z.object({
    manifestId: nonEmptyString.max(4096),
    indices: z.array(z.number().int().positive().max(1_000_000)).max(100_000).optional(),
    rows: z.array(z.number().int().positive().max(1_000_000)).max(100_000).optional(),
    contentType: z.enum(['video', 'image', 'all']).optional(),
    dryRun: z.boolean().optional(),
    output: safeAliasSchema.optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
    forceRedownload: z.boolean().optional(),
    allowSilent: z.boolean().optional(),
}).strict();

export const discoverArchiveManifestArgsSchema = z.object({
    url: z.string().trim().min(1).max(4096).optional(),
    fromWorkUrl: z.string().trim().min(1).max(4096).optional(),
    scope: z.enum(['creator', 'collection']).optional(),
    kind: z.enum(['creator', 'collection', 'series', 'mixed']).optional(),
    mixId: z.string().trim().min(1).max(128).optional(),
    collectionId: z.string().trim().min(1).max(128).optional(),
    limit: z.number().int().positive().max(5000).optional(),
    since: z.number().int().nonnegative().optional(),
    until: z.number().int().nonnegative().optional(),
    afterWorkId: z.string().trim().min(1).max(64).optional(),
    beforeWorkId: z.string().trim().min(1).max(64).optional(),
    keyword: z.string().trim().min(1).max(128).optional(),
    excludeIds: z.array(z.string().trim().min(1).max(128)).max(5000).optional(),
    keywords: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
    contentType: z.enum(['video', 'image', 'all']).optional(),
    output: safeAliasSchema.optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
}).strict().refine(data => data.url || data.fromWorkUrl, {
    message: 'url or fromWorkUrl is required',
}).refine(data => data.since === undefined || data.until === undefined || data.since <= data.until, {
    message: 'since must be earlier than or equal to until',
});

export const syncCommentsFeishuArgsSchema = z.object({
    input: nonEmptyString.max(4096),
    targetId: nonEmptyString.max(256),
    mode: z.enum(['summary', 'selected', 'files']).optional(),
    maxComments: z.number().int().positive().max(500).optional(),
    uploadFiles: z.boolean().optional(),
    dryRun: z.boolean().optional(),
    agentId: safeActorSchema.optional(),
    owner: safeActorSchema.optional(),
}).strict();

export const emptyArgsSchema = z.object({}).strict();

export const methodSchemas = {
    jiancai_status: jiancaiStatusArgsSchema,
    download_video: downloadVideoArgsSchema,
    download_media: downloadMediaArgsSchema,
    inspect_work: inspectWorkArgsSchema,
    extract_comments: extractCommentsArgsSchema,
    resume_comments: resumeCommentsArgsSchema,
    filter_comments: filterCommentsArgsSchema,
    parse_archive_intent: parseArchiveIntentArgsSchema,
    archive_excel: archiveExcelArgsSchema,
    archive_manifest: archiveManifestArgsSchema,
    get_task: getTaskArgsSchema,
    resume_task: resumeTaskArgsSchema,
    retry_failed: retryFailedArgsSchema,
    get_report: getReportArgsSchema,
    list_tasks: listTasksArgsSchema,
    get_queue: getQueueArgsSchema,
    cancel_task: cancelTaskArgsSchema,
    task_console: taskConsoleArgsSchema,
    inspect_comment_links: inspectCommentLinksArgsSchema,
    save_archive_rule: saveArchiveRuleArgsSchema,
    list_archive_rules: listArchiveRulesArgsSchema,
    preview_archive_rule: previewArchiveRuleArgsSchema,
    export_obsidian: exportObsidianArgsSchema,
    create_archive_manifest: createArchiveManifestArgsSchema,
    discover_archive_manifest: discoverArchiveManifestArgsSchema,
    sync_comments_feishu: syncCommentsFeishuArgsSchema,
    stop: emptyArgsSchema,
    pair: emptyArgsSchema,
    unpair: emptyArgsSchema,
} satisfies Record<Method, z.ZodTypeAny>;

export const ipcRequestSchema = z.object({
    id: z.string().min(1).max(128),
    method: z.enum([
        'jiancai_status',
        'download_video',
        'download_media',
        'inspect_work',
        'extract_comments',
        'resume_comments',
        'filter_comments',
        'parse_archive_intent',
        'archive_excel',
        'archive_manifest',
        'get_task',
        'resume_task',
        'retry_failed',
        'get_report',
        'list_tasks',
        'get_queue',
        'cancel_task',
        'task_console',
        'inspect_comment_links',
        'save_archive_rule',
        'list_archive_rules',
        'preview_archive_rule',
        'export_obsidian',
        'create_archive_manifest',
        'discover_archive_manifest',
        'sync_comments_feishu',
        'stop',
        'pair',
        'unpair',
    ]),
    args: z.record(z.string(), z.unknown()).default({}),
}).strict();

const platformSchema: z.ZodType<Platform> = z.enum(['xhs', 'dy']);

const failureValues = [
    'id_conflict',
    'need_source',
    'login',
    'verification',
    'restricted',
    'deleted',
    'private',
    'watermark_choice',
    'unsupported',
    'no_video',
    'tab_taken',
    'offline',
    'rate_limit',
    'blocked_download',
] as const;

const failureSchema: z.ZodType<Failure> = z.enum(failureValues);

const boundFields = {
    requestId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(64),
    platform: platformSchema,
    expectedId: z.string().max(64),
    generation: z.number().int().positive(),
    tabId: z.number().int().min(-1),
};

export const fromChromeSchema: z.ZodType<FromChrome> = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('hello'),
        nonce: z.string().regex(/^[0-9a-f]{32}$/),
        version: z.string().min(1).max(64),
    }).strict(),
    z.object({
        type: z.literal('auth'),
        proof: z.string().regex(/^[0-9a-f]{64}$/),
    }).strict(),
    z.object({
        type: z.literal('ping'),
    }).strict(),
    z.object({
        ...boundFields,
        type: z.literal('sources'),
        id: z.string().min(1).max(64),
        urls: z.array(z.string().min(1).max(4096)).max(32),
        title: z.string().max(512),
        author: z.string().max(256),
        duration: z.number().nonnegative().max(86400).optional(),
        mediaType: z.enum(['video', 'image_gallery', 'unknown']).optional(),
        workMetadata: z.any().optional(),
        imageUrls: z.array(z.string().max(4096)).max(200).optional(),
    }).strict(),
    z.object({
        requestId: z.string().min(1).max(128),
        taskId: z.string().min(1).max(64),
        platform: platformSchema,
        generation: z.number().int().positive(),
        type: z.literal('discover_chunk'),
        sourcePage: z.string().max(4096),
        entries: z.array(z.object({
            id: z.string().min(1).max(64),
            page: z.string().max(4096),
            title: z.string().max(512),
            author: z.string().max(256),
            platform: platformSchema,
            contentType: z.enum(['video', 'image']),
            publishedAt: z.number().finite().optional(),
            desc: z.string().max(20000).optional(),
            hashtags: z.array(z.string().max(256)).max(100).optional(),
            mediaType: z.enum(['video', 'image_gallery']).optional(),
            imageCount: z.number().int().nonnegative().optional(),
            metadata: z.any().optional(),
            status: z.enum(['pending', 'skipped_existing']).optional(),
            sourcePage: z.string().max(4096),
        }).strict()).max(200),
        done: z.boolean(),
        pages: z.number().int().nonnegative(),
        truncated: z.boolean(),
        partial: z.boolean().optional(),
        partialReason: z.enum(['request_failed', 'cursor_stalled', 'page_loading', 'platform_blocked', 'verification_required']).optional(),
    }).strict(),
    z.object({
        requestId: z.string().min(1).max(128),
        taskId: z.string().min(1).max(64),
        platform: platformSchema,
        generation: z.number().int().positive(),
        type: z.literal('sync_result'),
        ok: z.boolean(),
        result: z.record(z.string(), z.unknown()).optional(),
        error: z.string().max(2048).optional(),
    }).strict(),
    z.object({
        ...boundFields,
        type: z.literal('comment_chunk'),
        id: z.string().min(1).max(64),
        title: z.string().max(512),
        author: z.string().max(256),
        comments: z.array(z.object({
            id: z.string().min(1).max(256),
            workId: z.string().min(1).max(64),
            text: z.string().max(20000),
            authorId: z.string().max(256).optional(),
            authorName: z.string().max(256).optional(),
            createdAt: z.number().finite().optional(),
            likes: z.number().finite().optional(),
            replyCount: z.number().finite().optional(),
            parentId: z.string().max(256).optional(),
            ip: z.string().max(128).optional(),
        }).strict()).max(200),
        done: z.boolean(),
        truncated: z.boolean(),
        pages: z.number().int().nonnegative().optional(),
        fetchedCount: z.number().int().nonnegative().optional(),
        hasMore: z.boolean().optional(),
        partial: z.boolean().optional(),
        partialReason: z.enum(['request_failed', 'cursor_stalled', 'page_loading', 'platform_blocked', 'verification_required']).optional(),
        duplicatesRemoved: z.number().int().nonnegative().optional(),
    }).strict(),
    z.object({
        ...boundFields,
        type: z.literal('error'),
        reason: failureSchema,
        retryAfter: z.number().nonnegative().max(86400).optional(),
        detail: tabTakenDetailSchema.optional(),
    }).strict(),
    z.object({
        ...boundFields,
        type: z.literal('begin'),
        bytes: z.number().int().nonnegative().optional(),
    }).strict(),
    z.object({
        ...boundFields,
        type: z.literal('end'),
        bytes: z.number().int().nonnegative(),
    }).strict(),
]);
