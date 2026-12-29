import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config, Platform } from '../contracts/index.js';

export const VERSION = '0.9.0';
export const SINGLE_TASKS_SUBDIR = '单条任务';

export class BridgeError extends Error {
    readonly code: string;
    readonly details?: Record<string, unknown>;

    constructor(code: string, message: string, details?: Record<string, unknown>) {
        super(redactSecrets(message));
        this.name = 'BridgeError';
        this.code = code;
        if (details) this.details = details;
    }
}

export function redactSecrets(text: string): string {
    return text
        // Completely redact media CDN URLs including path-embedded signatures/tokens
        .replace(/https?:\/\/[^\s"'<>?#]*(?:xhscdn\.com|douyinvod\.com)[^\s"'<>]*/gi, '[REDACTED_MEDIA_URL]')
        // Remove query strings from any remaining URLs (xsec_token, signed params, etc.)
        .replace(/(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]*/gi, '$1?[REDACTED]')
        // Redact explicit key=value or key: value tokens
        .replace(/\b(secret|token|xsec_token|signature|sign|proof|cookie|authorization|password)\s*[:=]\s*[^\s,&;"'}\]]+/gi, '$1=[REDACTED]')
        // Redact 64-hex secrets that might appear raw
        .replace(/\b[0-9a-f]{64}\b/gi, '[REDACTED_HEX]');
}

export function safeError(err: unknown, fallbackCode = 'internal_error'): { code: string; message: string; details?: Record<string, unknown> } {
    if (err instanceof BridgeError) {
        return {
            code: err.code,
            message: redactSecrets(err.message),
            ...(err.details ? { details: err.details } : {}),
        };
    }
    if (err instanceof Error) {
        return {
            code: (err as { code?: string }).code || fallbackCode,
            message: redactSecrets(err.message),
        };
    }
    return {
        code: fallbackCode,
        message: redactSecrets(String(err)),
    };
}

export function getHome(override?: string): string {
    const raw = override ?? process.env.JIANCAI_HOME ?? path.join(os.homedir(), '.jiancai');
    return path.resolve(raw);
}

export async function ensureHomeDir(home: string): Promise<void> {
    await fsp.mkdir(home, { recursive: true, mode: 0o700 });
    const st = await fsp.lstat(home);
    if (!st.isDirectory() || home === os.homedir() || home === path.parse(home).root)
        throw new BridgeError('unsafe_home','请指定当前用户独享的服务配置子目录');
    // Windows has no POSIX uid ownership check. The dedicated home directory
    // is still required, while chmod is kept for Unix installations.
    if (process.platform !== 'win32') {
        if (typeof process.getuid === 'function' && typeof st.uid === 'number' && st.uid !== process.getuid()) {
            throw new BridgeError('unsafe_home','请指定当前用户独享的服务配置子目录');
        }
        await fsp.chmod(home, 0o700);
    }
}

export function getSocketPath(home: string, platform = process.platform): string {
    if (platform === 'win32') {
        const name = crypto.createHash('sha256').update(path.resolve(home), 'utf8').digest('hex').slice(0, 32);
        return `\\\\.\\pipe\\jiancai-${name}`;
    }
    return path.join(home, 'ipc.sock');
}

export function getLockPath(home: string): string {
    return path.join(home, 'daemon.lock');
}

export function getDbPath(home: string): string {
    return path.join(home, 'bridge.db');
}

export function getConfigPath(home: string): string {
    return path.join(home, 'config.json');
}

export function getPairingPath(home: string): string {
    return path.join(home, 'pairing.json');
}

export type PairingState = {
    secret: string;
    extensionId?: string;
    createdAt: string;
};

export async function loadPairing(home: string): Promise<PairingState | undefined> {
    const p = getPairingPath(home);
    try {
        const raw = await fsp.readFile(p, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PairingState>;
        if (typeof parsed.secret === 'string' && /^[0-9a-f]{64}$/.test(parsed.secret)) {
            const extId = typeof parsed.extensionId === 'string' && /^[a-p]{32}$/.test(parsed.extensionId)
                ? parsed.extensionId
                : undefined;
            return {
                secret: parsed.secret,
                ...(extId ? { extensionId: extId } : {}),
                createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
            };
        }
        return undefined;
    } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
        throw new BridgeError('pairing_corrupt', 'Pairing state could not be read');
    }
}

export async function savePairing(home: string, state: PairingState): Promise<void> {
    await ensureHomeDir(home);
    const p = getPairingPath(home);
    const tmp = `${p}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    await fsp.rename(tmp, p);
    try {
        await fsp.chmod(p, 0o600);
    } catch { /* ignore */ }
}

export async function clearPairing(home: string): Promise<void> {
    try {
        await fsp.unlink(getPairingPath(home));
    } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
}

export function generateSecret(): string {
    return crypto.randomBytes(32).toString('hex');
}

export function generateNonce(): string {
    return crypto.randomBytes(16).toString('hex');
}

export function computeHmacProof(
    secret: string,
    role: 'server' | 'client',
    clientNonce: string,
    serverNonce: string,
    extensionId: string,
): string {
    // Per protocol.md: use UTF-8 of hex string as HMAC-SHA256 key.
    const key = Buffer.from(secret, 'utf8');
    const message = `${role}:${clientNonce}:${serverNonce}:${extensionId}`;
    return crypto.createHmac('sha256', key).update(message, 'utf8').digest('hex');
}

export function verifyHmacProof(expectedHex: string, actualHex: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(expectedHex) || !/^[0-9a-f]{64}$/.test(actualHex)) {
        return false;
    }
    const a = Buffer.from(expectedHex, 'hex');
    const b = Buffer.from(actualHex, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function parseExtensionOrigin(origin: string | undefined): string | undefined {
    if (typeof origin !== 'string') return undefined;
    const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin);
    return match?.[1];
}

export async function loadConfig(home: string): Promise<Config> {
    const p = getConfigPath(home);
    let raw: string;
    try {
        raw = await fsp.readFile(p, 'utf8');
    } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return { inputs: [], outputs: {} };
        }
        throw new BridgeError('config_unreadable', 'Unable to read config.json');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new BridgeError('config_invalid', 'config.json is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BridgeError('config_invalid', 'config.json must be an object');
    }
    const obj = parsed as Record<string, unknown>;
    const inputs: string[] = [];
    if (Array.isArray(obj.inputs)) {
        for (const item of obj.inputs) {
            if (typeof item !== 'string' || !path.isAbsolute(item)) {
                throw new BridgeError('config_invalid', 'Every config.inputs entry must be an absolute path');
            }
            inputs.push(path.resolve(item));
        }
    }
    const outputs: Record<string, string> = {};
    if (obj.outputs && typeof obj.outputs === 'object' && !Array.isArray(obj.outputs)) {
        for (const [k, v] of Object.entries(obj.outputs as Record<string, unknown>)) {
            if (!isSafeAlias(k)) {
                throw new BridgeError('config_invalid', `Invalid output alias: ${k}`);
            }
            if (typeof v !== 'string' || !path.isAbsolute(v)) {
                throw new BridgeError('config_invalid', `Output alias "${k}" must map to an absolute path`);
            }
            outputs[k] = path.resolve(v);
        }
    }
    let sources: Record<string, string> | undefined;
    if (obj.sources !== undefined) {
        if (!obj.sources || typeof obj.sources !== 'object' || Array.isArray(obj.sources)) {
            throw new BridgeError('config_invalid', 'config.sources must be an object');
        }
        sources = {};
        for (const [k, v] of Object.entries(obj.sources as Record<string, unknown>)) {
            if (!isSafeAlias(k) || typeof v !== 'string' || !v.trim()) {
                throw new BridgeError('config_invalid', `Invalid sourceRef "${k}" in config.sources`);
            }
            sources[k] = v;
        }
    }
    const cfg: Config = { inputs, outputs };
    if (sources) cfg.sources = sources;
    if (typeof obj.ffmpeg === 'string' && obj.ffmpeg.trim()) cfg.ffmpeg = obj.ffmpeg;
    if (typeof obj.ffprobe === 'string' && obj.ffprobe.trim()) cfg.ffprobe = obj.ffprobe;
    if (typeof obj.port === 'number' && Number.isInteger(obj.port) && obj.port >= 0 && obj.port <= 65535) {
        cfg.port = obj.port;
    }
    if (obj.feishuTargets !== undefined) {
        if (!Array.isArray(obj.feishuTargets) || obj.feishuTargets.some(value => typeof value !== 'string' || !value.trim() || value.length > 256)) {
            throw new BridgeError('config_invalid', 'config.feishuTargets must be an array of non-empty target IDs');
        }
        cfg.feishuTargets = [...new Set(obj.feishuTargets.map(value => value.trim()))];
    }
    return cfg;
}

function isSafeAlias(alias: string): boolean {
    if (!alias || alias.length > 64) return false;
    if (alias === '__proto__' || alias === 'constructor' || alias === 'prototype') return false;
    return /^[A-Za-z0-9._-]+$/.test(alias);
}

export function isPathInside(root: string, target: string): boolean {
    const rel = path.relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function isExistingDir(dir: string): Promise<boolean> {
    try {
        const st = await fsp.lstat(dir);
        return !st.isSymbolicLink() && st.isDirectory();
    } catch {
        return false;
    }
}

async function resolveCanonicalMaybeMissing(targetPath: string): Promise<string> {
    const abs = path.resolve(targetPath);
    const trailing: string[] = [];
    let current = abs;
    while (true) {
        try {
            const real = await fsp.realpath(current);
            return trailing.length ? path.join(real, ...trailing.reverse()) : real;
        } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
            const parent = path.dirname(current);
            if (parent === current) return abs;
            trailing.push(path.basename(current));
            current = parent;
        }
    }
}

export async function resolveInputPath(
    input: string,
    config: Config,
    options?: { requireXlsx?: boolean },
): Promise<string> {
    if (!input || typeof input !== 'string' || input.includes('\0')) {
        throw new BridgeError('invalid_input', 'Input path is required');
    }
    if (!config.inputs.length) {
        throw new BridgeError('unauthorized_input', 'No authorized input roots are configured');
    }
    const canonicalRoots: string[] = [];
    for (const root of config.inputs) {
        try {
            const real = await fsp.realpath(root);
            canonicalRoots.push(real);
        } catch {
            // Skip non-existent configured roots rather than crashing unrelated valid roots.
        }
    }
    if (!canonicalRoots.length) {
        throw new BridgeError('unauthorized_input', 'No existing authorized input root is available');
    }

    const candidate = path.isAbsolute(input)
        ? path.resolve(input)
        : path.resolve(canonicalRoots[0], input);

    let realCandidate: string;
    try {
        realCandidate = await fsp.realpath(candidate);
    } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            throw new BridgeError('input_not_found', 'Input file does not exist');
        }
        throw new BridgeError('input_unreadable', 'Unable to access input file');
    }

    const authorized = canonicalRoots.some(root => isPathInside(root, realCandidate));
    if (!authorized) {
        throw new BridgeError('unauthorized_input', 'Input path is outside authorized input roots');
    }

    const st = await fsp.stat(realCandidate);
    if (!st.isFile()) {
        throw new BridgeError('invalid_input', 'Input path must be a regular file');
    }
    if (options?.requireXlsx && path.extname(realCandidate).toLowerCase() !== '.xlsx') {
        throw new BridgeError('invalid_input', 'Only .xlsx workbook files are supported');
    }
    return realCandidate;
}

export async function resolveOutputDir(
    alias: string | undefined,
    config: Config,
    options?: { create?: boolean },
): Promise<{ alias: string; dir: string }> {
    const key = alias ?? 'default';
    if (!isSafeAlias(key) || !Object.hasOwn(config.outputs, key)) {
        throw new BridgeError('unauthorized_output', `Output alias "${key}" is not authorized`);
    }
    const configured = config.outputs[key];
    if (!path.isAbsolute(configured)) {
        throw new BridgeError('unauthorized_output', `Output alias "${key}" is not an absolute path`);
    }

    try {
        const lstat = await fsp.lstat(configured);
        if (lstat.isSymbolicLink()) {
            throw new BridgeError('unauthorized_output', `Output alias "${key}" must not be a symbolic link`);
        }
        if (!lstat.isDirectory()) {
            throw new BridgeError('invalid_output', `Output alias "${key}" is not a directory`);
        }
    } catch (err: unknown) {
        if (err instanceof BridgeError) throw err;
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw new BridgeError('output_unwritable', `Cannot access output directory for alias "${key}"`);
        }
        if (options?.create) {
            await fsp.mkdir(configured, { recursive: true });
        }
    }

    const canonical = await resolveCanonicalMaybeMissing(configured);
    return { alias: key, dir: canonical };
}

export function defaultOutputAlias(config: Config, kind: 'batch' | 'single'): string | undefined {
    if (kind === 'batch') return Object.hasOwn(config.outputs, 'default') ? 'default' : undefined;
    if (Object.hasOwn(config.outputs, 'single')) return 'single';
    return Object.hasOwn(config.outputs, 'default') ? 'default' : undefined;
}

/**
 * Verifies that a persisted task's outputAlias is STILL authorized in config.json,
 * still points to the same real directory (not revoked or replaced by a symlink),
 * and for single downloads that its isolated subdirectory is safely inside that root.
 */
export async function verifyAuthorizedTaskOutput(
    outputAlias: string,
    expectedDir: string,
    kind: 'archive_excel' | 'archive_manifest' | 'download_video' | 'download_media',
    config: Config,
): Promise<string> {
    const { dir: currentAliasRoot } = await resolveOutputDir(outputAlias, config, { create: false });
    const expectedResolved = path.resolve(expectedDir);

    if (kind === 'archive_excel' || kind === 'archive_manifest') {
        if (!isPathInside(currentAliasRoot, expectedResolved)) {
            throw new BridgeError(
                'unauthorized_output',
                `Output alias "${outputAlias}" no longer contains the task's authorized directory`,
            );
        }
        for (const p of [expectedResolved]) {
            try {
                const st = await fsp.lstat(p);
                if (st.isSymbolicLink() || !st.isDirectory()) {
                    throw new BridgeError('unauthorized_output', `Task output path under "${outputAlias}" was replaced by a symlink or non-directory`);
                }
            } catch (err: unknown) {
                if (err instanceof BridgeError) throw err;
                if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                    throw new BridgeError('unauthorized_output', `Cannot verify task output path under "${outputAlias}"`);
                }
            }
        }
    } else {
        const singleContainer = path.join(currentAliasRoot, SINGLE_TASKS_SUBDIR);
        const rel = path.relative(singleContainer, expectedResolved);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
            throw new BridgeError(
                'unauthorized_output',
                `Single task directory is outside authorized output alias "${outputAlias}"`,
            );
        }
        // Verify neither container nor target subdir was swapped with a symlink
        for (const p of [singleContainer, expectedResolved]) {
            try {
                const st = await fsp.lstat(p);
                if (st.isSymbolicLink() || !st.isDirectory()) {
                    throw new BridgeError('unauthorized_output', `Task output path under "${outputAlias}" was replaced by a symlink or non-directory`);
                }
            } catch (err: unknown) {
                if (err instanceof BridgeError) throw err;
                if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                    throw new BridgeError('unauthorized_output', `Cannot verify task output path under "${outputAlias}"`);
                }
            }
        }
    }

    // Final realpath check if directory exists
    try {
        const realExpected = await fsp.realpath(expectedResolved);
        if (realExpected !== expectedResolved || !isPathInside(currentAliasRoot, realExpected)) {
            throw new BridgeError('unauthorized_output', `Output path for alias "${outputAlias}" escaped via symlink`);
        }
    } catch (err: unknown) {
        if (err instanceof BridgeError) throw err;
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw new BridgeError('unauthorized_output', `Cannot resolve task output directory for alias "${outputAlias}"`);
        }
    }

    return expectedResolved;
}

export function computeSingleTaskDir(aliasRoot: string, workKey: string, dedupKey: string): string {
    const safeSlug = workKey.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 48) || 'item';
    return path.join(aliasRoot, SINGLE_TASKS_SUBDIR, `${safeSlug}_${dedupKey.slice(0, 8)}`);
}

export function resolveSourceRef(ref: string, config: Config): string {
    if (!isSafeAlias(ref) || !config.sources || !Object.hasOwn(config.sources, ref)) {
        throw new BridgeError('unauthorized_source', `Source reference "${ref}" is not registered`);
    }
    return config.sources[ref];
}

export async function checkDirWritableAndSpace(dir: string): Promise<{ writable: boolean; freeBytes: number | null }> {
    let probe = path.resolve(dir);
    while (true) {
        try {
            await fsp.access(probe, fs.constants.F_OK);
            break;
        } catch {
            const parent = path.dirname(probe);
            if (parent === probe) return { writable: false, freeBytes: null };
            probe = parent;
        }
    }
    let writable = false;
    try {
        await fsp.access(probe, fs.constants.W_OK);
        writable = true;
    } catch {
        writable = false;
    }
    let freeBytes: number | null = null;
    try {
        const stats = await fsp.statfs(probe);
        freeBytes = Number(stats.bavail) * Number(stats.bsize);
        if (!Number.isFinite(freeBytes)) freeBytes = null;
    } catch {
        freeBytes = null;
    }
    return { writable, freeBytes };
}

export async function writeAll(handle: fsp.FileHandle, chunk: Uint8Array): Promise<void> {
    let offset = 0;
    while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) {
            throw new BridgeError('disk_write_failed', 'Short write returned 0 bytes');
        }
        offset += bytesWritten;
    }
}

export async function sha256File(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

// --- URL & Domain Validation ---

function parseSafeHttpsUrl(raw: string): URL | undefined {
    if (typeof raw !== 'string' || !raw.trim()) return undefined;
    try {
        const u = new URL(raw);
        if (u.protocol !== 'https:') return undefined;
        if (u.username || u.password || u.port) return undefined;
        return u;
    } catch {
        return undefined;
    }
}

export function isAllowedMediaUrl(raw: string, platform?: Platform): boolean {
    const u = parseSafeHttpsUrl(raw);
    if (!u) return false;
    const host = u.hostname.toLowerCase();
    const isXhs = host === 'xhscdn.com' || host.endsWith('.xhscdn.com');
    const isDy = host === 'douyinvod.com' || host.endsWith('.douyinvod.com');
    if (platform === 'xhs') return isXhs;
    if (platform === 'dy') return isDy;
    return isXhs || isDy;
}

export function isSplitTrackUrl(raw: string): boolean {
    const u = parseSafeHttpsUrl(raw);
    if (!u) return false;
    return /\.(?:m4s|m4a|mpd|m3u8)$/i.test(u.pathname);
}

export function isSuspectedWatermarkUrl(raw: string, platform: Platform): boolean {
    if (platform !== 'xhs') return false;
    const u = parseSafeHttpsUrl(raw);
    if (!u) return false;
    if (/^\/stream\/\d+\/110\/259\//.test(u.pathname)) return true;
    const wm = u.searchParams.get('watermark') ?? u.searchParams.get('wm');
    if (wm === '1' || wm === 'true') return true;
    return false;
}

export function isSupportedShortLink(raw: string, platform?: Platform): boolean {
    const u = parseSafeHttpsUrl(raw);
    if (!u) return false;
    const host = u.hostname.toLowerCase();
    const isXhsShort = host === 'xhslink.com' || host.endsWith('.xhslink.com');
    const isDyShort = host === 'v.douyin.com';
    if (platform === 'xhs') return isXhsShort;
    if (platform === 'dy') return isDyShort;
    return isXhsShort || isDyShort;
}

export function isAllowedPageUrl(raw: string, platform?: Platform): boolean {
    const u = parseSafeHttpsUrl(raw);
    if (!u) return false;
    const host = u.hostname.toLowerCase();
    const pathname = u.pathname;

    if (!platform || platform === 'xhs') {
        if (host === 'www.xiaohongshu.com') {
            if (/^\/explore\/[A-Za-z0-9_-]{8,64}\/?$/.test(pathname)) return true;
            if (/^\/discovery\/item\/[A-Za-z0-9_-]{8,64}\/?$/.test(pathname)) return true;
            if (/^\/user\/profile\/[A-Za-z0-9_-]{1,64}\/?$/.test(pathname)) return true;
            if (/^\/user\/profile\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{8,64}\/?$/.test(pathname)) return true;
        }
    }
    if (!platform || platform === 'dy') {
        if (host === 'www.douyin.com') {
            if (/^\/video\/\d{10,30}\/?$/.test(pathname)) return true;
            if (/^\/note\/\d{10,30}\/?$/.test(pathname)) return true;
            if (/^\/user\/[A-Za-z0-9_-]{1,128}\/?$/.test(pathname)) return true;
            if (/^\/(?:collection|mix|series)\/[A-Za-z0-9_-]{1,128}\/?$/.test(pathname)) return true;
            if (/^\/mix\/detail\/[A-Za-z0-9_-]{1,128}\/?$/.test(pathname)) return true;
        }
    }
    return false;
}

export function isAllowedShortLinkHop(raw: string, platform: Platform): boolean {
    const u = parseSafeHttpsUrl(raw);
    if (!u) return false;
    const host = u.hostname.toLowerCase();
    if (platform === 'xhs') {
        return host === 'xhslink.com' || host.endsWith('.xhslink.com') || host === 'www.xiaohongshu.com';
    }
    return host === 'v.douyin.com' || host === 'www.douyin.com' || host === 'www.iesdouyin.com';
}

export function extractPageId(raw: string, platform: Platform): string | undefined {
    const u = parseSafeHttpsUrl(raw);
    if (!u) return undefined;
    const host = u.hostname.toLowerCase();
    if (platform === 'xhs' && host === 'www.xiaohongshu.com') {
        const m1 = /^\/(?:explore|discovery\/item)\/([A-Za-z0-9_-]{8,64})\/?$/.exec(u.pathname);
        if (m1) return m1[1];
        const m2 = /^\/user\/profile\/([A-Za-z0-9_-]{8,64})\/?$/.exec(u.pathname);
        if (m2) return m2[1];
        const m3 = /^\/user\/profile\/[A-Za-z0-9_-]{1,64}\/([A-Za-z0-9_-]{8,64})\/?$/.exec(u.pathname);
        if (m3) return m3[1];
    }
    if (platform === 'dy' && (host === 'www.douyin.com' || host === 'www.iesdouyin.com')) {
        const m1 = /^\/(?:video|note|share\/video|share\/note)\/(\d{10,30})\/?$/.exec(u.pathname);
        if (m1) return m1[1];
        const modal = u.searchParams.get('modal_id');
        if (modal && /^\d{10,30}$/.test(modal)) return modal;
    }
    return undefined;
}

export function normalizePlatformPage(raw: string, platform: Platform): string | undefined {
    const u = parseSafeHttpsUrl(raw);
    if (!u) return undefined;
    const host = u.hostname.toLowerCase();
    if (platform === 'dy' && host === 'www.iesdouyin.com') {
        const id = extractPageId(raw, 'dy');
        if (id) return `https://www.douyin.com/video/${id}`;
        return undefined;
    }
    if (isAllowedPageUrl(raw, platform)) {
        u.hash = '';
        return u.href;
    }
    return undefined;
}
