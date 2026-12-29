import {discoveryWindow} from './discovery-window';
import {browser} from "wxt/browser";
import type {CommentReadResult, CommentRecord, Failure, Platform} from '../../bridge/contracts';
import {onMessage, sendMessage} from '../utils/messaging';
import {authorPosts, collect, context, mixPosts} from './platform';
import {pageId, readVideoStaged, type PageReadResult} from './bridge-protocol';
import {rpc} from './rpc';
import {alternateVideos} from './xhs-video';
import {getCommentPage, getCommentSubPage} from '../entrypoints/xhs.content/api/comment';
import {getCommentList, getCommentReplyList} from '../entrypoints/dy.content/api/comment';
import {awemeDetail} from '../entrypoints/dy.content/api/aweme';
import type {DiscoverReadResult, DiscoverEntry} from '../../bridge/contracts';

function dyCommentParams(params: Record<string, unknown>): string {
    const common: Record<string, unknown> = {
        aid: 6383,
        device_platform: 'webapp',
        channel: 'channel_pc_web',
        version_code: '170400',
        update_version_code: '170400',
        version_name: '17.4.0',
        pc_client_type: 1,
        pc_libra_divert: navigator.platform?.includes('Mac') ? 'Mac' : navigator.platform?.includes('Linux') ? 'Unix' : 'Windows',
        support_dash: 1,
        support_h265: 1,
        cookie_enabled: true,
        screen_width: screen.width,
        screen_height: screen.height,
        browser_language: navigator.language,
        browser_platform: navigator.platform,
        browser_online: navigator.onLine,
        platform: 'PC',
    };
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries({...common, ...params})) {
        if (value !== undefined && value !== null) query.set(key, String(value));
    }
    return query.toString();
}

async function dyCommentRequestDirect(path: string, params: Record<string, unknown>): Promise<any> {
    const response = await fetch(`https://www.douyin.com${path}?${dyCommentParams(params)}`, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
    });
    if (!response.ok) throw new Error(`抖音评论接口 HTTP ${response.status}`);
    const data = await response.json();
    if (!data || typeof data !== 'object' || Number(data.status_code) !== 0) throw new Error('抖音评论接口无响应');
    return data;
}

async function dyCommentRequest(path: string, params: Record<string, unknown>, fallback: () => Promise<any>): Promise<any> {
    try {
        return await Promise.race([
            dyCommentRequestDirect(path, params),
            new Promise((_, reject) => setTimeout(() => reject(new Error('抖音评论直连超时')), 12000)),
        ]);
    } catch {
        return await fallback();
    }
}

async function readDouyinCommentsFromDom(id: string, limit: number, includeReplies: boolean): Promise<CommentReadResult | undefined> {
    if (includeReplies) return undefined;
    for (let attempt = 0; attempt < 20; attempt += 1) {
        const list = document.querySelector('[data-e2e="comment-list"]');
        const items = Array.from(document.querySelectorAll<HTMLElement>('[data-e2e="comment-item"]'));
        if (list && items.length) {
            const max = Math.max(1, Math.min(5000, Math.floor(limit)));
            const comments: CommentRecord[] = items.slice(0, max).map((item, index) => {
                const authorLink = item.querySelector<HTMLAnchorElement>('a[href*="/user/"]');
                const text = String(item.querySelector<HTMLElement>('.FduGc_lz, [class*="comment-content"]')?.textContent || '').trim();
                const likes = Number(item.querySelector<HTMLElement>('.VpA2NKl1 span')?.textContent?.replace(/[^0-9]/g, '') || '');
                const replyText = item.querySelector<HTMLElement>('.comment-reply-expand-btn')?.textContent || '';
                const replyCount = Number(replyText.replace(/[^0-9]/g, ''));
                const authorHref = authorLink?.getAttribute('href') || '';
                const authorId = authorHref.split('/user/')[1]?.split(/[?#]/)[0];
                return {
                    id: `dom-${id}-${index}`,
                    workId: id,
                    text,
                    ...(authorId ? {authorId} : {}),
                    ...(authorLink?.textContent?.trim() ? {authorName: authorLink.textContent.trim()} : {}),
                    ...(Number.isFinite(likes) ? {likes} : {}),
                    ...(Number.isFinite(replyCount) && replyCount > 0 ? {replyCount} : {}),
                };
            }).filter(comment => comment.text);
            if (comments.length) {
                return {
                    id,
                    title: String(document.querySelector('h1')?.textContent || '').trim(),
                    author: String(document.querySelector('a[href*="/user/"]')?.textContent || '').trim(),
                    comments,
                    truncated: items.length >= max,
                };
            }
        }
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    return undefined;
}

export type ReadResult = PageReadResult;
export {readVideoStaged};

function asNumber(value: unknown): number | undefined {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : undefined;
}

function xhsCommentRecord(comment: any, workId: string, parentId?: string): CommentRecord {
    return {
        id: String(comment.id),
        workId,
        text: String(comment.content || ''),
        ...(comment.user_info?.user_id ? {authorId: String(comment.user_info.user_id)} : {}),
        ...(comment.user_info?.nickname ? {authorName: String(comment.user_info.nickname)} : {}),
        ...(asNumber(comment.create_time) !== undefined ? {createdAt: asNumber(comment.create_time)} : {}),
        ...(asNumber(comment.like_count) !== undefined ? {likes: asNumber(comment.like_count)} : {}),
        ...(asNumber(comment.sub_comment_count) !== undefined ? {replyCount: asNumber(comment.sub_comment_count)} : {}),
        ...(parentId ? {parentId} : {}),
        ...(comment.ip_location ? {ip: String(comment.ip_location)} : {}),
    };
}

function dyCommentRecord(comment: any, workId: string, parentId?: string): CommentRecord {
    return {
        id: String(comment.cid),
        workId,
        text: String(comment.text || ''),
        ...(comment.user?.uid ? {authorId: String(comment.user.uid)} : {}),
        ...(comment.user?.nickname ? {authorName: String(comment.user.nickname)} : {}),
        ...(asNumber(comment.create_time) !== undefined ? {createdAt: asNumber(comment.create_time)! * 1000} : {}),
        ...(asNumber(comment.digg_count) !== undefined ? {likes: asNumber(comment.digg_count)} : {}),
        ...(asNumber(comment.reply_comment_total) !== undefined ? {replyCount: asNumber(comment.reply_comment_total)} : {}),
        ...(parentId ? {parentId} : {}),
        ...(comment.ip_label ? {ip: String(comment.ip_label)} : {}),
    };
}

async function readCommentsFromPage(
    platform: Platform,
    id: string,
    href: string,
    limit: number,
    includeReplies: boolean,
): Promise<CommentReadResult | {reason: Failure}> {
    const barrierReason = barrier();
    if (barrierReason) return {reason: barrierReason};
    const max = Math.max(1, Math.min(5000, Math.floor(limit)));
    const comments: CommentRecord[] = [];
    const seenIds = new Set<string>();
    let duplicatesRemoved = 0;
    let pages = 0;
    let hasMore = false;
    let partialReason: CommentReadResult['partialReason'];
    const append = (comment: CommentRecord) => {
        const key = String(comment.id || '').trim() || `${comment.parentId || ''}\u0000${comment.authorId || comment.authorName || ''}\u0000${comment.createdAt || ''}\u0000${comment.text}`;
        if (seenIds.has(key)) {
            duplicatesRemoved += 1;
            return false;
        }
        seenIds.add(key);
        comments.push(comment);
        return true;
    };
    const result = (id: string, title: string, author: string): CommentReadResult => ({
        id,
        title,
        author,
        comments,
        truncated: comments.length >= max,
        pages,
        fetchedCount: comments.length,
        hasMore,
        partial: Boolean(partialReason),
        ...(partialReason ? {partialReason} : {}),
        duplicatesRemoved,
    });
    let title = '';
    let author = '';

    if (platform === 'xhs') {
        let snapshot: any;
        try { snapshot = await rpc('snapshot'); } catch { snapshot = undefined; }
        const raw = snapshot?.[id]?.note || snapshot?.[id]?.note_card || snapshot?.[id]?.noteCard;
        title = String(raw?.title || raw?.desc || '');
        author = String(raw?.user?.nickname || '');
        const u = new URL(href);
        const token = u.searchParams.get('xsec_token') || raw?.xsec_token || raw?.xsecToken || '';
        let cursor = '';
        const seen = new Set<string>();
        while (comments.length < max) {
            if (seen.has(String(cursor))) {
                partialReason = 'cursor_stalled';
                break;
            }
            seen.add(String(cursor));
            let page: any;
            try {
                page = await getCommentPage({
                    note_id: id,
                    cursor,
                    xsec_token: token,
                    top_comment_id: '',
                    image_formats: 'jpg,webp,avif',
                });
                pages += 1;
            } catch {
                partialReason = barrier() === 'verification' ? 'verification_required' : 'request_failed';
                break;
            }
            if (!page?.comments?.length) {
                hasMore = Boolean(page?.has_more);
                break;
            }
            for (const comment of page.comments) {
                if (comments.length >= max) break;
                append(xhsCommentRecord(comment, id));
                if (!includeReplies || comments.length >= max) continue;
                const rootId = String(comment.id);
                const inline = Array.isArray(comment.sub_comments) ? comment.sub_comments : [];
                for (const reply of inline) {
                    if (comments.length >= max) break;
                    append(xhsCommentRecord(reply, id, rootId));
                }
                let subCursor = String(comment.sub_comment_cursor || '');
                const subSeen = new Set<string>();
                while (comment.sub_comment_has_more && comments.length < max) {
                    if (subSeen.has(subCursor)) {
                        partialReason = 'cursor_stalled';
                        break;
                    }
                    subSeen.add(subCursor);
                    let subPage: any;
                    try {
                        subPage = await getCommentSubPage({
                            note_id: id,
                            xsec_token: token,
                            root_comment_id: rootId,
                            num: Math.min(20, max - comments.length),
                            cursor: subCursor,
                            image_formats: 'jpg,webp,avif',
                            top_comment_id: '',
                        });
                        pages += 1;
                    } catch {
                        partialReason = barrier() === 'verification' ? 'verification_required' : 'request_failed';
                        break;
                    }
                    for (const reply of subPage?.comments || []) {
                        if (comments.length >= max) break;
                        append(xhsCommentRecord(reply, id, rootId));
                    }
                    if (!subPage?.has_more) break;
                    if (!subPage.cursor) {
                        partialReason = 'cursor_stalled';
                        break;
                    }
                    subCursor = String(subPage.cursor);
                }
                if (partialReason) break;
            }
            if (partialReason || comments.length >= max) {
                hasMore = Boolean(page.has_more);
                break;
            }
            if (!page.has_more) break;
            if (!page.cursor) {
                partialReason = 'cursor_stalled';
                hasMore = true;
                break;
            }
            cursor = page.cursor;
        }
        return result(id, title, author);
    }

    // Comment extraction should not depend on the separate work-detail collector.
    // That collector can wait on a player/detail request which is unrelated to the
    // comment endpoint. The visible page already contains enough metadata for the
    // local archive, so prefer DOM text and keep the comment request independent.
    title = String(document.querySelector('h1')?.textContent || '').trim();
    author = String(document.querySelector('a[href*="/user/"]')?.textContent || '').trim();
    let cursor = 0;
    const seen = new Set<string>();
    while (comments.length < max) {
        if (seen.has(String(cursor))) {
            partialReason = 'cursor_stalled';
            break;
        }
        seen.add(String(cursor));
        const commentParams = {
            aweme_id: id,
            cursor,
            count: Math.min(20, max - comments.length),
            item_type: 0,
        };
        let page: any;
        try {
            page = await dyCommentRequest('/aweme/v1/web/comment/list/', commentParams, () => getCommentList(commentParams));
            pages += 1;
        } catch {
            partialReason = barrier() === 'verification' ? 'verification_required' : 'request_failed';
            break;
        }
        if (!page?.comments?.length) {
            hasMore = Boolean(page?.has_more);
            break;
        }
        for (const comment of page.comments) {
            if (comments.length >= max) break;
            const rootId = String(comment.cid);
            append(dyCommentRecord(comment, id));
            if (!includeReplies || comments.length >= max) continue;
            for (const reply of comment.reply_comment || []) {
                if (comments.length >= max) break;
                append(dyCommentRecord(reply, id, rootId));
            }
            let replyCursor = 0;
            const replySeen = new Set<string>();
            while (Number(comment.reply_comment_total || 0) > 0 && comments.length < max) {
                if (replySeen.has(String(replyCursor))) {
                    partialReason = 'cursor_stalled';
                    break;
                }
                replySeen.add(String(replyCursor));
                const replyParams = {
                    item_id: id,
                    comment_id: rootId,
                    cursor: replyCursor,
                    count: Math.min(20, max - comments.length),
                    item_type: 0,
                };
                let replyPage: any;
                try {
                    replyPage = await dyCommentRequest('/aweme/v1/web/comment/list/reply/', replyParams, () => getCommentReplyList(replyParams));
                    pages += 1;
                } catch {
                    partialReason = barrier() === 'verification' ? 'verification_required' : 'request_failed';
                    break;
                }
                for (const reply of replyPage?.comments || []) {
                    if (comments.length >= max) break;
                    append(dyCommentRecord(reply, id, rootId));
                }
                if (!replyPage?.has_more) break;
                if (replyPage.cursor === undefined || replyPage.cursor === replyCursor) {
                    partialReason = 'cursor_stalled';
                    break;
                }
                replyCursor = Number(replyPage.cursor);
            }
            if (partialReason) break;
        }
        if (partialReason || comments.length >= max) {
            hasMore = Boolean(page.has_more);
            break;
        }
        if (!page.has_more) break;
        if (page.cursor === undefined || page.cursor === cursor) {
            partialReason = 'cursor_stalled';
            hasMore = true;
            break;
        }
        cursor = page.cursor;
    }
    return result(id, title, author);
}

function barrier(): Failure | undefined {
    const text = document.querySelector('[role="dialog"], .login-container, .login-modal, .verify-dialog')?.textContent || '';
    const message = (document.body?.innerText || '').slice(0, 1200);
    const visible = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector)).some(element => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    });
    if (visible('#captcha_container, #secsdk-captcha-drag-wrapper') ||
        /请完成安全验证|请完成下列验证|滑动滑块完成/.test(text + message)) return 'verification';
    if (/登录后查看|登录后继续|扫码登录|登录后可观看/.test(text) || /请登录后再查看/.test(message)) return 'login';
    if (/访问频繁|访问受限|访问异常/.test(message)) return 'restricted';
    if (/作品已删除|笔记已删除|该作品已被删除|该笔记已被删除/.test(message)) return 'deleted';
    if (/作品已设为私密|笔记已设为私密|仅作者可见/.test(message)) return 'private';
}

function discoverText(post: any): string {
    const fields = post?.fields || {};
    return [fields['笔记标题'], fields['视频描述'], fields['笔记内容'], fields['视频标签'], fields['视频话题'], fields['笔记话题']]
        .flatMap(value => Array.isArray(value) ? value : [value])
        .filter(Boolean).join(' ');
}

async function discoverPosts(platform: Platform, data: {page: string; sourcePage?: string; mixId?: string; kind: 'creator'|'collection'|'series'|'mixed'; limit: number; since?: number; until?: number; afterWorkId?: string; beforeWorkId?: string; keyword?: string; excludeIds?: string[]; keywords?: string[]; contentType?: 'video'|'image'|'all'}): Promise<DiscoverReadResult> {
    const sourcePage = data.sourcePage || location.href;
    const entries: DiscoverEntry[] = [];
    const seen = new Set<string>();
    const max = Math.max(1, Math.min(5000, Math.floor(data.limit)));
    const keywords = [...(data.keywords || []), ...(data.keyword ? [data.keyword] : [])].map(value => value.toLocaleLowerCase()).filter(Boolean);
    const excluded = new Set((data.excludeIds || []).map(value => value.includes(':') ? value.split(':').pop()! : value));
    const current = context(platform);
    const collection = data.kind === 'collection' || data.kind === 'series' ||
        (data.kind === 'mixed' && platform === 'dy' && current?.kind === 'post');
    const windowForId = discoveryWindow(collection ? 'oldest' : 'newest', data.afterWorkId, data.beforeWorkId);
    const scanLimit = (collection ? data.afterWorkId : data.beforeWorkId) ? 5000 : Math.min(5000, max * 4);
    let stopped = false;
    const pushPost = async (candidate: any) => {
        // Anchors still count when details are unavailable or a filter would exclude them.
        const action = windowForId(candidate.id);
        if (action === 'stop') stopped = true;
        if (action !== 'take') return;
        const post = await collect(candidate).catch(() => undefined);
        if (!post || seen.has(post.id)) return;
        const title = String(post.fields['笔记标题'] || post.fields['视频描述'] || '').split('\n')[0].trim();
        const author = String(post.fields['博主昵称'] || post.fields['达人昵称'] || '').trim();
        const contentType = post.platform === 'xhs'
            ? (post.fields['笔记类型'] === '图文' ? 'image' : 'video')
            : (post.fields['视频类型'] === '图集' ? 'image' : 'video');
        const publishedAt = Number(post.fields['发布时间']);
        const searchable = `${title} ${discoverText(post)}`.toLocaleLowerCase();
        if (data.contentType && data.contentType !== 'all' && contentType !== data.contentType) return;
        if (Number.isFinite(data.since) && Number.isFinite(publishedAt) && publishedAt < Number(data.since)) return;
        if (Number.isFinite(data.until) && Number.isFinite(publishedAt) && publishedAt > Number(data.until)) return;
        if (keywords.length && !keywords.every(keyword => searchable.includes(keyword))) return;
        seen.add(post.id);
        entries.push({
            id: post.id,
            page: String(post.fields['笔记链接'] || post.fields['视频链接'] || candidate.href),
            title,
            author,
            platform: post.platform,
            contentType,
            ...(Number.isFinite(publishedAt) ? {publishedAt} : {}),
            sourcePage,
            ...(excluded.has(post.id) ? {status: 'skipped_existing' as const} : {}),
            desc: String(post.fields['笔记内容'] || post.fields['视频描述'] || ''),
            hashtags: post.metadata?.hashtags ?? (Array.isArray(post.fields['笔记话题']) ? post.fields['笔记话题'] as string[] : Array.isArray(post.fields['视频话题']) ? post.fields['视频话题'] as string[] : []),
            mediaType: contentType === 'image' ? 'image_gallery' : 'video',
            ...(post.metadata ? {metadata: post.metadata} : {}),
        });
    };

    let pages = 1;
    if (collection) {
        if (platform !== 'dy') throw new Error('合集或系列发现目前仅支持抖音');
        let mixId = data.mixId || new URL(location.href).pathname.match(/\/(?:collection|mix\/detail|mix|series)\/([^/?#]+)/)?.[1];
        if (!mixId && current?.kind === 'post') mixId = String((await awemeDetail(current.id)).aweme_detail?.mix_info?.mix_id || '');
        if (!mixId) throw new Error('当前页面没有取得抖音合集或系列标识');
        let count = 0;
        for await (const raw of mixPosts(mixId, new AbortController().signal)) {
            await pushPost({platform: 'dy', id: String(raw.aweme_id), href: raw.share_url || `https://www.douyin.com/video/${raw.aweme_id}`, kind: 'post', raw});
            count += 1;
            if (entries.length >= max || stopped || count >= scanLimit) break;
        }
    } else {
        let authorContext = current?.kind === 'author' ? current : undefined;
        if (!authorContext && current?.kind === 'post') {
            const authorLink = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))
                .map(anchor => anchor.href)
                .map(href => {
                    try { return new URL(href); } catch { return undefined; }
                })
                .find(url => platform === 'dy'
                    ? Boolean(url?.pathname.match(/^\/user\/MS4w[^/?]+\/?$/))
                    : Boolean(url?.pathname.match(/^\/user\/profile\/[\da-f]{24}\/?$/)));
            const authorId = platform === 'dy'
                ? authorLink?.pathname.match(/^\/user\/([^/?]+)/)?.[1]
                : authorLink?.pathname.match(/^\/user\/profile\/([\da-f]{24})\/?$/)?.[1];
            if (authorId && authorLink) authorContext = {platform, id: authorId, href: authorLink.href, kind: 'author'};
            if (!authorContext) {
                const post = await collect(current, undefined, true);
                const fallbackId = String(post.fields['博主ID'] || post.fields['达人UID'] || '');
                const fallbackHref = String(post.fields['博主链接'] || post.fields['达人链接'] || '');
                if (fallbackId && fallbackHref) authorContext = {platform, id: fallbackId, href: fallbackHref, kind: 'author'};
            }
        }
        if (!authorContext) throw new Error('未识别到创作者主页，请传入主页 URL');
        let count = 0;
        for await (const candidate of authorPosts(authorContext, 'limit', scanLimit, new AbortController().signal)) {
            await pushPost(candidate);
            count += 1;
            if (entries.length >= max || stopped || count >= scanLimit) break;
        }
        pages = Math.max(1, Math.ceil(count / 20));
    }
    return {sourcePage, platform, entries, pages, truncated: entries.length >= max};
}

export function registerArchiveReader(platform: Platform) {
    // Comment extraction uses the browser-native message channel. The browser's
    // webext-core wrapper can lose the response for background-created tabs,
    // while the native runtime channel reliably carries the async result.
    browser.runtime.onMessage.addListener((message: any) => {
        if (message?.type !== 'jiancai_archive_comments_start') return;
        const data = message.data;
        if (!data || platform !== 'dy' || pageId(platform, location.href) !== data.id) return {accepted: false};
        const key = String(data.key || `${data.id}:${data.limit}:${data.includeReplies ? 1 : 0}`);
        const marker = 'data-jiancai-comment-read';
        const current = document.documentElement.getAttribute(marker);
        if (current) {
            try { if (JSON.parse(current).key === key) return {accepted: true}; } catch { /* replace invalid state */ }
        }
        document.documentElement.setAttribute(marker, JSON.stringify({key, status: 'pending'}));
        void readCommentsFromPage(platform, data.id, data.page || location.href, data.limit, data.includeReplies)
            .then(result => document.documentElement.setAttribute(marker, JSON.stringify({key, status: 'done', result})))
            .catch(error => document.documentElement.setAttribute(marker, JSON.stringify({key, status: 'error', error: String(error?.message || error)})));
        return {accepted: true};
    });
    onMessage('archiveDiscover', async ({data, sender}): Promise<DiscoverReadResult | {reason: Failure}> => {
        if ((sender.id && sender.id !== browser.runtime.id) || !data?.page) return {reason: 'id_conflict'};
        const blocked = barrier();
        if (blocked) return {reason: blocked};
        return await discoverPosts(platform, {
            page: String(data.page),
            sourcePage: typeof data.sourcePage === 'string' ? data.sourcePage : undefined,
            mixId: typeof data.mixId === 'string' ? data.mixId : undefined,
            kind: data.kind || 'mixed',
            limit: Number(data.limit || 20),
            since: data.since,
            until: data.until,
            afterWorkId: typeof data.afterWorkId === 'string' ? data.afterWorkId : undefined,
            beforeWorkId: typeof data.beforeWorkId === 'string' ? data.beforeWorkId : undefined,
            keyword: typeof data.keyword === 'string' ? data.keyword : undefined,
            excludeIds: Array.isArray(data.excludeIds) ? data.excludeIds.map(String) : undefined,
            keywords: Array.isArray(data.keywords) ? data.keywords.map(String) : undefined,
            contentType: data.contentType === 'image' || data.contentType === 'video' ? data.contentType : undefined,
        }).catch(() => ({reason: barrier() || 'blocked_download' as const}));
    });
    onMessage('archiveDetail', async ({data, sender}): Promise<ReadResult> => {
        if ((sender.id && sender.id !== browser.runtime.id) || pageId(platform, location.href) !== data.id)
            return {reason: 'id_conflict'};
        const reason = barrier();
        if (reason) return {reason};
        const collected = await collect({platform, id: data.id, href: location.href, kind: 'post'}, undefined, true).catch(() => undefined);
        if (collected?.metadata && collected.metadata.mediaType === 'image_gallery') {
            return {
                id: data.id,
                urls: [],
                title: collected.metadata.title,
                author: collected.metadata.author.name,
                mediaType: 'image_gallery',
                workMetadata: collected.metadata,
                imageUrls: collected.media.filter(item => item.field === '笔记图片' || item.field === '视频图片').map(item => item.url),
            } as any;
        }
        const result = await readVideoStaged(platform, data.id, {
            getHref: () => location.href,
            checkBarrier: barrier,
            readXhsSnapshot: () => rpc('snapshot'),
            readXhsAlternate: (id, href) => alternateVideos(id, href),
            readDouyinPost: (id, href) => collect({platform: 'dy', id, href, kind: 'post'}, undefined, true),
        }).catch(() => ({reason: barrier() || 'blocked_download' as const}));
        if (pageId(platform, location.href) !== data.id) return {reason: 'id_conflict'};
        if (!('reason' in result)) {
            const post = collected || await collect({platform, id: data.id, href: location.href, kind: 'post'}, undefined, true).catch(() => undefined);
            if (post?.metadata) {
                (result as any).workMetadata = post.metadata;
                (result as any).mediaType = post.metadata.mediaType;
                (result as any).imageUrls = post.media.filter(item => item.field === '笔记图片' || item.field === '视频图片').map(item => item.url);
            }
        }
        return result;
    });
    onMessage('archiveComments', async ({data, sender}): Promise<CommentReadResult | {reason: Failure}> => {
        if ((sender.id && sender.id !== browser.runtime.id) || pageId(platform, location.href) !== data.id)
            return {reason: 'id_conflict'};
        const result = await readCommentsFromPage(platform, data.id, data.page || location.href, data.limit, data.includeReplies)
            .catch(() => ({reason: barrier() || 'blocked_download' as const}));
        if ('reason' in result) return result;
        if (pageId(platform, location.href) !== data.id) return {reason: 'id_conflict'};
        return result;
    });
}
