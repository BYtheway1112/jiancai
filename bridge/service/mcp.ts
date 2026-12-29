import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { ToolArgs } from '../contracts/index.js';
import { call as ipcCall } from './client.js';
import {
    ALLOWED_SHEETS,
    archiveExcelArgsSchema,
    archiveManifestArgsSchema,
    cancelTaskArgsSchema,
    createArchiveManifestArgsSchema,
    discoverArchiveManifestArgsSchema,
    syncCommentsFeishuArgsSchema,
    downloadVideoArgsSchema,
    downloadMediaArgsSchema,
    inspectWorkArgsSchema,
    extractCommentsArgsSchema,
    resumeCommentsArgsSchema,
    filterCommentsArgsSchema,
    exportObsidianArgsSchema,
    getQueueArgsSchema,
    getReportArgsSchema,
    getTaskArgsSchema,
    jiancaiStatusArgsSchema,
    parseArchiveIntentArgsSchema,
    inspectCommentLinksArgsSchema,
    listArchiveRulesArgsSchema,
    previewArchiveRuleArgsSchema,
    saveArchiveRuleArgsSchema,
    taskConsoleArgsSchema,
    listTasksArgsSchema,
    resumeTaskArgsSchema,
    retryFailedArgsSchema,
    safeActorSchema,
    safeAliasSchema,
    safeReasonSchema,
    safeTaskIdSchema,
    taskStateSchema,
} from './schemas.js';
import { BridgeError, safeError, VERSION } from './security.js';

export type ToolCaller = (method: keyof ToolArgs, args: Record<string, unknown>) => Promise<unknown>;

function formatToolResult(value: unknown) {
    return {
        content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    };
}

function formatToolError(err: unknown) {
    const safe = safeError(err);
    return {
        isError: true,
        content: [{ type: 'text' as const, text: JSON.stringify({ error: safe.code, message: safe.message }) }],
    };
}

export function createMcpServer(caller: ToolCaller = (method, args) => ipcCall(method, args)): McpServer {
    const server = new McpServer({
        name: 'jiancai',
        version: VERSION,
    });

    const register = <T extends z.ZodTypeAny>(
        name: keyof ToolArgs,
        description: string,
        inputSchema: Record<string, z.ZodTypeAny>,
        validator: T,
    ) => {
        server.registerTool(
            name,
            { description, inputSchema },
            async (rawArgs: Record<string, unknown>) => {
                try {
                    const parsed = validator.safeParse(rawArgs ?? {});
                    if (!parsed.success) {
                        const issue = parsed.error.issues[0];
                        const field = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
                        throw new BridgeError('invalid_args', `${field}${issue?.message ?? 'Invalid arguments'}`);
                    }
                    const result = await caller(name, parsed.data as Record<string, unknown>);
                    return formatToolResult(result);
                } catch (err: unknown) {
                    return formatToolError(err);
                }
            },
        );
    };

    register(
        'jiancai_status',
        'Check local jiancai daemon, paired extension, dependencies, disk space, platform status and recent tasks.',
        {},
        jiancaiStatusArgsSchema,
    );

    register(
        'download_video',
        'Submit a single supported Xiaohongshu or Douyin video URL or registered sourceRef for verified download.',
        {
            url: z.string().trim().min(1).max(4096).optional(),
            sourceRef: safeAliasSchema.optional(),
            allowSilent: z.boolean().optional(),
            forceRedownload: z.boolean().optional(),
            expectedId: z.string().trim().min(1).max(64).optional(),
            output: safeAliasSchema.optional(),
            agentId: safeActorSchema.optional(),
            owner: safeActorSchema.optional(),
        },
        downloadVideoArgsSchema,
    );

    register(
        'download_media',
        'Submit one supported Xiaohongshu or Douyin work for verified video or image-gallery download.',
        {url: z.string().trim().min(1).max(4096), expectedId: z.string().trim().min(1).max(64).optional(), output: safeAliasSchema.optional(), mediaMode: z.enum(['auto', 'video', 'image']).optional(), convertWebpToPng: z.boolean().optional(), forceRedownload: z.boolean().optional(), allowSilent: z.boolean().optional(), agentId: safeActorSchema.optional(), owner: safeActorSchema.optional()},
        downloadMediaArgsSchema,
    );

    register(
        'inspect_work',
        'Read complete sanitized native work metadata through the paired browser without downloading or writing files.',
        {url: z.string().trim().min(1).max(4096), expectedId: z.string().trim().min(1).max(64).optional(), agentId: safeActorSchema.optional(), owner: safeActorSchema.optional()},
        inspectWorkArgsSchema,
    );

    register(
        'archive_excel',
        'Preflight (dryRun) or submit an authorized .xlsx manifest for background verified video archiving.',
        {
            input: z.string().trim().min(1).max(1024),
            sheets: z.array(z.enum(ALLOWED_SHEETS)).min(1).max(2).optional(),
            rows: z.array(z.number().int().positive().max(1_000_000)).min(1).max(100_000).optional(),
            output: safeAliasSchema.optional(),
            dryRun: z.boolean().optional(),
            forceRedownload: z.boolean().optional(),
            allowSilent: z.boolean().optional(),
            agentId: safeActorSchema.optional(),
            owner: safeActorSchema.optional(),
        },
        archiveExcelArgsSchema,
    );

    register(
        'archive_manifest',
        'After explicit user confirmation, submit selected entries from a local archive manifest to the resumable verified download queue. dryRun only preflights and never creates a task or downloads.',
        {
            manifestId: z.string().trim().min(1).max(4096),
            indices: z.array(z.number().int().positive().max(1_000_000)).max(100_000).optional(),
            rows: z.array(z.number().int().positive().max(1_000_000)).max(100_000).optional(),
            contentType: z.enum(['video', 'image', 'all']).optional(),
            dryRun: z.boolean().optional(),
            forceRedownload: z.boolean().optional(),
            allowSilent: z.boolean().optional(),
            output: safeAliasSchema.optional(),
            agentId: safeActorSchema.optional(),
            owner: safeActorSchema.optional(),
        },
        archiveManifestArgsSchema,
    );

    register(
        'extract_comments',
        'Read visible comment data from an authorized Xiaohongshu or Douyin work page through the paired browser, including comment text and optional replies, then save JSON and CSV files locally. includeReplies defaults to false. Markdown is created only by an explicit export_obsidian call.',
        {
            url: z.string().trim().min(1).max(4096),
            expectedId: z.string().trim().min(1).max(64).optional(),
            limit: z.number().int().positive().max(5000).optional(),
            includeReplies: z.boolean().optional(),
            output: safeAliasSchema.optional(),
            agentId: safeActorSchema.optional(),
            owner: safeActorSchema.optional(),
        },
        extractCommentsArgsSchema,
    );

    register(
        'resume_comments',
        'Resume comment extraction after the user completes a platform human verification in the paired browser. Existing partial comments are merged and deduplicated, and no verification is bypassed.',
        {
            url: z.string().trim().min(1).max(4096),
            expectedId: z.string().trim().min(1).max(64).optional(),
            limit: z.number().int().positive().max(5000).optional(),
            includeReplies: z.boolean().optional(),
            output: safeAliasSchema.optional(),
            agentId: safeActorSchema.optional(),
            owner: safeActorSchema.optional(),
        },
        resumeCommentsArgsSchema,
    );

    register(
        'filter_comments',
        'Filter an existing local comment JSON archive by keywords, author, likes, time, or root/reply kind and write new JSON and CSV files without making platform requests. This is an offline file-writing tool and defaults to the single output alias when omitted.',
        {
            input: z.string().trim().min(1).max(4096),
            includeKeywords: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
            excludeKeywords: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
            author: z.string().trim().min(1).max(256).optional(),
            minLikes: z.number().int().nonnegative().max(10_000_000).optional(),
            since: z.number().int().nonnegative().optional(),
            until: z.number().int().nonnegative().optional(),
            kind: z.enum(['all', 'root', 'reply']).optional(),
            output: safeAliasSchema.optional(),
            agentId: safeActorSchema.optional(),
            owner: safeActorSchema.optional(),
        },
        filterCommentsArgsSchema,
    );

    register(
        'parse_archive_intent',
        'Parse a Chinese natural-language archive request into a safe structured intent. This tool never downloads, extracts comments, or writes files.',
        {text: z.string().trim().min(1).max(4096)},
        parseArchiveIntentArgsSchema,
    );

    register(
        'get_task',
        'Get compact task progress summary (<=2 KiB), optionally waiting for a revision change.',
        {
            taskId: safeTaskIdSchema,
            sinceRevision: z.number().int().nonnegative().optional(),
            waitMs: z.number().int().nonnegative().max(60_000).optional(),
        },
        getTaskArgsSchema,
    );

    register(
        'resume_task',
        'Resume an unfinished, paused, or interrupted task after re-verifying input fingerprint and existing files.',
        {
            taskId: safeTaskIdSchema,
            filter: z.enum(['unfinished', 'unverified', 'failed']).optional(),
        },
        resumeTaskArgsSchema,
    );

    register(
        'retry_failed',
        'Retry only recoverable failed rows in an existing task after checking previously verified files.',
        {
            taskId: safeTaskIdSchema,
        },
        retryFailedArgsSchema,
    );

    register(
        'get_report',
        'Get task summary counts, report file paths, and paginated failure details.',
        {
            taskId: safeTaskIdSchema,
            offset: z.number().int().nonnegative().optional(),
            limit: z.number().int().positive().max(100).optional(),
        },
        getReportArgsSchema,
    );

    register(
        'list_tasks',
        'List persisted tasks with optional state, agentId, and limit filters.',
        {
            limit: z.number().int().positive().max(100).optional(),
            state: taskStateSchema.optional(),
            agentId: safeActorSchema.optional(),
        },
        listTasksArgsSchema,
    );

    register(
        'get_queue',
        'Inspect active task, queued tasks, persistent browser resource lease, and WebSocket connection diagnostics.',
        {},
        getQueueArgsSchema,
    );

    register(
        'cancel_task',
        'Safely cancel a queued, running, paused, or interrupted task without corrupting active file writes.',
        {
            taskId: safeTaskIdSchema,
            reason: safeReasonSchema.optional(),
        },
        cancelTaskArgsSchema,
    );

    register(
        'task_console',
        'Unified local console for comment, video and workbook tasks. Supports compact search and queue state without creating a new cloud service.',
        {
            limit: z.number().int().positive().max(100).optional(),
            query: z.string().trim().max(256).optional(),
            state: taskStateSchema.optional(),
            agentId: safeActorSchema.optional(),
        },
        taskConsoleArgsSchema,
    );

    register(
        'inspect_comment_links',
        'Inspect an existing comment JSON archive for safe, query-stripped links, platform links, media links and hashtags. This offline tool writes JSON, CSV and Markdown files, never downloads comment media, and defaults to the single output alias when omitted.',
        {input: z.string().trim().min(1).max(4096), output: safeAliasSchema.optional(), agentId: safeActorSchema.optional(), owner: safeActorSchema.optional()},
        inspectCommentLinksArgsSchema,
    );

    register(
        'save_archive_rule',
        'Save a local archive path rule with safe filename handling and an explicit collision policy.',
        {name: z.string().trim().min(1).max(80), template: z.string().trim().min(1).max(512), collision: z.enum(['suffix', 'skip', 'overwrite']).optional(), description: z.string().trim().max(512).optional()},
        saveArchiveRuleArgsSchema,
    );

    register('list_archive_rules', 'List local archive rules.', {}, listArchiveRulesArgsSchema);

    register(
        'preview_archive_rule',
        'Render an archive rule against sample metadata without touching the filesystem.',
        {rule: z.string().trim().min(1).max(80).optional(), template: z.string().trim().min(1).max(512).optional(), platform: z.enum(['xhs', 'dy']).optional(), author: z.string().max(256).optional(), title: z.string().max(512).optional(), workId: z.string().max(128).optional(), date: z.string().max(64).optional(), kind: z.string().max(64).optional(), tag: z.string().max(128).optional()},
        previewArchiveRuleArgsSchema,
    );

    register(
        'export_obsidian',
        'Export an existing local comment or metadata JSON archive to one Obsidian Markdown note under an explicitly configured output alias.',
        {input: z.string().trim().min(1).max(4096), output: safeAliasSchema.optional(), rule: z.string().trim().max(80).optional(), tag: z.string().trim().max(128).optional(), includeComments: z.boolean().optional(), agentId: safeActorSchema.optional(), owner: safeActorSchema.optional()},
        exportObsidianArgsSchema,
    );

    register(
        'create_archive_manifest',
        'Create a safe, resumable local manifest for an explicitly supplied creator, collection, series or mixed URL list. It never opens a page or starts an unrequested download task.',
        {urls: z.array(z.string().trim().min(1).max(4096)).min(1).max(5000), output: safeAliasSchema.optional(), kind: z.enum(['creator', 'collection', 'series', 'mixed']).optional(), title: z.string().trim().max(512).optional(), author: z.string().trim().max(256).optional(), agentId: safeActorSchema.optional(), owner: safeActorSchema.optional()},
        createArchiveManifestArgsSchema,
    );

    register(
        'discover_archive_manifest',
        'Open an authorized creator homepage, Douyin collection or series page through the paired browser, paginate a bounded set of works, apply optional filters, and write a resumable manifest. Provide url or fromWorkUrl. afterWorkId selects newer works, beforeWorkId selects older works. Discovery never starts downloads.',
        {
            url: z.string().trim().min(1).max(4096).optional(),
            fromWorkUrl: z.string().trim().min(1).max(4096).optional(),
            scope: z.enum(['creator', 'collection']).optional(),
            kind: z.enum(['creator', 'collection', 'series', 'mixed']).optional(),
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
        },
        discoverArchiveManifestArgsSchema,
    );

    register(
        'sync_comments_feishu',
        'Synchronously sync a local comment archive to a configured Feishu table. dryRun validates target authorization and field/count mapping without contacting Feishu. The request is protected by the persistent browser lease and is not a get_task/cancel_task job.',
        {
            input: z.string().trim().min(1).max(4096),
            targetId: z.string().trim().min(1).max(256),
            mode: z.enum(['summary', 'selected', 'files']).optional(),
            maxComments: z.number().int().positive().max(500).optional(),
            uploadFiles: z.boolean().optional(),
            dryRun: z.boolean().optional(),
            agentId: safeActorSchema.optional(),
            owner: safeActorSchema.optional(),
        },
        syncCommentsFeishuArgsSchema,
    );

    return server;
}

export async function mcp(): Promise<void> {
    const server = createMcpServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    // Exiting stdio adapter must never stop the background daemon or its tasks.
    await new Promise<void>(resolve => {
        transport.onclose = () => resolve();
    });
}
