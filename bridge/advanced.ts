import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { CommentRecord, Platform } from './contracts/index.js';
import { BridgeError, isPathInside, redactSecrets } from './service/security.js';

export type CommentLink = {
    value: string;
    kind: 'image' | 'video' | 'web' | 'xhs' | 'douyin';
    commentId: string;
};

export type ArchiveRule = {
    name: string;
    template: string;
    collision: 'suffix' | 'skip' | 'overwrite';
    description?: string;
    createdAt: string;
    updatedAt: string;
};

const SAFE_NAME = /^[\p{L}\p{N}._-]{1,80}$/u;
const TEMPLATE_FIELDS = new Set(['platform', 'author', 'title', 'workId', 'date', 'kind', 'tag']);

export function sanitizeSegment(value: unknown, fallback = '未命名'): string {
    const clean = String(value ?? '')
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[. ]+$/g, '')
        .slice(0, 120);
    return clean || fallback;
}

export function safeStem(value: unknown, fallback = '作品'): string {
    return sanitizeSegment(value, fallback).replace(/\s+/g, '_');
}

export function parseRuleTemplate(template: string): string[] {
    const fields: string[] = [];
    for (const match of template.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)) {
        const field = match[1];
        if (!TEMPLATE_FIELDS.has(field)) throw new BridgeError('invalid_rule', `规则模板包含不支持的字段: ${field}`);
        fields.push(field);
    }
    if (!fields.length) throw new BridgeError('invalid_rule', '规则模板至少需要一个字段占位符');
    return fields;
}

export function renderArchiveRule(template: string, values: Record<string, unknown>): string {
    parseRuleTemplate(template);
    const rendered = template.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_all, field: string) =>
        sanitizeSegment(values[field], field === 'date' ? '未知日期' : '未命名'),
    );
    const segments = rendered.split(/[\\/]+/g).map(part => safeStem(part)).filter(Boolean);
    return segments.join(path.sep);
}

export function validateRuleName(name: string): string {
    const clean = String(name || '').trim();
    if (!SAFE_NAME.test(clean)) throw new BridgeError('invalid_rule', '规则名称只能包含中英文、数字、点、下划线和短横线');
    return clean;
}

export async function loadRules(file: string): Promise<ArchiveRule[]> {
    try {
        const parsed = JSON.parse(await fsp.readFile(file, 'utf8')) as unknown;
        if (!Array.isArray(parsed)) throw new Error('invalid');
        return parsed.filter(item => item && typeof item === 'object' && typeof (item as any).name === 'string' && typeof (item as any).template === 'string') as ArchiveRule[];
    } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
        throw new BridgeError('rules_unreadable', '归档规则文件无法读取');
    }
}

export async function saveRules(file: string, rules: ArchiveRule[]): Promise<void> {
    await fsp.mkdir(path.dirname(file), {recursive: true, mode: 0o700});
    const tmp = `${file}.${crypto.randomBytes(5).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(rules, null, 2) + '\n', {mode: 0o600});
    await fsp.rename(tmp, file);
    await fsp.chmod(file, 0o600).catch(() => {});
}

function stripUnsafeUrl(raw: string): string {
    try {
        const u = new URL(raw);
        u.search = '';
        u.hash = '';
        return u.toString();
    } catch {
        return '';
    }
}

function linkKind(url: string): CommentLink['kind'] {
    const lower = url.toLocaleLowerCase();
    if (lower.includes('xiaohongshu.com') || lower.includes('xhslink.com')) return 'xhs';
    if (lower.includes('douyin.com')) return 'douyin';
    if (/\.(?:jpe?g|png|gif|webp|avif)(?:$|[?#])/i.test(lower)) return 'image';
    if (/\.(?:mp4|mov|webm|m3u8)(?:$|[?#])/i.test(lower)) return 'video';
    return 'web';
}

export function inspectCommentLinks(comments: CommentRecord[]): {links: CommentLink[]; hashtags: string[]; commentsWithLinks: number} {
    const links: CommentLink[] = [];
    const seen = new Set<string>();
    const hashtags = new Set<string>();
    let commentsWithLinks = 0;
    for (const comment of comments) {
        const text = String(comment.text || '');
        let found = false;
        for (const raw of text.match(/https?:\/\/[^\s<>"'`]+/gi) || []) {
            const value = stripUnsafeUrl(raw.replace(/[\u3000\s]+$/g, ''));
            if (!value) continue;
            const key = `${comment.id}\u0000${value}`;
            if (seen.has(key)) continue;
            seen.add(key);
            links.push({value, kind: linkKind(value), commentId: String(comment.id)});
            found = true;
        }
        for (const match of text.matchAll(/#([^#\s，。！？!?]{1,80})/g)) hashtags.add(match[1]);
        if (found) commentsWithLinks += 1;
    }
    return {links, hashtags: [...hashtags], commentsWithLinks};
}

export function renderObsidianMarkdown(payload: Record<string, any>, links?: ReturnType<typeof inspectCommentLinks>, options?: {tag?: string; includeComments?: boolean; mediaPaths?: string[]}): string {
    const platform = payload.platform === 'dy' ? '抖音' : payload.platform === 'xhs' ? '小红书' : String(payload.platform || '未知平台');
    const comments = Array.isArray(payload.comments) ? payload.comments as CommentRecord[] : [];
    const includeComments = options?.includeComments !== false;
    const tags = [platform, options?.tag, ...(links?.hashtags || []).slice(0, 20)].filter(Boolean).map(tag => `#${sanitizeSegment(tag, '').replace(/\s/g, '_')}`).join(' ');
    const lines = [
        `# ${String(payload.title || payload.workId || '作品')}`,
        '',
        `- 平台：${platform}`,
        `- 作品 ID：${payload.workId || ''}`,
        `- 作者：${payload.author || '未取得'}`,
        `- 原帖：${payload.page || ''}`,
        `- 抓取时间：${payload.extractedAt || new Date().toISOString()}`,
        `- 评论数：${comments.length}`,
        ...(tags ? [`- 标签：${tags}`] : []),
        '',
        '## 作品信息',
        '',
        String(payload.body || payload.desc || '正文未随本次快照取得。'),
        '',
    ];
    if (Array.isArray(options?.mediaPaths) && options!.mediaPaths!.length) {
        lines.push('## 本地媒体', '', ...options!.mediaPaths!.map(p => `- [${path.basename(p)}](file://${p})`), '');
    }
    if (links && (links.links.length || links.hashtags.length)) {
        lines.push('## 评论区链接', '');
        for (const link of links.links) lines.push(`- ${link.kind} · [${link.value}](${link.value}) · 评论 ${link.commentId}`);
        if (links.hashtags.length) lines.push('', `- 话题：${links.hashtags.join('、')}`);
        lines.push('');
    }
    if (includeComments) {
        lines.push('## 评论', '');
        for (const [index, comment] of comments.entries()) {
            lines.push(`### ${index + 1}. ${comment.parentId ? `回复 ${comment.parentId}` : '一级评论'}`, '', String(comment.text || ''), '', `- 评论 ID：${comment.id}`, ...(comment.authorName ? [`- 用户：${comment.authorName}`] : []), '');
        }
    }
    return lines.join('\n');
}

export function manifestId(): string {
    return `manifest-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

export function ensureAuthorizedDirectory(dir: string, roots: string[]): string {
    const resolved = path.resolve(dir);
    if (!roots.some(root => isPathInside(path.resolve(root), resolved))) {
        throw new BridgeError('unauthorized_output', '输出目录必须位于 config.json 的授权目录内');
    }
    return resolved;
}

export function redactText(value: string): string {
    return redactSecrets(value);
}

/**
 * Select a safe output path according to the archive rule collision policy.
 * Existing symlinks are rejected so an overwrite can never follow a link out
 * of the authorized output directory.
 */
export async function resolveCollisionPath(
    target: string,
    collision: ArchiveRule['collision'] = 'suffix',
): Promise<string | undefined> {
    const inspect = async (candidate: string): Promise<'missing' | 'file' | 'symlink' | 'other'> => {
        try {
            const stat = await fsp.lstat(candidate);
            if (stat.isSymbolicLink()) return 'symlink';
            if (stat.isFile()) return 'file';
            return 'other';
        } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
            throw new BridgeError('output_unwritable', '无法检查归档输出文件');
        }
    };

    const initial = await inspect(target);
    if (initial === 'missing') return target;
    if (initial === 'symlink') throw new BridgeError('unauthorized_output', '归档输出文件不能是符号链接');
    if (collision === 'skip') return undefined;
    if (collision === 'overwrite') {
        if (initial !== 'file') throw new BridgeError('invalid_output', '归档输出路径已被非普通文件占用');
        return target;
    }

    const ext = path.extname(target);
    const stem = target.slice(0, target.length - ext.length);
    for (let index = 2; index <= 10_000; index += 1) {
        const candidate = `${stem}-${index}${ext}`;
        const state = await inspect(candidate);
        if (state === 'missing') return candidate;
        if (state === 'symlink') throw new BridgeError('unauthorized_output', '归档输出文件不能是符号链接');
    }
    throw new BridgeError('output_unwritable', '归档输出文件重名过多，已停止写入');
}
