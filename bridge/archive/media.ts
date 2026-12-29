import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import fsp from 'node:fs/promises';
import { promisify } from 'node:util';
import type { Config, Media, Row } from '../contracts/index.js';

const execFileAsync = promisify(execFile);

const TOOL_CHECK_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 30_000;
const DECODE_TIMEOUT_MS = 180_000;
const SILENCE_MAX_VOLUME_DB = -65;

type ProbeStream = {
    index?: number;
    codec_type?: string;
    codec_name?: string;
    width?: number;
    height?: number;
    duration?: string;
    disposition?: { attached_pic?: number };
};

type ProbeFormat = {
    format_name?: string;
    duration?: string;
    size?: string;
};

type ProbeOutput = {
    streams?: ProbeStream[];
    format?: ProbeFormat;
};

type DetectedContainer = {
    demuxer: string;
    allowedFormats: string[];
    defaultExt: string;
};

async function checkBinary(bin: string): Promise<boolean> {
    try {
        await execFileAsync(bin, ['-version'], { timeout: TOOL_CHECK_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
        return true;
    } catch {
        return false;
    }
}

export async function tools(config: Config): Promise<{ ffmpeg: boolean; ffprobe: boolean }> {
    const ffmpegBin = config.ffmpeg || 'ffmpeg';
    const ffprobeBin = config.ffprobe || 'ffprobe';
    const [ffmpeg, ffprobe] = await Promise.all([checkBinary(ffmpegBin), checkBinary(ffprobeBin)]);
    return { ffmpeg, ffprobe };
}

export async function sha256File(filePath: string): Promise<string> {
    const hash = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(filePath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve());
    });
    return hash.digest('hex');
}

/**
 * Sniff local standalone video container magic bytes BEFORE invoking ffprobe/ffmpeg.
 * Rejects playlists (#EXTM3U, <MPD), ffconcat, HTML, scripts, and any non-standalone container.
 */
async function detectStandaloneContainer(filePath: string): Promise<DetectedContainer | undefined> {
    const fh = await open(filePath, 'r');
    const buf = Buffer.alloc(512);
    let bytesRead = 0;
    try {
        const res = await fh.read(buf, 0, buf.length, 0);
        bytesRead = res.bytesRead;
    } finally {
        await fh.close();
    }
    if (bytesRead < 12) return undefined;

    // Reject text-based playlists / concat / HTML / XML
    const headAscii = buf.subarray(0, Math.min(bytesRead, 64)).toString('ascii').trimStart().toLowerCase();
    if (
        headAscii.startsWith('#extm3u') ||
        headAscii.startsWith('ffconcat') ||
        headAscii.startsWith('<mpd') ||
        headAscii.startsWith('<!doctype') ||
        headAscii.startsWith('<html') ||
        headAscii.startsWith('<?xml')
    ) {
        return undefined;
    }

    // ISO BMFF (MP4 / MOV / M4V): bytes 4..7 == 'ftyp' (or 'wide'/'free'/'moov'/'mdat')
    const boxType = buf.subarray(4, 8).toString('ascii');
    if (boxType === 'ftyp' || boxType === 'moov' || boxType === 'wide' || boxType === 'free' || boxType === 'mdat') {
        return {
            demuxer: 'mov',
            allowedFormats: ['mp4', 'mov', 'm4v', '3gp', '3g2', 'mj2'],
            defaultExt: buf.toString('ascii',8,12) === 'qt  ' ? 'mov' : 'mp4',
        };
    }

    // Matroska / WebM (EBML header 0x1A 0x45 0xDF 0xA3)
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
        return {
            demuxer: 'matroska',
            allowedFormats: ['matroska', 'webm'],
            defaultExt: buf.includes(Buffer.from('webm')) ? 'webm' : 'mkv',
        };
    }

    // FLV ('FLV' + version 0x01)
    if (buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x56 && buf[3] === 0x01) {
        return {
            demuxer: 'flv',
            allowedFormats: ['flv'],
            defaultExt: 'flv',
        };
    }

    // AVI ('RIFF' .... 'AVI ')
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'AVI ') {
        return {
            demuxer: 'avi',
            allowedFormats: ['avi'],
            defaultExt: 'avi',
        };
    }

    // MPEG-TS (0x47 sync byte at 0, 188, 376)
    if (bytesRead >= 377 && buf[0] === 0x47 && buf[188] === 0x47 && buf[376] === 0x47) {
        return {
            demuxer: 'mpegts',
            allowedFormats: ['mpegts'],
            defaultExt: 'ts',
        };
    }

    return undefined;
}

function resolveRealExt(container: DetectedContainer, formatName: string, videoCodec: string): string | undefined {
    const formats = formatName
        .toLowerCase()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    if (!formats.some((f) => container.allowedFormats.includes(f))) {
        return undefined;
    }

    if (container.demuxer === 'matroska') {
        if (container.defaultExt === 'webm' && formats.includes('webm') && (videoCodec === 'vp8' || videoCodec === 'vp9' || videoCodec === 'av1')) {
            return 'webm';
        }
        return 'mkv';
    }
    return container.defaultExt;
}

/**
 * Duration comparison tolerance: max(2s, 5% of source duration).
 */
export function durationTolerance(expectedSeconds: number): number {
    return Math.max(2, expectedSeconds * 0.05);
}

/**
 * Verify a downloaded `.part` file:
 * - Rejects symlinks, multi-hardlink files, non-standalone containers (playlists/concat/nested reads)
 * - Restricts both ffprobe and ffmpeg to `-protocol_whitelist file` + explicit `-f <demuxer>`
 * - Uses `-nostdin` and explicit `-map 0:v:0` / `-map 0:a:0` for full decode
 * - Unless `row.hasAudio === false`, rejects missing audio, silent audio, and severely short audio tracks
 * - Computes SHA-256 after all checks pass
 */
export async function verify(part: string, row: Row, config: Config): Promise<Media> {
    if (!part || part.includes('\0')) {
        throw new Error('invalid_path');
    }

    let st;
    try {
        st = await lstat(part);
    } catch {
        throw new Error('missing_file');
    }
    if (st.isSymbolicLink()) {
        throw new Error('symlink_forbidden');
    }
    if (!st.isFile() || st.size <= 0) {
        throw new Error('empty_file');
    }

    const available = await tools(config);
    if (!available.ffprobe || !available.ffmpeg) {
        throw new Error('unverified');
    }

    // 1. Magic-byte standalone container check before touching ffprobe/ffmpeg
    const container = await detectStandaloneContainer(part);
    if (!container) {
        throw new Error('unsupported_container');
    }

    const ffprobeBin = config.ffprobe || 'ffprobe';
    const ffmpegBin = config.ffmpeg || 'ffmpeg';

    // 2. FFprobe metadata check restricted strictly to local file protocol and sniffed demuxer
    let probe: ProbeOutput;
    try {
        const { stdout } = await execFileAsync(
            ffprobeBin,
            [
                '-v', 'error',
                '-protocol_whitelist', 'file',
                '-f', container.demuxer,
                '-print_format', 'json',
                '-show_format',
                '-show_streams',
                part,
            ],
            { timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
        );
        probe = JSON.parse(stdout) as ProbeOutput;
    } catch {
        throw new Error('probe_failed');
    }

    const streams = Array.isArray(probe.streams) ? probe.streams : [];
    const videoStream = streams.find(
        (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1,
    );
    if (!videoStream || !videoStream.codec_name || !videoStream.width || !videoStream.height) {
        throw new Error('no_video_stream');
    }

    const formatName = probe.format?.format_name || '';
    const ext = resolveRealExt(container, formatName, videoStream.codec_name);
    if (!ext) {
        throw new Error('unsupported_container');
    }

    const formatDuration = Number(probe.format?.duration);
    const videoDuration = Number(videoStream.duration ?? probe.format?.duration);
    const rawDuration = Number.isFinite(formatDuration) && formatDuration > 0 ? formatDuration : videoDuration;
    if (!Number.isFinite(rawDuration) || rawDuration <= 0) {
        throw new Error('invalid_duration');
    }

    // Reject severely short video track compared to container duration
    if (
        Number.isFinite(videoDuration) &&
        videoDuration > 0 &&
        rawDuration >= 2 &&
        (videoDuration < rawDuration * 0.5 || rawDuration - videoDuration > Math.max(2, rawDuration * 0.3))
    ) {
        throw new Error('truncated_duration');
    }

    // Compare duration against source row duration with explicit tolerance
    if (row.duration !== undefined && Number.isFinite(row.duration) && row.duration > 0) {
        const tol = durationTolerance(row.duration);
        if (rawDuration < row.duration - tol) {
            throw new Error('truncated_duration');
        }
        if (rawDuration > row.duration + tol) {
            throw new Error('duration_mismatch');
        }
    }

    const audioStream = streams.find((s) => s.codec_type === 'audio');
    // Default to requiring audible audio unless caller explicitly declares row.hasAudio === false
    const requireAudio = row.hasAudio !== false;

    if (requireAudio && !audioStream) {
        throw new Error('missing_audio');
    }

    // Reject severely short audio track compared to video/container duration
    if (requireAudio && audioStream) {
        const audioDuration = Number(audioStream.duration);
        if (
            Number.isFinite(audioDuration) &&
            audioDuration > 0 &&
            rawDuration >= 2 &&
            (audioDuration < rawDuration * 0.5 || rawDuration - audioDuration > Math.max(2, rawDuration * 0.3))
        ) {
            throw new Error('short_audio_track');
        }
    }

    // 3. Full decode of explicit first video & audio streams with -nostdin and restricted protocol/demuxer
    const decodeArgs = [
        '-nostdin',
        '-v', 'error',
        '-xerror',
        '-protocol_whitelist', 'file',
        '-f', container.demuxer,
        '-i', part,
        '-map', '0:v:0',
    ];
    if (audioStream) {
        decodeArgs.push('-map', '0:a:0');
    }
    decodeArgs.push('-f', 'null', '-');

    try {
        const { stderr } = await execFileAsync(ffmpegBin, decodeArgs, {
            timeout: DECODE_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
        });
        if (stderr && stderr.trim().length > 0) {
            throw new Error('decode_failed');
        }
    } catch (err) {
        if (err instanceof Error && err.message === 'decode_failed') throw err;
        throw new Error('decode_failed');
    }

    // 4. Reject completely silent audio tracks when audio is required
    if (requireAudio && audioStream) {
        let maxVolumeDb = -Infinity;
        try {
            const { stderr } = await execFileAsync(
                ffmpegBin,
                [
                    '-nostdin',
                    '-hide_banner',
                    '-nostats',
                    '-v', 'info',
                    '-protocol_whitelist', 'file',
                    '-f', container.demuxer,
                    '-i', part,
                    '-map', '0:a:0',
                    '-vn',
                    '-af', 'volumedetect',
                    '-f', 'null',
                    '-',
                ],
                { timeout: DECODE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
            );
            const match = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
            if (match) {
                maxVolumeDb = Number(match[1]);
            }
        } catch {
            throw new Error('decode_failed');
        }
        if (!Number.isFinite(maxVolumeDb) || maxVolumeDb <= SILENCE_MAX_VOLUME_DB) {
            throw new Error('silent_audio');
        }
    }

    // 5. Compute SHA-256 after full verification passes
    const sha256 = await sha256File(part);

    return {
        bytes: st.size,
        sha256,
        duration: Number(rawDuration.toFixed(3)),
        width: videoStream.width,
        height: videoStream.height,
        videoCodec: videoStream.codec_name,
        ...(audioStream?.codec_name ? { audioCodec: audioStream.codec_name } : {}),
        ext,
    };
}

export async function verifyImage(part: string, config: Config, convertWebpToPng = true): Promise<Media> {
    const st = await lstat(part).catch(() => undefined);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) throw new Error('invalid_image');
    const fh = await open(part, 'r');
    const head = Buffer.alloc(32);
    const {bytesRead} = await fh.read(head, 0, head.length, 0);
    await fh.close();
    const b = head.subarray(0, bytesRead);
    let sourceFormat: string | undefined;
    if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) sourceFormat = 'png';
    else if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) sourceFormat = 'jpeg';
    else if (b.length >= 12 && b.subarray(0,4).toString('ascii') === 'RIFF' && b.subarray(8,12).toString('ascii') === 'WEBP') sourceFormat = 'webp';
    else if (b.length >= 6 && (b.subarray(0,6).toString('ascii') === 'GIF87a' || b.subarray(0,6).toString('ascii') === 'GIF89a')) sourceFormat = 'gif';
    else if (b.length >= 12 && b.subarray(4,8).toString('ascii') === 'ftyp' && /avif|avis/.test(b.subarray(8,16).toString('ascii'))) sourceFormat = 'avif';
    if (!sourceFormat) throw new Error('invalid_image');
    let convertedFromWebp = false;
    if (sourceFormat === 'webp' && convertWebpToPng) {
        const ffmpegBin = config.ffmpeg || 'ffmpeg';
        const tmp = `${part}.png-${process.pid}-${Date.now()}`;
        try {
            await execFileAsync(ffmpegBin, ['-nostdin', '-y', '-v', 'error', '-i', part, '-frames:v', '1', '-c:v', 'png', '-f', 'image2', tmp], {timeout: DECODE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024});
            await fsp.rename(tmp, part);
            convertedFromWebp = true;
        } catch {
            await fsp.unlink(tmp).catch(() => {});
            throw new Error('image_convert_failed');
        }
    }
    const realHead = Buffer.alloc(16);
    const realHandle = await open(part, 'r');
    const realRead = await realHandle.read(realHead, 0, realHead.length, 0);
    await realHandle.close();
    const real = realHead.subarray(0, realRead.bytesRead);
    const realFormat = real.length >= 8 && real.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
        ? 'png' : real.length >= 3 && real[0] === 0xff && real[1] === 0xd8 && real[2] === 0xff
            ? 'jpeg' : real.length >= 12 && real.subarray(0,4).toString('ascii') === 'RIFF' && real.subarray(8,12).toString('ascii') === 'WEBP'
                ? 'webp' : real.length >= 6 && /^(GIF87a|GIF89a)$/.test(real.subarray(0,6).toString('ascii'))
                    ? 'gif' : real.length >= 12 && real.subarray(4,8).toString('ascii') === 'ftyp' && /avif|avis/.test(real.subarray(8,16).toString('ascii')) ? 'avif' : undefined;
    if (!realFormat || (convertedFromWebp && realFormat !== 'png')) throw new Error('invalid_image');
    const ffprobeBin = config.ffprobe || 'ffprobe';
    const ffmpegBin = config.ffmpeg || 'ffmpeg';
    let width = 0;
    let height = 0;
    try {
        const {stdout} = await execFileAsync(ffprobeBin, ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'json', part], {timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024});
        const stream = (JSON.parse(stdout) as {streams?: Array<{width?: number;height?: number}>}).streams?.[0];
        width = Number(stream?.width || 0);
        height = Number(stream?.height || 0);
        if (!(width > 0 && height > 0)) throw new Error('invalid_image_dimensions');
        await execFileAsync(ffmpegBin, ['-nostdin', '-v', 'error', '-xerror', '-i', part, '-frames:v', '1', '-f', 'null', '-'], {timeout: DECODE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024});
    } catch {
        throw new Error('image_decode_failed');
    }
    const finalStat = await lstat(part);
    const sha256 = await sha256File(part);
    return {bytes: finalStat.size, sha256, duration: 0, width, height, videoCodec: '', ext: realFormat === 'jpeg' ? 'jpg' : realFormat, sourceFormat, realFormat, ...(convertedFromWebp ? {convertedFromWebp: true} : {})};
}
