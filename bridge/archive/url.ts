import type { Platform, Row } from '../contracts/index.js';

export type ParsedPageUrl = {
    platform: Platform;
    id?: string;
    page: string;
    isShortLink: boolean;
    conflict?: 'id_conflict';
};

const XHS_ID_RE = /^[\da-f]{24}$/i;
const DY_ID_RE = /^\d{6,24}$/;

export function makeWorkKey(platform: Platform, id: string): string {
    return `${platform === 'dy' ? 'douyin' : 'xiaohongshu'}:${id}`;
}

export function sanitizedPageUrl(platform: Platform, id?: string): string {
    if (!id) return '';
    return platform === 'dy'
        ? `https://www.douyin.com/video/${id}`
        : `https://www.xiaohongshu.com/explore/${id}`;
}

function parseSafeHttpUrl(raw: string): URL | undefined {
    const trimmed = raw.trim().replace(/^http:\/\//i, 'https://');
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return undefined;
    }
    if (parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    if (parsed.port && parsed.port !== '443') return undefined;
    return parsed;
}

/**
 * Extract the first http(s) URL from a cell or share text.
 */
export function extractUrlFromText(text: string): string | undefined {
    const target = text.match(/\[[^\]]*\]\((https?:\/\/[^\s]+)\)/i)?.[1];
    if (target) return target;
    const m = text.match(/https?:\/\/[^\s"'<>，。；！？、）】》]+/i);
    if (!m) return undefined;
    return m[0].replace(/[`.,;:!?)\]}]+$/, '');
}

/**
 * Parse a Xiaohongshu or Douyin page URL or short link.
 * Preserves original XHS query parameters (e.g. xsec_token, xsec_source).
 * Detects conflicting modal_id parameters on Douyin URLs.
 */
export function parsePlatformPageUrl(rawUrl: string): ParsedPageUrl | undefined {
    const parsed = parseSafeHttpUrl(rawUrl);
    if (!parsed) return undefined;
    const host = parsed.hostname.toLowerCase();

    // Xiaohongshu short link
    if (host === 'xhslink.com' || host === 'www.xhslink.com') {
        if (!parsed.pathname || parsed.pathname === '/') return undefined;
        return { platform: 'xhs', page: parsed.href, isShortLink: true };
    }

    // Xiaohongshu full page URLs
    if (host === 'www.xiaohongshu.com' || host === 'xiaohongshu.com') {
        const explore = parsed.pathname.match(/^\/(?:explore|discovery\/item)\/([\da-f]{24})(?:\/|$)/i);
        if (explore) {
            return { platform: 'xhs', id: explore[1], page: parsed.href, isShortLink: false };
        }
        const profile = parsed.pathname.match(/^\/user\/profile\/(?:[^/]+\/)?([\da-f]{24})(?:\/|$)/i);
        if (profile) {
            return { platform: 'xhs', id: profile[1], page: parsed.href, isShortLink: false };
        }
        return undefined;
    }

    // Douyin short link
    if (host === 'v.douyin.com') {
        if (!parsed.pathname || parsed.pathname === '/') return undefined;
        return { platform: 'dy', page: parsed.href, isShortLink: true };
    }

    // Douyin full page URLs
    if (host === 'www.douyin.com' || host === 'douyin.com' || host === 'www.iesdouyin.com') {
        const directMatch = parsed.pathname.match(/^\/(?:share\/)?(?:video|note)\/(\d{6,24})(?:\/|$)/);
        const rawModalIds = parsed.searchParams.getAll('modal_id').map((s) => s.trim()).filter(Boolean);
        const uniqueModalIds = [...new Set(rawModalIds)];

        // Multiple distinct modal_id values -> id_conflict
        if (uniqueModalIds.length > 1) {
            return { platform: 'dy', page: parsed.href, isShortLink: false, conflict: 'id_conflict' };
        }
        const modalId = uniqueModalIds[0];

        if (directMatch) {
            // Path ID + disagreeing modal_id -> id_conflict
            if (modalId && modalId !== directMatch[1]) {
                return { platform: 'dy', page: parsed.href, isShortLink: false, conflict: 'id_conflict' };
            }
            return { platform: 'dy', id: directMatch[1], page: parsed.href, isShortLink: false };
        }

        if (modalId && DY_ID_RE.test(modalId) && parsed.pathname.startsWith('/user/')) {
            return { platform: 'dy', id: modalId, page: parsed.href, isShortLink: false };
        }
        return undefined;
    }

    return undefined;
}

/** Extract a Douyin mix identifier without treating the mix page as a work page. */
export function douyinMixIdFromUrl(rawUrl: string): string | undefined {
    const parsed = parseSafeHttpUrl(rawUrl);
    if (!parsed) return undefined;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'www.douyin.com' && host !== 'douyin.com' && host !== 'www.iesdouyin.com') return undefined;
    return parsed.pathname.match(/^\/(?:collection|mix\/detail|mix|series)\/([^/?#]+)\/?$/i)?.[1];
}

export function douyinCollectionUrl(mixId: string): string {
    return `https://www.douyin.com/collection/${encodeURIComponent(mixId)}`;
}

/** The current Web client can use this same-origin route as a stable mix carrier. */
export function douyinCollectionCarrierUrl(mixId: string): string {
    return `https://www.douyin.com/mix/detail/${encodeURIComponent(mixId)}`;
}

/**
 * Validate a direct media CDN URL strictly against approved domains:
 * https only, xhscdn.com / douyinvod.com (and subdomains), no credentials, no unusual ports.
 */
export function validateDirectMediaUrl(rawUrl: string): { url: string; platform: Platform } | undefined {
    const trimmed = rawUrl.trim();
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return undefined;
    }
    if (parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    if (parsed.port && parsed.port !== '443') return undefined;

    const host = parsed.hostname.toLowerCase();
    const isXhs = host === 'xhscdn.com' || host.endsWith('.xhscdn.com');
    const isDy = host === 'douyinvod.com' || host.endsWith('.douyinvod.com');
    if (isXhs) {
        return { url: parsed.href, platform: 'xhs' };
    }
    if (isDy) {
        return { url: parsed.href, platform: 'dy' };
    }
    return undefined;
}

export function isValidPlatformId(platform: Platform, id: string): boolean {
    return platform === 'xhs' ? XHS_ID_RE.test(id) : DY_ID_RE.test(id);
}

/**
 * Parse single-video source text (URL or share text) with optional expectedId.
 * Throws Error with safe error code on invalid input.
 */
export function parseSource(text: string, expectedId?: string): Row {
    if (typeof text !== 'string' || !text.trim()) {
        throw new Error('need_source');
    }
    const extracted = extractUrlFromText(text);
    if (!extracted) {
        throw new Error('unsupported');
    }
    const parsed = parsePlatformPageUrl(extracted);
    if (!parsed) {
        throw new Error('unsupported');
    }
    if (parsed.conflict === 'id_conflict') {
        throw new Error('id_conflict');
    }

    const cleanExpected = expectedId?.trim() || undefined;
    if (cleanExpected && !isValidPlatformId(parsed.platform, cleanExpected)) {
        throw new Error('id_conflict');
    }
    if (parsed.id && cleanExpected && parsed.id !== cleanExpected) {
        throw new Error('id_conflict');
    }

    const id = parsed.id ?? cleanExpected;
    const key = id ? makeWorkKey(parsed.platform, id) : 'single:1';

    const titleCandidate = text
        .replace(extracted, ' ')
        .replace(/复制此链接.*?打开(?:抖音|小红书)[^，。]*/g, ' ')
        .replace(/^\d+(?:\.\d+)?\s+/, '')
        .replace(/\s+/g, ' ')
        .trim();

    return {
        platform: parsed.platform,
        sheet: 'single',
        row: 1,
        ...(id ? { id } : {}),
        key,
        title: titleCandidate.slice(0, 120),
        author: '',
        page: parsed.page,
    };
}
