import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

export const MAX_TITLE_LENGTH = 60;
export const MAX_TITLE_BYTES = 150;

const SIGNED_PARAM_RE = /(?:^|[?&])(?:sign|signature|xsec_token|token|expires?|auth|policy|key|secret|nonce|ts|mime_type|l|btag|br|bt|cd|ch|cr|cs|cv|dr|ds|er|ft|lr|qs|rc|vl|vr)=/i;

/**
 * Redact signed URLs, media CDN URLs (including full path), and credential-bearing URLs.
 * Signed/media URLs are replaced completely (no path retained).
 */
export function redactSecrets(text: string): string {
    if (!text) return '';
    return text.replace(/https?:\/\/[^\s"'<>，。；！？、）】》]+/gi, (match) => {
        try {
            const u = new URL(match);
            const host = u.hostname.toLowerCase();
            const isMediaCdn =
                host === 'xhscdn.com' ||
                host.endsWith('.xhscdn.com') ||
                host === 'douyinvod.com' ||
                host.endsWith('.douyinvod.com');
            if (isMediaCdn || u.username || u.password || SIGNED_PARAM_RE.test(u.search)) {
                return '[redacted-url]';
            }
            if (u.search) {
                return '[redacted-url]';
            }
            return match;
        } catch {
            return '[redacted-url]';
        }
    });
}

/**
 * Strip URLs/secrets, control characters, path separators, and filesystem-unsafe characters.
 * Truncate to at most 60 Unicode code points AND at most 150 UTF-8 bytes (prevents 60-emoji NAME_MAX overflow).
 * Fall back to "无标题".
 */
export function sanitizeTitle(raw: string | undefined | null): string {
    if (!raw) return '无标题';
    const redacted = redactSecrets(String(raw)).replace(/\[redacted-url\]/g, ' ');
    const cleaned = redacted
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/[<>:"/\\|?*]/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[.\s]+|[.\s]+$/g, '');
    if (!cleaned) return '无标题';

    let out = '';
    let codePoints = 0;
    let bytes = 0;
    for (const ch of Array.from(cleaned)) {
        if (codePoints >= MAX_TITLE_LENGTH) break;
        const chBytes = Buffer.byteLength(ch, 'utf8');
        if (bytes + chBytes > MAX_TITLE_BYTES) break;
        out += ch;
        codePoints++;
        bytes += chBytes;
    }
    const trimmed = out.replace(/[.\s]+$/g, '');
    return trimmed || '无标题';
}

export function sanitizeIdForFile(raw: string): string {
    const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
    return cleaned || 'unknown';
}

export const ALLOWED_MEDIA_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'flv', 'ts', 'avi', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'avif']);

export function assertAllowedExt(raw: string): string {
    const cleaned = String(raw ?? '').toLowerCase().trim();
    if (!ALLOWED_MEDIA_EXTS.has(cleaned)) {
        throw new Error('invalid_extension');
    }
    return cleaned;
}

/**
 * Neutralize spreadsheet formula injection (=, +, -, @, tab, CR) in exported text cells.
 */
export function neutralizeFormula(value: string): string {
    if (!value) return '';
    if (/^[\s\t\r]*[=+\-@]/.test(value) || /^[\t\r]/.test(value)) {
        return `'${value}`;
    }
    return value;
}

/**
 * Validate a relative path string: no null bytes, not absolute, no Windows drive prefix, no ".." segments.
 */
export function assertValidRelativePath(rel: string): string {
    if (!rel || typeof rel !== 'string') {
        throw new Error('invalid_path');
    }
    if (rel.includes('\0') || rel.includes('\\')) {
        throw new Error('invalid_path');
    }
    if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
        throw new Error('invalid_path');
    }
    const segments = rel.split('/');
    for (const seg of segments) {
        if (!seg || seg === '.' || seg === '..') {
            throw new Error('invalid_path');
        }
    }
    return segments.join('/');
}

/**
 * Check whether `targetReal` is strictly inside `rootReal`.
 */
export function isWithinRoot(rootReal: string, targetReal: string): boolean {
    const rel = path.relative(rootReal, targetReal);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Verify an existing file or directory path is strictly inside `root`,
 * has no symlink components under `root`, and (when rejectHardLinks is set) has nlink === 1.
 */
export async function assertSafeExistingPath(
    root: string,
    target: string,
    opts?: { allowRoot?: boolean; requireFile?: boolean; requireDir?: boolean; rejectHardLinks?: boolean },
): Promise<{ rootReal: string; targetReal: string; size: number; nlink: number }> {
    if (!root || !target || root.includes('\0') || target.includes('\0')) {
        throw new Error('invalid_path');
    }
    const rootLstat = await lstat(root);
    if (rootLstat.isSymbolicLink()) {
        throw new Error('symlink_forbidden');
    }
    if (!rootLstat.isDirectory()) {
        throw new Error('not_a_directory');
    }
    const rootReal = await realpath(root);
    const resolved = path.resolve(rootReal, target);

    // Check every path segment from rootReal down to resolved via lstat to reject intermediate symlinks
    const rel = path.relative(rootReal, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error('path_escape');
    }
    if (rel === '' && !opts?.allowRoot) {
        throw new Error('path_escape');
    }

    let cur = rootReal;
    const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
    for (let i = 0; i < segments.length; i++) {
        cur = path.join(cur, segments[i]);
        const segStat = await lstat(cur);
        if (segStat.isSymbolicLink()) {
            throw new Error('symlink_forbidden');
        }
        if (i < segments.length - 1 && !segStat.isDirectory()) {
            throw new Error('not_a_directory');
        }
    }

    const st = await lstat(resolved);
    if (st.isSymbolicLink()) {
        throw new Error('symlink_forbidden');
    }
    if (opts?.requireFile && !st.isFile()) {
        throw new Error('not_a_file');
    }
    if (opts?.requireDir && !st.isDirectory()) {
        throw new Error('not_a_directory');
    }
    if (opts?.rejectHardLinks && st.isFile() && st.nlink > 1) {
        throw new Error('hardlink_forbidden');
    }
    const targetReal = await realpath(resolved);
    if (targetReal !== rootReal && !isWithinRoot(rootReal, targetReal)) {
        throw new Error('path_escape');
    }
    if (targetReal === rootReal && !opts?.allowRoot) {
        throw new Error('path_escape');
    }
    return { rootReal, targetReal, size: st.size, nlink: st.nlink };
}
