import type {CommentRecord, Platform} from './contracts/index.js';

export type CommentPartialReason = 'request_failed' | 'cursor_stalled' | 'page_loading' | 'platform_blocked' | 'verification_required';

export type CommentFilter = {
    includeKeywords?: string[];
    excludeKeywords?: string[];
    author?: string;
    minLikes?: number;
    since?: number;
    until?: number;
    kind?: 'all' | 'root' | 'reply';
};

export type ArchiveIntent = {
    task: 'extract_comments' | 'download_video' | 'archive_media_and_comments';
    platform?: Platform;
    url?: string;
    expectedId?: string;
    limit?: number;
    includeReplies?: boolean;
    output?: string;
    filter?: CommentFilter;
    needsClarification: string[];
};

export function dedupeComments(comments: CommentRecord[]): {comments: CommentRecord[]; duplicatesRemoved: number} {
    const seen = new Set<string>();
    const result: CommentRecord[] = [];
    for (const comment of comments) {
        const id = String(comment.id || '').trim();
        const key = id || `${comment.parentId || ''}\u0000${comment.authorId || comment.authorName || ''}\u0000${comment.createdAt || ''}\u0000${comment.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(comment);
    }
    return {comments: result, duplicatesRemoved: comments.length - result.length};
}

function normalizedList(values?: string[]): string[] {
    return (values || []).map(value => value.trim().toLocaleLowerCase()).filter(Boolean);
}

export function filterComments(comments: CommentRecord[], filter: CommentFilter): CommentRecord[] {
    const include = normalizedList(filter.includeKeywords);
    const exclude = normalizedList(filter.excludeKeywords);
    const author = filter.author?.trim().toLocaleLowerCase();
    return comments.filter(comment => {
        const text = String(comment.text || '').toLocaleLowerCase();
        const authorText = `${comment.authorName || ''} ${comment.authorId || ''}`.toLocaleLowerCase();
        if (include.length && !include.some(keyword => text.includes(keyword))) return false;
        if (exclude.some(keyword => text.includes(keyword))) return false;
        if (author && !authorText.includes(author)) return false;
        if (filter.minLikes !== undefined && Number(comment.likes || 0) < filter.minLikes) return false;
        if (filter.since !== undefined && (comment.createdAt === undefined || comment.createdAt < filter.since)) return false;
        if (filter.until !== undefined && (comment.createdAt === undefined || comment.createdAt > filter.until)) return false;
        if (filter.kind === 'root' && comment.parentId) return false;
        if (filter.kind === 'reply' && !comment.parentId) return false;
        return true;
    });
}

function cleanUrl(value: string): string {
    return value.replace(/[\u3000\s)\]}>，。；、]+$/g, '').replace(/[，。；、]+$/g, '');
}

function findUrl(text: string): string | undefined {
    const match = text.match(/https?:\/\/[^\s<>"']+/i);
    return match ? cleanUrl(match[0]) : undefined;
}

function findNumber(text: string, patterns: RegExp[]): number | undefined {
    for (const pattern of patterns) {
        const match = pattern.exec(text);
        if (match) {
            const value = Number(match[1]);
            if (Number.isInteger(value) && value > 0 && value <= 5000) return value;
        }
    }
    return undefined;
}

function detectPlatform(url?: string): Platform | undefined {
    if (!url) return undefined;
    try {
        const host = new URL(url).hostname.toLowerCase();
        if (host.includes('xiaohongshu.com') || host === 'xhslink.com') return 'xhs';
        if (host.includes('douyin.com') || host === 'v.douyin.com') return 'dy';
    } catch {
        // The caller will receive a clarification for an unrecognized URL.
    }
    return undefined;
}

function findExpectedId(url: string | undefined, platform: Platform | undefined): string | undefined {
    if (!url || !platform) return undefined;
    try {
        const parsed = new URL(url);
        if (platform === 'xhs') {
            const match = parsed.pathname.match(/\/(?:explore|discovery\/item|user\/profile\/[^/]+)\/([A-Za-z0-9_-]{8,64})/);
            return match?.[1];
        }
        return parsed.pathname.match(/\/(?:video|note)\/(\d{10,30})/)?.[1] || parsed.searchParams.get('modal_id') || undefined;
    } catch {
        return undefined;
    }
}

export function parseArchiveIntent(text: string): ArchiveIntent {
    const source = String(text || '').trim();
    const url = findUrl(source);
    const platform = detectPlatform(url);
    const expectedId = findExpectedId(url, platform);
    const limit = findNumber(source, [/前\s*(\d+)\s*条/, /(\d+)\s*条(?:评论|留言)/, /抓取\s*(\d+)/]);
    const includeReplies = /包含回复|连同回复|回复也要|带回复|评论和回复/.test(source) ? true : undefined;
    const output = source.match(/(?:保存|输出|归档)到\s*([A-Za-z0-9._-]{1,64})/)?.[1];
    const minLikes = findNumber(source, [/点赞(?:数)?\s*(?:超过|大于|不少于|至少)\s*(\d+)/, /点赞\s*[≥>=]\s*(\d+)/]);
    const includeKeyword = source.match(/(?:包含关键词|关键词)\s*[“"']?([^“"'，。；;\s]+)[”"']?/i)?.[1];
    const excludeKeyword = source.match(/(?:排除关键词|不要包含)\s*[“"']?([^“"'，。；;\s]+)[”"']?/i)?.[1];
    const filter: CommentFilter = {
        ...(includeKeyword ? {includeKeywords: [includeKeyword]} : {}),
        ...(excludeKeyword ? {excludeKeywords: [excludeKeyword]} : {}),
        ...(minLikes !== undefined ? {minLikes} : {}),
    };
    const hasFilter = Object.keys(filter).length > 0;
    const wantsVideo = /视频|下载视频|媒体/.test(source);
    const wantsComments = /评论|留言|评论区|回复/.test(source);
    const task = wantsVideo && wantsComments
        ? 'archive_media_and_comments'
        : wantsVideo
            ? 'download_video'
            : 'extract_comments';
    const needsClarification: string[] = [];
    if (!url) needsClarification.push('请提供小红书或抖音作品链接或分享文本');
    else if (!platform) needsClarification.push('暂时无法识别链接属于小红书还是抖音');
    return {
        task,
        ...(platform ? {platform} : {}),
        ...(url ? {url} : {}),
        ...(expectedId ? {expectedId} : {}),
        ...(limit !== undefined ? {limit} : {}),
        ...(includeReplies !== undefined ? {includeReplies} : {}),
        ...(output ? {output} : {}),
        ...(hasFilter ? {filter} : {}),
        needsClarification,
    };
}
