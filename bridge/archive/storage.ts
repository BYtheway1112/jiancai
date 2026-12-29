import { link, lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Entry, Media, Platform, Row } from '../contracts/index.js';
import { sha256File } from './media.js';
import {
    assertAllowedExt,
    assertSafeExistingPath,
    assertValidRelativePath,
    isWithinRoot,
    sanitizeIdForFile,
    sanitizeTitle,
} from './security.js';

const PLATFORM_DIR: Record<Platform, string> = {
    xhs: '小红书',
    dy: '抖音',
};

/**
 * Ensure `root` exists as a non-symlink directory, then step-by-step validate each parent
 * with `lstat` BEFORE calling non-recursive `mkdir`. Never creates any subdir through an escaping symlink.
 */
export async function ensureSafeRoot(root: string): Promise<string> {
    if (!root || root.includes('\0')) {
        throw new Error('invalid_path');
    }
    try {
        const st = await lstat(root);
        if (st.isSymbolicLink()) {
            throw new Error('symlink_forbidden');
        }
        if (!st.isDirectory()) {
            throw new Error('not_a_directory');
        }
    } catch (err: any) {
        if (err && err.code === 'ENOENT') {
            // Walk up to find deepest existing ancestor and verify it is not a symlink
            const abs = path.resolve(root);
            const missing: string[] = [];
            let cur = abs;
            while (true) {
                try {
                    const st = await lstat(cur);
                    if (st.isSymbolicLink()) throw new Error('symlink_forbidden');
                    if (!st.isDirectory()) throw new Error('not_a_directory');
                    break;
                } catch (e: any) {
                    if (e && e.code === 'ENOENT') {
                        const parent = path.dirname(cur);
                        if (parent === cur) throw new Error('invalid_path');
                        missing.unshift(path.basename(cur));
                        cur = parent;
                        continue;
                    }
                    throw e;
                }
            }
            for (const seg of missing) {
                cur = path.join(cur, seg);
                await mkdir(cur);
                const st = await lstat(cur);
                if (st.isSymbolicLink() || !st.isDirectory()) {
                    throw new Error('symlink_forbidden');
                }
            }
        } else {
            throw err;
        }
    }
    return realpath(root);
}

/**
 * Create and return the safe platform video directory under batch root:
 * `<root>/视频/<平台>`
 * Checks every parent component with `lstat` before creating any child directory.
 */
export async function directory(root: string, platform: Platform): Promise<string> {
    const sub = PLATFORM_DIR[platform];
    if (!sub) {
        throw new Error('unsupported');
    }
    const rootReal = await ensureSafeRoot(root);
    let cur = rootReal;
    for (const seg of ['视频', sub]) {
        cur = path.join(cur, seg);
        try {
            const st = await lstat(cur);
            if (st.isSymbolicLink()) {
                throw new Error('symlink_forbidden');
            }
            if (!st.isDirectory()) {
                throw new Error('not_a_directory');
            }
        } catch (err: any) {
            if (err && err.code === 'ENOENT') {
                await mkdir(cur);
                const st = await lstat(cur);
                if (st.isSymbolicLink() || !st.isDirectory()) {
                    throw new Error('symlink_forbidden');
                }
            } else {
                throw err;
            }
        }
        const curReal = await realpath(cur);
        if (!isWithinRoot(rootReal, curReal)) {
            throw new Error('path_escape');
        }
    }
    return realpath(cur);
}

/**
 * Atomically commit a verified `.part` file without overwriting existing files.
 * Consumes `part` and returns the POSIX relative path under `root`.
 */
export async function commit(root: string, part: string, row: Row, media: Media): Promise<string> {
    const { rootReal, targetReal: partReal } = await assertSafeExistingPath(root, part, {
        requireFile: true,
    });
    const destDir = await directory(rootReal, row.platform);
    const safeTitle = sanitizeTitle(row.title);
    const safeExt = assertAllowedExt(media.ext);
    const safeId = sanitizeIdForFile(row.id || row.key);
    const titleIsUsable = Boolean(row.title && row.title.trim() && safeTitle !== '无标题');
    const baseName = titleIsUsable ? safeTitle : `${PLATFORM_DIR[row.platform]}-${safeId}`;

    let committedPath: string | undefined;
    for (let attempt = 1; attempt <= 1000; attempt++) {
        const suffix = attempt === 1 ? '' : `_${attempt}`;
        const fileName = `${baseName}${suffix}.${safeExt}`;
        const candidate = path.join(destDir, fileName);
        try {
            await link(partReal, candidate);
            committedPath = candidate;
            break;
        } catch (err: any) {
            if (err && err.code === 'EEXIST') {
                continue;
            }
            throw err;
        }
    }

    if (!committedPath) {
        throw new Error('name_collision');
    }

    await unlink(partReal);

    const finalReal = await realpath(committedPath);
    if (!isWithinRoot(rootReal, finalReal)) {
        throw new Error('path_escape');
    }

    return path.relative(rootReal, finalReal).split(path.sep).join('/');
}

export async function commitImage(root: string, part: string, row: Row, media: Media, index = 1): Promise<string> {
    const {rootReal, targetReal: partReal} = await assertSafeExistingPath(root, part, {requireFile: true});
    const rootDir = await ensureSafeRoot(rootReal);
    const dir = path.join(rootDir, '图文', PLATFORM_DIR[row.platform], sanitizeTitle(row.title));
    await ensureSafeRoot(dir);
    const ext = assertAllowedExt(media.ext === 'jpeg' ? 'jpg' : media.ext);
    const target = path.join(dir, `image-${String(index).padStart(2, '0')}.${ext}`);
    let final = target;
    for (let attempt = 2; ; attempt += 1) {
        try { await link(partReal, final); break; } catch (err: any) {
            if (err?.code !== 'EEXIST') throw err;
            final = path.join(dir, `image-${String(index).padStart(2, '0')}_${attempt}.${ext}`);
        }
    }
    await unlink(partReal);
    return path.relative(rootDir, await realpath(final)).split(path.sep).join('/');
}

/**
 * Verify that an existing archived entry's file is safely inside `root`,
 * is not a symlink, matches expected byte size, and matches expected SHA-256.
 */
export async function reusable(root: string, entry: Entry): Promise<boolean> {
    if (entry.status !== 'downloaded' && entry.status !== 'reused') {
        return false;
    }
    if (!entry.relativePath || !entry.media) {
        return false;
    }
    if (
        !Number.isFinite(entry.media.bytes) ||
        entry.media.bytes <= 0 ||
        !/^[\da-f]{64}$/i.test(entry.media.sha256)
    ) {
        return false;
    }

    let safeRel: string;
    try {
        safeRel = assertValidRelativePath(entry.relativePath);
    } catch {
        return false;
    }

    try {
        const { targetReal, size } = await assertSafeExistingPath(root, safeRel, {
            requireFile: true,
        });
        if (size !== entry.media.bytes) {
            return false;
        }
        const actualHash = await sha256File(targetReal);
        return actualHash.toLowerCase() === entry.media.sha256.toLowerCase();
    } catch {
        return false;
    }
}
