import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Platform } from '../contracts/index.js';
import {
    BridgeError,
    checkDirWritableAndSpace,
    extractPageId,
    isAllowedMediaUrl,
    isAllowedPageUrl,
    isAllowedShortLinkHop,
    isSplitTrackUrl,
    isSuspectedWatermarkUrl,
    isSupportedShortLink,
    normalizePlatformPage,
    writeAll,
} from '../service/security.js';

export type FetchFn = typeof globalThis.fetch;

export type DirectDownloadResult =
    | { ok: true; bytes: number }
    | {
        ok: false;
        kind: 'expired' | 'auth_required' | 'rate_limit' | 'invalid_media' | 'transient' | 'out_of_scope' | 'insufficient_space';
        status?: number;
        retryAfter?: number;
        message: string;
    };

export type DirectDownloadOptions = {
    fetchFn?: FetchFn;
    timeoutMs?: number;
    bodyReadTimeoutMs?: number;
    backoffBaseMs?: number;
    minFreeBytes?: number;
    signal?: AbortSignal;
};

const MAX_REDIRECT_HOPS = 5;
const MAX_TRANSIENT_RETRIES = 2;
const MAX_RANGE_SEGMENTS = 64;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_BACKOFF_BASE_MS = 250;
const DEFAULT_MIN_FREE_BYTES = 50 * 1024 * 1024; // 50 MiB
const SPACE_CHECK_INTERVAL_BYTES = 4 * 1024 * 1024; // 4 MiB

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new BridgeError('aborted', 'Operation aborted'));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new BridgeError('aborted', 'Operation aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Parses HTTP Retry-After (integer seconds or HTTP-date) without arbitrary truncation.
 */
export function parseRetryAfter(value: string | null): number | undefined {
    if (!value) return undefined;
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
        const secs = Number(trimmed);
        return Number.isSafeInteger(secs) && secs >= 0 ? secs : undefined;
    }
    const ts = Date.parse(trimmed);
    if (Number.isFinite(ts)) {
        const diff = Math.ceil((ts - Date.now()) / 1000);
        return diff > 0 ? diff : 1;
    }
    return undefined;
}

function isDisallowedContentType(contentType: string | null): boolean {
    if (!contentType) return false;
    const mime = contentType.split(';')[0].trim().toLowerCase();
    if (!mime) return false;
    if (mime.startsWith('text/')) return true;
    if (mime.startsWith('image/')) return true;
    if (
        mime === 'application/json' ||
        mime === 'application/xml' ||
        mime === 'application/xhtml+xml' ||
        mime === 'application/javascript' ||
        mime === 'application/vnd.apple.mpegurl' ||
        mime === 'application/x-mpegurl' ||
        mime === 'application/dash+xml'
    ) {
        return true;
    }
    return false;
}

function looksLikeRejectedPayload(firstChunk: Uint8Array): string | undefined {
    if (firstChunk.length === 0) return 'empty payload';
    if (firstChunk.length >= 4) {
        if (firstChunk[0] === 0x89 && firstChunk[1] === 0x50 && firstChunk[2] === 0x4e && firstChunk[3] === 0x47) {
            return 'image/png payload rejected';
        }
        if (firstChunk[0] === 0xff && firstChunk[1] === 0xd8 && firstChunk[2] === 0xff) {
            return 'image/jpeg payload rejected';
        }
        if (firstChunk[0] === 0x47 && firstChunk[1] === 0x49 && firstChunk[2] === 0x46 && firstChunk[3] === 0x38) {
            return 'image/gif payload rejected';
        }
        if (
            firstChunk.length >= 12 &&
            firstChunk[0] === 0x52 && firstChunk[1] === 0x49 && firstChunk[2] === 0x46 && firstChunk[3] === 0x46 &&
            firstChunk[8] === 0x57 && firstChunk[9] === 0x45 && firstChunk[10] === 0x42 && firstChunk[11] === 0x50
        ) {
            return 'image/webp payload rejected';
        }
    }
    const headStr = Buffer.from(firstChunk.subarray(0, Math.min(64, firstChunk.length))).toString('utf8').trimStart();
    if (
        headStr.startsWith('<!DOCTYPE') ||
        headStr.startsWith('<!doctype') ||
        headStr.startsWith('<html') ||
        headStr.startsWith('<HTML') ||
        headStr.startsWith('<?xml') ||
        headStr.startsWith('<head') ||
        headStr.startsWith('<body') ||
        headStr.startsWith('<script') ||
        headStr.startsWith('{') ||
        headStr.startsWith('[') ||
        headStr.startsWith('#EXTM3U')
    ) {
        return 'non-media text/HTML/JSON/manifest payload rejected';
    }
    return undefined;
}

type ParsedContentRange = { start: number; end: number; total: number };

function parseContentRange(header: string | null): ParsedContentRange | undefined {
    if (!header) return undefined;
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
    if (!m) return undefined;
    const start = Number(m[1]);
    const end = Number(m[2]);
    const total = Number(m[3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return undefined;
    if (start < 0 || end < start || total <= end) return undefined;
    return { start, end, total };
}

/**
 * Multi-segment 206 continuation strictly requires a strong ETag (non-weak, quoted).
 */
function extractStrongEtag(headers: Headers): string | undefined {
    const etag = headers.get('etag')?.trim();
    if (!etag) return undefined;
    if (etag.startsWith('W/') || etag.startsWith('w/')) return undefined;
    if (!/^"[^"]+"$/.test(etag)) return undefined;
    return etag;
}

async function fetchWithValidatedRedirects(
    initialUrl: string,
    validateHop: (url: string) => boolean,
    fetchFn: FetchFn,
    headers: Record<string, string>,
    timeoutMs: number,
    outerSignal?: AbortSignal,
): Promise<{ response: Response; finalUrl: string; controller: AbortController; cleanupSignal: () => void }> {
    let current = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (!validateHop(current)) {
            throw new BridgeError('out_of_scope', 'URL or redirect hop is outside allowed domains');
        }
        const controller = new AbortController();
        const onOuterAbort = () => controller.abort();
        if (outerSignal?.aborted) {
            throw new BridgeError('aborted', 'Operation aborted');
        }
        outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
        const headerTimer = setTimeout(() => controller.abort(), timeoutMs);

        let response: Response;
        try {
            response = await fetchFn(current, {
                method: 'GET',
                headers,
                redirect: 'manual',
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                signal: controller.signal,
            });
        } catch (err) {
            clearTimeout(headerTimer);
            outerSignal?.removeEventListener('abort', onOuterAbort);
            if (outerSignal?.aborted) {
                throw new BridgeError('aborted', 'Operation aborted');
            }
            throw err;
        }
        clearTimeout(headerTimer);

        if (response.status >= 300 && response.status < 400) {
            const loc = response.headers.get('location');
            await response.body?.cancel().catch(() => {});
            outerSignal?.removeEventListener('abort', onOuterAbort);
            if (!loc) {
                throw new BridgeError('invalid_redirect', 'Redirect response missing Location header');
            }
            let nextUrl: string;
            try {
                nextUrl = new URL(loc, current).href;
            } catch {
                throw new BridgeError('out_of_scope', 'Malformed redirect Location');
            }
            current = nextUrl;
            continue;
        }
        return {
            response,
            finalUrl: current,
            controller,
            cleanupSignal: () => outerSignal?.removeEventListener('abort', onOuterAbort),
        };
    }
    throw new BridgeError('too_many_redirects', 'Exceeded maximum allowed redirect hops');
}

export async function resolveShortLink(
    rawPage: string,
    platform: Platform,
    expectedId?: string,
    options?: { fetchFn?: FetchFn; timeoutMs?: number; signal?: AbortSignal },
): Promise<{ page: string; resolvedId?: string }> {
    if (isAllowedPageUrl(rawPage, platform)) {
        const discovered = extractPageId(rawPage, platform);
        if (expectedId && discovered && discovered !== expectedId) {
            throw new BridgeError('id_conflict', 'Page URL work ID conflicts with expected ID');
        }
        return { page: rawPage, resolvedId: discovered ?? expectedId };
    }
    if (!isSupportedShortLink(rawPage, platform)) {
        throw new BridgeError('out_of_scope', 'Unsupported page or short-link domain');
    }

    const fetchFn = options?.fetchFn ?? globalThis.fetch;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let current = rawPage;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (!isAllowedShortLinkHop(current, platform)) {
            throw new BridgeError('out_of_scope', 'Short-link redirect escaped allowed platform domains');
        }
        const normalized = normalizePlatformPage(current, platform);
        if (normalized) {
            const discovered = extractPageId(normalized, platform);
            if (expectedId && discovered && discovered !== expectedId) {
                throw new BridgeError('id_conflict', 'Short-link resolved ID conflicts with expected ID');
            }
            return { page: normalized, resolvedId: discovered ?? expectedId };
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        const onOuterAbort = () => controller.abort();
        options?.signal?.addEventListener('abort', onOuterAbort, { once: true });

        let resp: Response;
        try {
            resp = await fetchFn(current, {
                method: 'GET',
                redirect: 'manual',
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                signal: controller.signal,
            });
        } finally {
            clearTimeout(timer);
            options?.signal?.removeEventListener('abort', onOuterAbort);
        }

        await resp.body?.cancel().catch(() => {});
        if (resp.status >= 300 && resp.status < 400) {
            const loc = resp.headers.get('location');
            if (!loc) {
                throw new BridgeError('blocked_download', 'Short-link redirect missing Location header');
            }
            let next: string;
            try {
                next = new URL(loc, current).href;
            } catch {
                throw new BridgeError('out_of_scope', 'Invalid short-link redirect target');
            }
            current = next;
            continue;
        }
        throw new BridgeError('blocked_download', `Short-link did not resolve to a supported work page (HTTP ${resp.status})`);
    }
    throw new BridgeError('blocked_download', 'Short-link exceeded maximum redirect hops');
}

async function readNextChunkWithTimeout(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    timeoutMs: number,
    controller: AbortController,
    outerSignal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
    if (outerSignal?.aborted) {
        controller.abort();
        await reader.cancel().catch(() => {});
        throw new BridgeError('aborted', 'Operation aborted');
    }

    return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        let settled = false;
        const onOuterAbort = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            controller.abort();
            void reader.cancel().catch(() => {});
            reject(new BridgeError('aborted', 'Operation aborted'));
        };
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            outerSignal?.removeEventListener('abort', onOuterAbort);
            controller.abort();
            void reader.cancel().catch(() => {});
            reject(new BridgeError('body_timeout', 'Body read timed out'));
        }, timeoutMs);

        outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

        reader.read().then(
            res => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                outerSignal?.removeEventListener('abort', onOuterAbort);
                resolve(res);
            },
            err => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                outerSignal?.removeEventListener('abort', onOuterAbort);
                reject(err);
            },
        );
    });
}

async function streamBodyToHandle(
    response: Response,
    handle: fsp.FileHandle,
    partDir: string,
    minFreeBytes: number,
    isFirstSegment: boolean,
    bodyReadTimeoutMs: number,
    controller: AbortController,
    outerSignal?: AbortSignal,
): Promise<{ bytesWritten: number; rejectedReason?: string }> {
    if (!response.body) {
        return { bytesWritten: 0, rejectedReason: 'empty response body' };
    }
    const reader = response.body.getReader();
    let bytesWritten = 0;
    let sinceSpaceCheck = 0;
    let checkedHead = !isFirstSegment;

    try {
        while (true) {
            const { done, value } = await readNextChunkWithTimeout(reader, bodyReadTimeoutMs, controller, outerSignal);
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            if (!checkedHead) {
                checkedHead = true;
                const bad = looksLikeRejectedPayload(value);
                if (bad) {
                    controller.abort();
                    await reader.cancel().catch(() => {});
                    return { bytesWritten, rejectedReason: bad };
                }
            }

            sinceSpaceCheck += value.byteLength;
            if (sinceSpaceCheck >= SPACE_CHECK_INTERVAL_BYTES) {
                sinceSpaceCheck = 0;
                const space = await checkDirWritableAndSpace(partDir);
                if (space.freeBytes !== null && space.freeBytes < minFreeBytes) {
                    controller.abort();
                    await reader.cancel().catch(() => {});
                    throw new BridgeError('insufficient_space', 'Insufficient disk space while streaming download');
                }
            }

            await writeAll(handle, value);
            bytesWritten += value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }

    return { bytesWritten };
}

export async function downloadDirectToPart(
    url: string,
    platform: Platform,
    partPath: string,
    options?: DirectDownloadOptions,
): Promise<DirectDownloadResult> {
    if (!isAllowedMediaUrl(url, platform)) {
        return { ok: false, kind: 'out_of_scope', message: 'Direct URL is outside allowed media CDN domains' };
    }
    if (isSplitTrackUrl(url)) {
        return { ok: false, kind: 'invalid_media', message: 'Split-track or manifest URL rejected' };
    }

    const fetchFn = options?.fetchFn ?? globalThis.fetch;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const bodyReadTimeoutMs = options?.bodyReadTimeoutMs ?? timeoutMs;
    const backoffBaseMs = options?.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    const minFreeBytes = options?.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
    const partDir = path.dirname(partPath);

    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
        const space = await checkDirWritableAndSpace(partDir);
        if (!space.writable) {
            return { ok: false, kind: 'insufficient_space', message: 'Target directory is not writable' };
        }
        if (space.freeBytes !== null && space.freeBytes < minFreeBytes) {
            return { ok: false, kind: 'insufficient_space', message: 'Insufficient free disk space before download' };
        }

        let handle: fsp.FileHandle | null = null;
        let activeCleanup: (() => void) | null = null;
        try {
            const first = await fetchWithValidatedRedirects(
                url,
                hop => isAllowedMediaUrl(hop, platform) && !isSplitTrackUrl(hop) && !isSuspectedWatermarkUrl(hop, platform),
                fetchFn,
                {},
                timeoutMs,
                options?.signal,
            );
            const { response, finalUrl, controller } = first;
            activeCleanup = first.cleanupSignal;

            if (response.status === 429) {
                await response.body?.cancel().catch(() => {});
                activeCleanup();
                activeCleanup = null;
                return {
                    ok: false,
                    kind: 'rate_limit',
                    status: 429,
                    retryAfter: parseRetryAfter(response.headers.get('retry-after')),
                    message: 'Rate limited by media CDN (429)',
                };
            }
            if (response.status === 401 || response.status === 403) {
                await response.body?.cancel().catch(() => {});
                activeCleanup();
                activeCleanup = null;
                return {
                    ok: false,
                    kind: 'auth_required',
                    status: response.status,
                    message: `Direct link denied (${response.status})`,
                };
            }
            if (response.status === 404 || response.status === 410) {
                await response.body?.cancel().catch(() => {});
                activeCleanup();
                activeCleanup = null;
                return {
                    ok: false,
                    kind: 'expired',
                    status: response.status,
                    message: `Direct link expired (${response.status})`,
                };
            }
            if (response.status >= 500 && response.status < 600) {
                await response.body?.cancel().catch(() => {});
                activeCleanup();
                activeCleanup = null;
                if (attempt < MAX_TRANSIENT_RETRIES) {
                    await sleep(backoffBaseMs * Math.pow(2, attempt), options?.signal);
                    continue;
                }
                return {
                    ok: false,
                    kind: 'transient',
                    status: response.status,
                    message: `Media CDN server error (${response.status})`,
                };
            }
            if (response.status !== 200 && response.status !== 206) {
                await response.body?.cancel().catch(() => {});
                activeCleanup();
                activeCleanup = null;
                return {
                    ok: false,
                    kind: 'invalid_media',
                    status: response.status,
                    message: `Unexpected HTTP status ${response.status}`,
                };
            }

            if (isDisallowedContentType(response.headers.get('content-type'))) {
                await response.body?.cancel().catch(() => {});
                activeCleanup();
                activeCleanup = null;
                return {
                    ok: false,
                    kind: 'invalid_media',
                    status: response.status,
                    message: 'Rejected non-video Content-Type from CDN',
                };
            }

            handle = await fsp.open(partPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);

            if (response.status === 200) {
                const contentLengthHeader = response.headers.get('content-length');
                const hasEncoding = Boolean(response.headers.get('content-encoding'));
                const expectedLen = contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim())
                    ? Number(contentLengthHeader.trim())
                    : undefined;

                const { bytesWritten, rejectedReason } = await streamBodyToHandle(
                    response,
                    handle,
                    partDir,
                    minFreeBytes,
                    true,
                    bodyReadTimeoutMs,
                    controller,
                    options?.signal,
                );
                activeCleanup();
                activeCleanup = null;
                await handle.close();
                handle = null;

                if (rejectedReason) {
                    await fsp.unlink(partPath).catch(() => {});
                    return { ok: false, kind: 'invalid_media', message: rejectedReason };
                }
                if (bytesWritten === 0) {
                    await fsp.unlink(partPath).catch(() => {});
                    return { ok: false, kind: 'invalid_media', message: 'Empty media file rejected' };
                }
                if (!hasEncoding && expectedLen !== undefined && bytesWritten !== expectedLen) {
                    await fsp.unlink(partPath).catch(() => {});
                    return { ok: false, kind: 'invalid_media', message: `Truncated download (${bytesWritten}/${expectedLen} bytes)` };
                }
                return { ok: true, bytes: bytesWritten };
            }

            // HTTP 206 Partial Content: must prove complete coverage and require strong ETag for continuation!
            const firstRange = parseContentRange(response.headers.get('content-range'));
            if (!firstRange || firstRange.start !== 0) {
                await response.body?.cancel().catch(() => {});
                activeCleanup();
                activeCleanup = null;
                await handle.close();
                handle = null;
                await fsp.unlink(partPath).catch(() => {});
                return { ok: false, kind: 'invalid_media', message: '206 response missing valid Content-Range starting at 0' };
            }

            const totalBytes = firstRange.total;
            const strongEtag = extractStrongEtag(response.headers);
            const firstSeg = await streamBodyToHandle(
                response,
                handle,
                partDir,
                minFreeBytes,
                true,
                bodyReadTimeoutMs,
                controller,
                options?.signal,
            );
            activeCleanup();
            activeCleanup = null;

            if (firstSeg.rejectedReason) {
                await handle.close();
                handle = null;
                await fsp.unlink(partPath).catch(() => {});
                return { ok: false, kind: 'invalid_media', message: firstSeg.rejectedReason };
            }
            const expectedFirstBytes = firstRange.end - firstRange.start + 1;
            if (firstSeg.bytesWritten !== expectedFirstBytes) {
                await handle.close();
                handle = null;
                await fsp.unlink(partPath).catch(() => {});
                return { ok: false, kind: 'invalid_media', message: 'Truncated 206 first range segment' };
            }

            let nextOffset = firstRange.end + 1;
            let segments = 1;

            while (nextOffset < totalBytes) {
                if (!strongEtag) {
                    await handle.close();
                    handle = null;
                    await fsp.unlink(partPath).catch(() => {});
                    return { ok: false, kind: 'invalid_media', message: 'Incomplete 206 without strong ETag cannot be safely continued' };
                }
                if (segments >= MAX_RANGE_SEGMENTS) {
                    await handle.close();
                    handle = null;
                    await fsp.unlink(partPath).catch(() => {});
                    return { ok: false, kind: 'invalid_media', message: 'Exceeded maximum 206 range segments' };
                }
                segments += 1;

                const nextFetch = await fetchWithValidatedRedirects(
                    finalUrl,
                    hop => isAllowedMediaUrl(hop, platform) && !isSplitTrackUrl(hop) && !isSuspectedWatermarkUrl(hop, platform),
                    fetchFn,
                    {
                        Range: `bytes=${nextOffset}-${totalBytes - 1}`,
                        'If-Range': strongEtag,
                    },
                    timeoutMs,
                    options?.signal,
                );
                const nextResp = nextFetch.response;
                activeCleanup = nextFetch.cleanupSignal;

                if (nextResp.status !== 206) {
                    await nextResp.body?.cancel().catch(() => {});
                    activeCleanup();
                    activeCleanup = null;
                    await handle.close();
                    handle = null;
                    await fsp.unlink(partPath).catch(() => {});
                    return { ok: false, kind: 'invalid_media', message: `206 continuation returned HTTP ${nextResp.status}` };
                }

                const segEtag = extractStrongEtag(nextResp.headers);
                const segRange = parseContentRange(nextResp.headers.get('content-range'));
                if (!segEtag || segEtag !== strongEtag || !segRange || segRange.start !== nextOffset || segRange.total !== totalBytes) {
                    await nextResp.body?.cancel().catch(() => {});
                    activeCleanup();
                    activeCleanup = null;
                    await handle.close();
                    handle = null;
                    await fsp.unlink(partPath).catch(() => {});
                    return { ok: false, kind: 'invalid_media', message: '206 range strong ETag or total mismatch; refusing to splice' };
                }

                const seg = await streamBodyToHandle(
                    nextResp,
                    handle,
                    partDir,
                    minFreeBytes,
                    false,
                    bodyReadTimeoutMs,
                    nextFetch.controller,
                    options?.signal,
                );
                activeCleanup();
                activeCleanup = null;
                const expectedSegBytes = segRange.end - segRange.start + 1;
                if (seg.rejectedReason || seg.bytesWritten !== expectedSegBytes) {
                    await handle.close();
                    handle = null;
                    await fsp.unlink(partPath).catch(() => {});
                    return { ok: false, kind: 'invalid_media', message: 'Truncated 206 continuation segment' };
                }
                nextOffset = segRange.end + 1;
            }

            await handle.close();
            handle = null;
            if (nextOffset !== totalBytes || totalBytes === 0) {
                await fsp.unlink(partPath).catch(() => {});
                return { ok: false, kind: 'invalid_media', message: '206 download did not cover full resource' };
            }
            return { ok: true, bytes: totalBytes };
        } catch (err: unknown) {
            if (activeCleanup) {
                activeCleanup();
                activeCleanup = null;
            }
            if (handle) {
                await handle.close().catch(() => {});
                handle = null;
            }
            await fsp.unlink(partPath).catch(() => {});

            if (err instanceof BridgeError) {
                if (err.code === 'out_of_scope' || err.code === 'invalid_redirect' || err.code === 'too_many_redirects') {
                    return { ok: false, kind: 'out_of_scope', message: err.message };
                }
                if (err.code === 'insufficient_space') {
                    return { ok: false, kind: 'insufficient_space', message: err.message };
                }
                if (err.code === 'aborted') {
                    throw err;
                }
            }
            if (attempt < MAX_TRANSIENT_RETRIES) {
                await sleep(backoffBaseMs * Math.pow(2, attempt), options?.signal);
                continue;
            }
            return { ok: false, kind: 'transient', message: 'Network timeout or transport error while downloading' };
        }
    }

    return { ok: false, kind: 'transient', message: 'Exhausted transient retries' };
}
