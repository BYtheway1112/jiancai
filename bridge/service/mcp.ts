import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { ToolArgs } from '../contracts/index.js';
import { call as ipcCall } from './client.js';
import {
    ALLOWED_SHEETS,
    archiveExcelArgsSchema,
    downloadVideoArgsSchema,
    getReportArgsSchema,
    getTaskArgsSchema,
    jiancaiStatusArgsSchema,
    resumeTaskArgsSchema,
    retryFailedArgsSchema,
    safeAliasSchema,
    safeTaskIdSchema,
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
            expectedId: z.string().trim().min(1).max(64).optional(),
            output: safeAliasSchema.optional(),
        },
        downloadVideoArgsSchema,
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
        },
        archiveExcelArgsSchema,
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
