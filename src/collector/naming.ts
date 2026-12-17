import type { Conflict, NameContext, Naming } from './download-types';

export const DEFAULT_TEMPLATE = '{title}_{index}';
export const DEFAULT_PREFIX = '素材';
export const DEFAULT_NAMING: Naming = {
    template: DEFAULT_TEMPLATE,
    prefix: DEFAULT_PREFIX,
    conflict: 'rename',
};

export const MAX_STEM_BYTES = 180;
export const MAX_FILENAME_BYTES = 240;

const MAX_RENAME_ATTEMPTS = 10_000;

const IMAGE_EXT_RE = /(?:\.(?:jpe?g|png|webp|gif|bmp|avif|heic|heif|tiff?|svg|ico|jfif))+$/i;
const ILLEGAL_CHARS_RE = /[<>:"/\\|?*]+/g;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;
const TOKEN_RE = /\{(title|author|id|index|date|time|seq|prefix|platform)\}/g;
const TRAILING_COUNTER_RE = /([_-]\d{2,6}| \(\d+\))$/;

type TokenName = 'title' | 'author' | 'id' | 'index' | 'date' | 'time' | 'seq' | 'prefix' | 'platform';

interface TemplatePart {
    kind: 'literal' | 'token';
    token?: TokenName;
    value: string;
    emptyToken?: boolean;
}

const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : undefined;

function codePointUtf8Bytes(cp: number): number {
    if (cp <= 0x7f) return 1;
    if (cp <= 0x7ff) return 2;
    if (cp <= 0xffff) return 3;
    return 4;
}

export function utf8ByteLength(value: string): number {
    let bytes = 0;
    for (const ch of value) {
        bytes += codePointUtf8Bytes(ch.codePointAt(0)!);
    }
    return bytes;
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
    if (maxBytes <= 0 || !value) return '';
    if (utf8ByteLength(value) <= maxBytes) return value;

    let out = '';
    let used = 0;
    const segments = graphemeSegmenter
        ? Array.from(graphemeSegmenter.segment(value), s => s.segment)
        : Array.from(value);

    for (const seg of segments) {
        const segBytes = utf8ByteLength(seg);
        if (used + segBytes > maxBytes) break;
        out += seg;
        used += segBytes;
    }
    return out;
}

function stripImageExtension(value: string): string {
    return value.trim().replace(IMAGE_EXT_RE, '');
}

function sanitizeFragment(raw: string, stripExt: boolean): string {
    if (!raw) return '';
    let text = String(raw).normalize('NFC').replace(CONTROL_AND_BIDI_RE, '');
    if (stripExt) text = stripImageExtension(text);

    // Neutralize path traversal segments before replacing interior illegal characters.
    text = text.replace(/(?:^|[\\/])\.{2,}(?=[\\/]|$)/g, ' ');
    text = text.replace(/^[<>:"/\\|?*\s.]+|[<>:"/\\|?*\s.]+$/g, '');
    text = text.replace(ILLEGAL_CHARS_RE, '_');
    text = text.replace(/\.{2,}/g, '.');
    text = text.replace(/\s+/g, ' ');
    text = text.replace(/_+/g, '_');
    text = text.replace(/^[.\s]+|[.\s]+$/g, '');
    return text;
}

function finalizeStemText(raw: string, maxBytes: number): string {
    let text = raw
        .replace(/^[.\s]+/, '')
        .replace(/[.\s]+$/, '')
        .replace(/^_+(?=\.)/, '');

    // Ensure no leading dot remains after stripping underscores before dots.
    text = text.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');

    if (!text) return DEFAULT_PREFIX;

    const head = text.split('.')[0];
    if (WINDOWS_RESERVED_RE.test(head)) {
        text = `_${text}`;
    }

    if (utf8ByteLength(text) > maxBytes) {
        const counterMatch = text.match(TRAILING_COUNTER_RE);
        if (counterMatch && utf8ByteLength(counterMatch[0]) < maxBytes) {
            const suffix = counterMatch[0];
            const prefixPart = text.slice(0, text.length - suffix.length);
            const budget = maxBytes - utf8ByteLength(suffix);
            const cutPrefix = truncateUtf8Bytes(prefixPart, budget).replace(/[.\s]+$/, '');
            text = `${cutPrefix}${suffix}`;
        } else {
            text = truncateUtf8Bytes(text, maxBytes);
        }
        text = text.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
        if (!text) return DEFAULT_PREFIX;
        if (WINDOWS_RESERVED_RE.test(text.split('.')[0])) {
            const prefixBudget = Math.max(1, maxBytes - 1);
            text = `_${truncateUtf8Bytes(text, prefixBudget)}`.replace(/[.\s]+$/, '');
        }
    }

    return text || DEFAULT_PREFIX;
}

export function safeStem(input: string): string {
    const cleaned = sanitizeFragment(typeof input === 'string' ? input : '', true);
    return finalizeStemText(cleaned, MAX_STEM_BYTES);
}

function formatIndex(index: number): string {
    const n = Number.isFinite(index) && index >= 0 ? Math.floor(index) : 0;
    return String(n + 1).padStart(3, '0');
}

function formatSequence(sequence: number): string {
    const n = Number.isFinite(sequence) && sequence >= 1 ? Math.floor(sequence) : 1;
    return String(n).padStart(4, '0');
}

function formatLocalDateTime(epochMs: number): { date: string; time: string } {
    const d = new Date(Number.isFinite(epochMs) ? epochMs : 0);
    const yyyy = String(d.getFullYear()).padStart(4, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return {
        date: `${yyyy}${mm}${dd}`,
        time: `${hh}${mi}${ss}`,
    };
}

function sanitizeLiteral(raw: string): string {
    let text = raw.normalize('NFC').replace(CONTROL_AND_BIDI_RE, '');
    text = text.replace(/(?:^|[\\/])\.{2,}(?=[\\/]|$)/g, ' ');
    text = text.replace(ILLEGAL_CHARS_RE, '_');
    text = text.replace(/\.{2,}/g, '.');
    text = text.replace(/\s+/g, ' ');
    return text;
}

function parseTemplate(template: string, values: Record<TokenName, string>): TemplatePart[] {
    const parts: TemplatePart[] = [];
    let lastIndex = 0;
    TOKEN_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = TOKEN_RE.exec(template)) !== null) {
        if (match.index > lastIndex) {
            parts.push({
                kind: 'literal',
                value: sanitizeLiteral(template.slice(lastIndex, match.index)),
            });
        }
        const token = match[1] as TokenName;
        const value = values[token];
        parts.push({
            kind: 'token',
            token,
            value,
            emptyToken: value.length === 0,
        });
        lastIndex = match.index + match[0].length;
    }

    if (lastIndex < template.length) {
        parts.push({
            kind: 'literal',
            value: sanitizeLiteral(template.slice(lastIndex)),
        });
    }

    return parts;
}

function cleanEmptyTokenSeparators(parts: TemplatePart[]): TemplatePart[] {
    const out = parts.map(p => ({ ...p }));
    for (let i = 0; i < out.length; i += 1) {
        if (!out[i].emptyToken) continue;
        const prev = i > 0 ? out[i - 1] : undefined;
        const next = i + 1 < out.length ? out[i + 1] : undefined;
        if (prev?.kind === 'literal' && /[_ -]+$/.test(prev.value)) {
            prev.value = prev.value.replace(/[_ -]+$/, '');
        } else if (next?.kind === 'literal' && /^[_ -]+/.test(next.value)) {
            next.value = next.value.replace(/^[_ -]+/, '');
        }
    }
    return out.filter(p => p.value.length > 0);
}

function shrinkPartsToBudget(parts: TemplatePart[], indices: number[], maxBytes: number): void {
    const totalBytes = () => parts.reduce((sum, p) => sum + utf8ByteLength(p.value), 0);
    if (totalBytes() <= maxBytes || indices.length === 0) return;

    const fixedBytes = parts.reduce(
        (sum, p, i) => (indices.includes(i) ? sum : sum + utf8ByteLength(p.value)),
        0,
    );
    const available = Math.max(0, maxBytes - fixedBytes);

    // Water-filling allocation across selected indices so shorter parts keep their full value.
    const sizes = indices.map(i => ({ idx: i, bytes: utf8ByteLength(parts[i].value) }));
    sizes.sort((a, b) => a.bytes - b.bytes);

    let remainingBudget = available;
    let remainingCount = sizes.length;
    for (const item of sizes) {
        const share = Math.floor(remainingBudget / remainingCount);
        const target = Math.min(item.bytes, share);
        if (target < item.bytes) {
            parts[item.idx].value = truncateUtf8Bytes(parts[item.idx].value, target).replace(/[.\s]+$/, '');
        }
        remainingBudget -= utf8ByteLength(parts[item.idx].value);
        remainingCount -= 1;
    }
}

export function renderName(naming: Naming, ctx: NameContext): string {
    const template = typeof naming?.template === 'string' && naming.template.trim()
        ? naming.template.trim()
        : DEFAULT_TEMPLATE;

    const safeId = sanitizeFragment(ctx.id || '', false).replace(/^[.\s]+|[.\s]+$/g, '');
    const safeTitleRaw = sanitizeFragment(ctx.title || '', true).replace(/^[.\s]+|[.\s]+$/g, '');
    const safeTitle = safeTitleRaw || safeId;
    const safeAuthor = sanitizeFragment(ctx.author || '', false).replace(/^[.\s]+|[.\s]+$/g, '');
    const safePrefixRaw = sanitizeFragment(naming?.prefix || '', false).replace(/^[.\s]+|[.\s]+$/g, '');
    const safePrefix = safePrefixRaw || DEFAULT_PREFIX;
    const safePlatform = sanitizeFragment(ctx.platform || '', false).replace(/^[.\s]+|[.\s]+$/g, '');
    const { date, time } = formatLocalDateTime(ctx.time);

    const tokenValues: Record<TokenName, string> = {
        title: safeTitle,
        author: safeAuthor,
        id: safeId,
        index: formatIndex(ctx.index),
        date,
        time,
        seq: formatSequence(ctx.sequence),
        prefix: safePrefix,
        platform: safePlatform,
    };

    const parts = cleanEmptyTokenSeparators(parseTemplate(template, tokenValues));

    // Reserve 1 byte in case a leading '_' is needed for Windows reserved name escaping.
    const rawPreview = parts.map(p => p.value).join('').replace(/^[.\s]+/, '');
    const needsReservedEscape = WINDOWS_RESERVED_RE.test(rawPreview.split('.')[0]);
    const budget = needsReservedEscape ? MAX_STEM_BYTES - 1 : MAX_STEM_BYTES;

    // Tier 1: shrink long descriptive fields ({title}, {author}) first, preserving counters.
    const tier1 = parts
        .map((p, i) => (p.kind === 'token' && (p.token === 'title' || p.token === 'author') ? i : -1))
        .filter(i => i >= 0);
    shrinkPartsToBudget(parts, tier1, budget);

    // Tier 2: if still over budget, shrink non-counter fields ({prefix}, {id}, literals, {platform}, {date}, {time}).
    const tier2 = parts
        .map((p, i) => (p.kind === 'literal' || (p.kind === 'token' && p.token !== 'index' && p.token !== 'seq') ? i : -1))
        .filter(i => i >= 0);
    shrinkPartsToBudget(parts, tier2, budget);

    const joined = parts.map(p => p.value).join('').replace(/\.{2,}/g, '.');
    return finalizeStemText(joined, MAX_STEM_BYTES);
}

function fitStemWithSuffix(cleanStem: string, suffix: string, ext: 'jpg' | 'png'): string {
    const reservedBytes = utf8ByteLength(`${suffix}.${ext}`);
    const maxPrefixBytes = Math.max(1, MAX_FILENAME_BYTES - reservedBytes);
    const trimmed = truncateUtf8Bytes(cleanStem, maxPrefixBytes).replace(/[.\s]+$/, '');
    return trimmed || DEFAULT_PREFIX;
}

export async function resolveFilename(
    stem: string,
    ext: 'jpg' | 'png',
    conflict: Conflict,
    exists: (name: string) => Promise<boolean>,
): Promise<{ state: 'save' | 'skip' | 'conflict'; name: string }> {
    if (ext !== 'jpg' && ext !== 'png') {
        throw new Error('只允许保存 JPG 或 PNG 图片');
    }

    const cleanStem = safeStem(stem);
    const baseStem = fitStemWithSuffix(cleanStem, '', ext);
    const baseName = `${baseStem}.${ext}`;

    if (!(await exists(baseName))) {
        return { state: 'save', name: baseName };
    }

    if (conflict === 'skip') {
        return { state: 'skip', name: baseName };
    }

    if (conflict === 'ask') {
        return { state: 'conflict', name: baseName };
    }

    for (let n = 1; n <= MAX_RENAME_ATTEMPTS; n += 1) {
        const suffix = ` (${n})`;
        const candidateStem = fitStemWithSuffix(cleanStem, suffix, ext);
        const candidate = `${candidateStem}${suffix}.${ext}`;
        if (!(await exists(candidate))) {
            return { state: 'save', name: candidate };
        }
    }

    throw new Error('重名文件过多，无法生成可用文件名');
}
