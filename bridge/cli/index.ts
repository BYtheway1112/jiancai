#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Method } from '../contracts/index.js';
import { safeError } from '../service/security.js';
import { methodSchemas as ToolSchemas } from '../service/schemas.js';

export const CLI_VERSION = '0.9.0';

export interface CliBridgeDeps {
    call(method: Method, args: Record<string, unknown>): Promise<any>;
    start(): Promise<void>;
    mcp(): Promise<void>;
}

export interface CliIo {
    stdout(text: string): void;
    stderr(text: string): void;
}

export type ParsedCommand =
    | { kind: 'help'; json: boolean }
    | { kind: 'version'; json: boolean }
    | { kind: 'start'; json: boolean }
    | { kind: 'mcp'; json: boolean }
    | { kind: 'rpc'; method: Method; args: Record<string, unknown>; json: boolean };

const HELP_TEXT = `简采本机归档 CLI (jiancai v${CLI_VERSION})

用法:
  jiancai <命令> [选项]

服务与配对:
  start                          前台启动本机归档服务
  stop                           停止本机归档服务 (IPC)
  pair                           生成一次性配对密钥与端口，用于扩展配对 (IPC)
  unpair                         解除当前 Chrome 扩展配对 (IPC)
  mcp                            启动 MCP stdio 服务

归档与任务:
  status                         查看服务、扩展、工具、空间及最近任务状态
  download [url] [选项]          下载单条小红书/抖音视频
    --url <链接>                 作品链接或分享文本
    --source-ref <别名>          config.json 中已登记的来源引用
    --expected-id <ID>           预期作品 ID
    --output <别名>              输出目录别名（省略时优先 single）
    --agent-id <ID>              可选，提交来源 Agent 标识
    --owner <所有者>             可选，任务所有者标识
    --force-redownload           忽略本地已验证缓存
    --allow-silent               显式允许无音轨视频
  download-media <url> [选项]    自动识别并下载视频或整组图集
    --media-mode <auto|video|image>
    --convert-webp-to-png / --no-convert-webp-to-png
  inspect-work <url>             只读读取完整脱敏作品元数据
  comments <url> [选项]         提取作品评论文字并保存 JSON/CSV
    --limit <条数>               最多提取的评论数（默认 1000）
    --no-replies                 不提取回复评论（默认不提取）
    --expected-id <ID>           预期作品 ID
    --output <别名>              输出目录别名（省略时优先 single）
    --agent-id <ID>              可选，来源 Agent 标识
    --owner <所有者>             可选，所有者标识
  archive --input <文件> [选项]  批量归档 Excel 清单中的小红书/抖音视频
    --input <文件>               授权目录内的 .xlsx 清单路径
    --sheets <表1,表2>           可选，指定工作表名（逗号分隔）
    --rows <2,3-5>               可选，指定 1-based Excel 行号
    --output <别名>              输出批次目录别名（默认 default）
    --dry-run                    只读预检，不发媒体请求、不建任务
    --agent-id <ID>              可选，提交来源 Agent 标识
    --owner <所有者>             可选，任务所有者标识
  archive-manifest <manifestId> [选项]  用户确认后执行归档清单中的视频
    --indices <1,2-4>            可选，指定清单 1-based 条目
    --rows <1,2-4>               可选，--indices 的兼容别名
    --content-type <video|image|all> 默认只处理视频，图片计入 skipped_non_video
    --output <别名>              输出批次目录别名（默认 default）
    --dry-run                    只读预检，不建任务、不下载
  task <taskId> [选项]           查询任务进度与计数
    --since <修订号>             等待修订号变化
    --wait <毫秒>                长轮询等待时间（毫秒）
  tasks [选项]                   查看任务列表
    --limit <条数>               返回上限（1-100，默认 20）
    --state <状态>               按任务状态过滤
    --agent-id <ID>              按提交来源 Agent 过滤
  queue                          查看当前活动任务、排队任务、浏览器锁与连接摘要
  cancel <taskId> [选项]         安全取消未完成任务
    --reason <原因>              可选，取消原因
  resume <taskId> [选项]         恢复未完成任务
    --filter <模式>              unfinished | unverified | failed
  retry <taskId>                 仅重试可恢复失败项
  report <taskId> [选项]         获取统计、索引与失败清单位置
    --offset <偏移>              失败明细分页偏移
    --limit <条数>               失败明细分页大小

全局选项:
  --json                         输出机器可读 JSON
  -h, --help                     显示帮助
  -v, --version                  显示版本
`;

function parseIntArg(flag: string, value: string): number {
    if (!/^\d+$/.test(value)) {
        throw new CliUsageError(`参数 ${flag} 需要非负整数`);
    }
    return Number(value);
}

function parseRowList(raw: string): number[] {
    const out: number[] = [];
    for (const part of raw.split(',')) {
        const s = part.trim();
        if (!s) continue;
        const range = s.match(/^(\d+)-(\d+)$/);
        if (range) {
            const start = Number(range[1]);
            const end = Number(range[2]);
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end > 1000000 || start < 1 || end < start || end - start > 10_000) {
                throw new CliUsageError('参数 --rows 包含无效的行号范围');
            }
            for (let n = start; n <= end; n++) out.push(n);
            continue;
        }
        if (!/^\d+$/.test(s) || Number(s) < 1) {
            throw new CliUsageError('参数 --rows 包含无效的行号');
        }
        out.push(Number(s));
    }
    if (!out.length) {
        throw new CliUsageError('参数 --rows 不能为空');
    }
    return [...new Set(out)];
}

export class CliUsageError extends Error {
    readonly code = 'invalid_arguments';
    constructor(message: string) {
        super(message);
        this.name = 'CliUsageError';
    }
}

function extractOption(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
    const eqIdx = args[index].indexOf('=');
    if (eqIdx !== -1) {
        return { value: args[index].slice(eqIdx + 1), nextIndex: index };
    }
    if (index + 1 >= args.length) {
        throw new CliUsageError(`参数 ${flag} 缺少值`);
    }
    return { value: args[index + 1], nextIndex: index + 1 };
}

export function parseCliArgs(argv: string[]): ParsedCommand {
    let json = false;
    const tokens: string[] = [];

    for (const arg of argv) {
        if (arg === '--json') {
            json = true;
        } else {
            tokens.push(arg);
        }
    }

    if (tokens.length === 0 || tokens[0] === '-h' || tokens[0] === '--help' || tokens[0] === 'help') {
        return { kind: 'help', json };
    }
    if (tokens[0] === '-v' || tokens[0] === '--version') {
        return { kind: 'version', json };
    }

    const [cmd, ...rest] = tokens;
    if (rest.includes('-h') || rest.includes('--help')) {
        return { kind: 'help', json };
    }

    switch (cmd) {
        case 'start':
            if (rest.length > 0) throw new CliUsageError('start 不接受多余参数');
            return { kind: 'start', json };

        case 'mcp':
            if (rest.length > 0) throw new CliUsageError('mcp 不接受多余参数');
            return { kind: 'mcp', json };

        case 'stop':
        case 'pair':
        case 'unpair':
            if (rest.length > 0) throw new CliUsageError(`${cmd} 不接受多余参数`);
            return { kind: 'rpc', method: cmd, args: {}, json };

        case 'status':
            if (rest.length > 0) throw new CliUsageError('status 不接受多余参数');
            return { kind: 'rpc', method: 'jiancai_status', args: {}, json };

        case 'download': {
            const payload: Record<string, unknown> = {};
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--url' || tok.startsWith('--url=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--url');
                    payload.url = value;
                    i = nextIndex;
                } else if (tok === '--source-ref' || tok.startsWith('--source-ref=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--source-ref');
                    payload.sourceRef = value;
                    i = nextIndex;
                } else if (tok === '--expected-id' || tok.startsWith('--expected-id=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--expected-id');
                    payload.expectedId = value;
                    i = nextIndex;
                } else if (tok === '--output' || tok.startsWith('--output=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--output');
                    payload.output = value;
                    i = nextIndex;
                } else if (tok === '--agent-id' || tok.startsWith('--agent-id=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--agent-id');
                    payload.agentId = value;
                    i = nextIndex;
                } else if (tok === '--owner' || tok.startsWith('--owner=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--owner');
                    payload.owner = value;
                    i = nextIndex;
                } else if (tok === '--force-redownload') {
                    payload.forceRedownload = true;
                } else if (tok === '--allow-silent') {
                    payload.allowSilent = true;
                } else if (tok.startsWith('-')) {
                    throw new CliUsageError('download 包含不支持的选项');
                } else if (!payload.url) {
                    payload.url = tok;
                } else {
                    throw new CliUsageError('download 包含多余的位置参数');
                }
            }
            const validated = ToolSchemas.download_video.safeParse(payload);
            if (!validated.success) {
                throw new CliUsageError(validated.error.issues[0]?.message || 'download 参数校验失败');
            }
            return { kind: 'rpc', method: 'download_video', args: validated.data, json };
        }

        case 'download-media': {
            const payload: Record<string, unknown> = {};
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--expected-id' || tok.startsWith('--expected-id=')) {
                    const {value, nextIndex} = extractOption(rest, i, '--expected-id'); payload.expectedId = value; i = nextIndex;
                } else if (tok === '--output' || tok.startsWith('--output=')) {
                    const {value, nextIndex} = extractOption(rest, i, '--output'); payload.output = value; i = nextIndex;
                } else if (tok === '--media-mode' || tok.startsWith('--media-mode=')) {
                    const {value, nextIndex} = extractOption(rest, i, '--media-mode'); payload.mediaMode = value; i = nextIndex;
                } else if (tok === '--convert-webp-to-png') payload.convertWebpToPng = true;
                else if (tok === '--no-convert-webp-to-png') payload.convertWebpToPng = false;
                else if (tok === '--force-redownload') payload.forceRedownload = true;
                else if (tok === '--allow-silent') payload.allowSilent = true;
                else if (tok === '--agent-id' || tok.startsWith('--agent-id=')) { const {value, nextIndex} = extractOption(rest, i, '--agent-id'); payload.agentId = value; i = nextIndex; }
                else if (tok === '--owner' || tok.startsWith('--owner=')) { const {value, nextIndex} = extractOption(rest, i, '--owner'); payload.owner = value; i = nextIndex; }
                else if (tok.startsWith('-')) throw new CliUsageError('download-media 包含不支持的选项');
                else if (!payload.url) payload.url = tok;
                else throw new CliUsageError('download-media 包含多余的位置参数');
            }
            const validated = ToolSchemas.download_media.safeParse(payload);
            if (!validated.success) throw new CliUsageError(validated.error.issues[0]?.message || 'download-media 参数校验失败');
            return {kind: 'rpc', method: 'download_media', args: validated.data, json};
        }

        case 'inspect-work': {
            const payload: Record<string, unknown> = {};
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--expected-id' || tok.startsWith('--expected-id=')) { const {value, nextIndex} = extractOption(rest, i, '--expected-id'); payload.expectedId = value; i = nextIndex; }
                else if (tok === '--agent-id' || tok.startsWith('--agent-id=')) { const {value, nextIndex} = extractOption(rest, i, '--agent-id'); payload.agentId = value; i = nextIndex; }
                else if (tok === '--owner' || tok.startsWith('--owner=')) { const {value, nextIndex} = extractOption(rest, i, '--owner'); payload.owner = value; i = nextIndex; }
                else if (tok.startsWith('-')) throw new CliUsageError('inspect-work 包含不支持的选项');
                else if (!payload.url) payload.url = tok;
                else throw new CliUsageError('inspect-work 包含多余的位置参数');
            }
            const validated = ToolSchemas.inspect_work.safeParse(payload);
            if (!validated.success) throw new CliUsageError(validated.error.issues[0]?.message || 'inspect-work 参数校验失败');
            return {kind: 'rpc', method: 'inspect_work', args: validated.data, json};
        }

        case 'comments': {
            const payload: Record<string, unknown> = {};
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--limit' || tok.startsWith('--limit=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--limit');
                    payload.limit = parseIntArg('--limit', value);
                    i = nextIndex;
                } else if (tok === '--expected-id' || tok.startsWith('--expected-id=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--expected-id');
                    payload.expectedId = value;
                    i = nextIndex;
                } else if (tok === '--output' || tok.startsWith('--output=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--output');
                    payload.output = value;
                    i = nextIndex;
                } else if (tok === '--agent-id' || tok.startsWith('--agent-id=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--agent-id');
                    payload.agentId = value;
                    i = nextIndex;
                } else if (tok === '--owner' || tok.startsWith('--owner=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--owner');
                    payload.owner = value;
                    i = nextIndex;
                } else if (tok === '--no-replies') {
                    payload.includeReplies = false;
                } else if (tok.startsWith('-')) {
                    throw new CliUsageError('comments 包含不支持的选项');
                } else if (!payload.url) {
                    payload.url = tok;
                } else {
                    throw new CliUsageError('comments 包含多余的位置参数');
                }
            }
            const validated = ToolSchemas.extract_comments.safeParse(payload);
            if (!validated.success) {
                throw new CliUsageError(validated.error.issues[0]?.message || 'comments 参数校验失败');
            }
            return { kind: 'rpc', method: 'extract_comments', args: validated.data, json };
        }

        case 'archive': {
            const payload: Record<string, unknown> = {};
            const sheets: string[] = [];
            const rows: number[] = [];
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--input' || tok === '-i' || tok.startsWith('--input=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--input');
                    payload.input = value;
                    i = nextIndex;
                } else if (tok === '--sheets' || tok.startsWith('--sheets=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--sheets');
                    for (const s of value.split(',')) {
                        if (s.trim()) sheets.push(s.trim());
                    }
                    i = nextIndex;
                } else if (tok === '--rows' || tok.startsWith('--rows=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--rows');
                    rows.push(...parseRowList(value));
                    i = nextIndex;
                } else if (tok === '--output' || tok === '-o' || tok.startsWith('--output=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--output');
                    payload.output = value;
                    i = nextIndex;
                } else if (tok === '--dry-run') {
                    payload.dryRun = true;
                } else if (tok === '--force-redownload') {
                    payload.forceRedownload = true;
                } else if (tok === '--allow-silent') {
                    payload.allowSilent = true;
                } else if (tok === '--agent-id' || tok.startsWith('--agent-id=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--agent-id');
                    payload.agentId = value;
                    i = nextIndex;
                } else if (tok === '--owner' || tok.startsWith('--owner=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--owner');
                    payload.owner = value;
                    i = nextIndex;
                } else if (tok.startsWith('-')) {
                    throw new CliUsageError('archive 包含不支持的选项');
                } else if (!payload.input) {
                    payload.input = tok;
                } else {
                    throw new CliUsageError('archive 包含多余的位置参数');
                }
            }
            if (sheets.length) payload.sheets = [...new Set(sheets)];
            if (rows.length) payload.rows = [...new Set(rows)];
            const validated = ToolSchemas.archive_excel.safeParse(payload);
            if (!validated.success) {
                throw new CliUsageError(validated.error.issues[0]?.message || 'archive 参数校验失败');
            }
            return { kind: 'rpc', method: 'archive_excel', args: validated.data, json };
        }

        case 'archive-manifest': {
            const payload: Record<string, unknown> = {};
            const indices: number[] = [];
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--indices' || tok.startsWith('--indices=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--indices');
                    indices.push(...parseRowList(value));
                    i = nextIndex;
                } else if (tok === '--rows' || tok.startsWith('--rows=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--rows');
                    indices.push(...parseRowList(value));
                    i = nextIndex;
                } else if (tok === '--content-type' || tok.startsWith('--content-type=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--content-type');
                    payload.contentType = value;
                    i = nextIndex;
                } else if (tok === '--output' || tok.startsWith('--output=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--output');
                    payload.output = value;
                    i = nextIndex;
                } else if (tok === '--dry-run') {
                    payload.dryRun = true;
                } else if (tok === '--force-redownload') {
                    payload.forceRedownload = true;
                } else if (tok === '--allow-silent') {
                    payload.allowSilent = true;
                } else if (tok === '--agent-id' || tok.startsWith('--agent-id=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--agent-id');
                    payload.agentId = value;
                    i = nextIndex;
                } else if (tok === '--owner' || tok.startsWith('--owner=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--owner');
                    payload.owner = value;
                    i = nextIndex;
                } else if (tok.startsWith('-')) {
                    throw new CliUsageError('archive-manifest 包含不支持的选项');
                } else if (!payload.manifestId) {
                    payload.manifestId = tok;
                } else {
                    throw new CliUsageError('archive-manifest 包含多余的位置参数');
                }
            }
            if (indices.length) payload.indices = [...new Set(indices)];
            const validated = ToolSchemas.archive_manifest.safeParse(payload);
            if (!validated.success) throw new CliUsageError(validated.error.issues[0]?.message || 'archive-manifest 参数校验失败');
            return { kind: 'rpc', method: 'archive_manifest', args: validated.data, json };
        }

        case 'task': {
            const payload: Record<string, unknown> = {};
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--since' || tok.startsWith('--since=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--since');
                    payload.sinceRevision = parseIntArg('--since', value);
                    i = nextIndex;
                } else if (tok === '--wait' || tok.startsWith('--wait=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--wait');
                    payload.waitMs = parseIntArg('--wait', value);
                    i = nextIndex;
                } else if (tok.startsWith('-')) {
                    throw new CliUsageError('task 包含不支持的选项');
                } else if (!payload.taskId) {
                    payload.taskId = tok;
                } else {
                    throw new CliUsageError('task 包含多余的位置参数');
                }
            }
            const validated = ToolSchemas.get_task.safeParse(payload);
            if (!validated.success) {
                throw new CliUsageError(validated.error.issues[0]?.message || 'task 需要有效的 taskId');
            }
            return { kind: 'rpc', method: 'get_task', args: validated.data, json };
        }

        case 'resume': {
            const payload: Record<string, unknown> = {};
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--filter' || tok.startsWith('--filter=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--filter');
                    payload.filter = value;
                    i = nextIndex;
                } else if (tok.startsWith('-')) {
                    throw new CliUsageError('resume 包含不支持的选项');
                } else if (!payload.taskId) {
                    payload.taskId = tok;
                } else {
                    throw new CliUsageError('resume 包含多余的位置参数');
                }
            }
            const validated = ToolSchemas.resume_task.safeParse(payload);
            if (!validated.success) {
                throw new CliUsageError(validated.error.issues[0]?.message || 'resume 参数校验失败');
            }
            return { kind: 'rpc', method: 'resume_task', args: validated.data, json };
        }

        case 'retry': {
            const payload: Record<string, unknown> = {};
            for (const tok of rest) {
                if (tok.startsWith('-')) {
                    throw new CliUsageError('retry 包含不支持的选项');
                } else if (!payload.taskId) {
                    payload.taskId = tok;
                } else {
                    throw new CliUsageError('retry 包含多余的位置参数');
                }
            }
            const validated = ToolSchemas.retry_failed.safeParse(payload);
            if (!validated.success) {
                throw new CliUsageError(validated.error.issues[0]?.message || 'retry 需要有效的 taskId');
            }
            return { kind: 'rpc', method: 'retry_failed', args: validated.data, json };
        }

        case 'report': {
            const payload: Record<string, unknown> = {};
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--offset' || tok.startsWith('--offset=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--offset');
                    payload.offset = parseIntArg('--offset', value);
                    i = nextIndex;
                } else if (tok === '--limit' || tok.startsWith('--limit=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--limit');
                    payload.limit = parseIntArg('--limit', value);
                    i = nextIndex;
                } else if (tok.startsWith('-')) {
                    throw new CliUsageError('report 包含不支持的选项');
                } else if (!payload.taskId) {
                    payload.taskId = tok;
                } else {
                    throw new CliUsageError('report 包含多余的位置参数');
                }
            }
            const validated = ToolSchemas.get_report.safeParse(payload);
            if (!validated.success) {
                throw new CliUsageError(validated.error.issues[0]?.message || 'report 参数校验失败');
            }
            return { kind: 'rpc', method: 'get_report', args: validated.data, json };
        }

        case 'tasks': {
            const payload: Record<string, unknown> = {};
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--limit' || tok.startsWith('--limit=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--limit');
                    payload.limit = parseIntArg('--limit', value);
                    i = nextIndex;
                } else if (tok === '--state' || tok.startsWith('--state=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--state');
                    payload.state = value;
                    i = nextIndex;
                } else if (tok === '--agent-id' || tok.startsWith('--agent-id=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--agent-id');
                    payload.agentId = value;
                    i = nextIndex;
                } else if (tok.startsWith('-')) {
                    throw new CliUsageError('tasks 包含不支持的选项');
                } else {
                    throw new CliUsageError('tasks 不接受多余的位置参数');
                }
            }
            const validated = ToolSchemas.list_tasks.safeParse(payload);
            if (!validated.success) {
                throw new CliUsageError(validated.error.issues[0]?.message || 'tasks 参数校验失败');
            }
            return { kind: 'rpc', method: 'list_tasks', args: validated.data, json };
        }

        case 'queue':
            if (rest.length > 0) throw new CliUsageError('queue 不接受多余参数');
            return { kind: 'rpc', method: 'get_queue', args: {}, json };

        case 'cancel': {
            const payload: Record<string, unknown> = {};
            for (let i = 0; i < rest.length; i++) {
                const tok = rest[i];
                if (tok === '--reason' || tok.startsWith('--reason=')) {
                    const { value, nextIndex } = extractOption(rest, i, '--reason');
                    payload.reason = value;
                    i = nextIndex;
                } else if (tok.startsWith('-')) {
                    throw new CliUsageError('cancel 包含不支持的选项');
                } else if (!payload.taskId) {
                    payload.taskId = tok;
                } else {
                    throw new CliUsageError('cancel 包含多余的位置参数');
                }
            }
            const validated = ToolSchemas.cancel_task.safeParse(payload);
            if (!validated.success) {
                throw new CliUsageError(validated.error.issues[0]?.message || 'cancel 需要有效的 taskId');
            }
            return { kind: 'rpc', method: 'cancel_task', args: validated.data, json };
        }

        default:
            throw new CliUsageError('未知命令（运行 jiancai --help 查看用法）');
    }
}

function formatHumanResult(method: Method, result: any): string {
    if (method === 'pair' && result && typeof result === 'object') {
        const lines = [
            '已生成本机归档配对凭据（仅限本机终端显示，请勿泄露）：',
            `  端口 (port):   ${result.port ?? ''}`,
            `  密钥 (secret): ${result.secret ?? ''}`,
        ];
        if (result.extensionId) {
            lines.push(`  已绑定扩展:    ${result.extensionId}`);
        }
        lines.push('请复制以上端口与密钥，粘贴到浏览器简采弹窗「本机归档」中并点击连接。');
        return lines.join('\n');
    }

    if (method === 'unpair') {
        return '已解除扩展配对。';
    }

    if (method === 'stop') {
        return '已发送停止服务指令。';
    }

    if (typeof result === 'string') {
        return result;
    }

    return JSON.stringify(result ?? {}, null, 2);
}

/**
 * Load service entrypoints only on demand
 * without static import side effects.
 */
export function createDefaultDeps(): CliBridgeDeps {
    return {
        async call(method: Method, args: Record<string, unknown>): Promise<any> {
            const clientPath = '../service/client.js';
            const mod = (await import(clientPath)) as {
                call: (m: Method, a: Record<string, unknown>) => Promise<any>;
            };
            return mod.call(method, args);
        },
        async start(): Promise<void> {
            const daemonPath = '../service/daemon.js';
            const mod = (await import(daemonPath)) as { start: () => Promise<void> };
            return mod.start();
        },
        async mcp(): Promise<void> {
            const mcpPath = '../service/mcp.js';
            const mod = (await import(mcpPath)) as { mcp: () => Promise<void> };
            return mod.mcp();
        },
    };
}

const defaultIo: CliIo = {
    stdout(text: string) {
        process.stdout.write(`${text}\n`);
    },
    stderr(text: string) {
        process.stderr.write(`${text}\n`);
    },
};

export async function runCli(
    argv: string[],
    deps: CliBridgeDeps = createDefaultDeps(),
    io: CliIo = defaultIo,
): Promise<number> {
    const wantsJson = argv.includes('--json');
    try {
        const parsed = parseCliArgs(argv);

        if (parsed.kind === 'help') {
            if (parsed.json) {
                io.stdout(JSON.stringify({ name: 'jiancai', version: CLI_VERSION, commands: ['start', 'stop', 'pair', 'unpair', 'mcp', 'status', 'download', 'download-media', 'inspect-work', 'comments', 'archive', 'archive-manifest', 'task', 'tasks', 'queue', 'cancel', 'resume', 'retry', 'report'] }));
            } else {
                io.stdout(HELP_TEXT.trimEnd());
            }
            return 0;
        }

        if (parsed.kind === 'version') {
            if (parsed.json) {
                io.stdout(JSON.stringify({ name: 'jiancai', version: CLI_VERSION }));
            } else {
                io.stdout(CLI_VERSION);
            }
            return 0;
        }

        if (parsed.kind === 'start') {
            await deps.start();
            return 0;
        }

        if (parsed.kind === 'mcp') {
            await deps.mcp();
            return 0;
        }

        const result = await deps.call(parsed.method, parsed.args);
        if (parsed.json) {
            io.stdout(JSON.stringify(result ?? {}));
        } else {
            io.stdout(formatHumanResult(parsed.method, result));
        }
        return 0;
    } catch (err: any) {
        const safe = safeError(err, 'error');
        if (wantsJson) {
            io.stderr(JSON.stringify({ ok: false, error: { code: safe.code, message: safe.message } }));
        } else {
            io.stderr(`错误 [${safe.code}]: ${safe.message}`);
        }
        return 1;
    }
}

function isMainModule(): boolean {
    if (!process.argv[1]) return false;
    try {
        return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
}

if (isMainModule()) {
    runCli(process.argv.slice(2)).then((code) => {
        if (code !== 0) process.exitCode = code;
    });
}
