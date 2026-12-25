import { readFile } from 'node:fs/promises';
import * as XLSX from 'xlsx';
import type { Platform, Row } from '../contracts/index.js';
import {
    extractUrlFromText,
    isValidPlatformId,
    makeWorkKey,
    parsePlatformPageUrl,
    validateDirectMediaUrl,
} from './url.js';

type ColumnRole = 'id' | 'page' | 'title' | 'desc' | 'author' | 'duration' | 'direct' | 'type';

const EXACT_VIDEO_SHEETS: Record<string, Platform> = {
    '小红书视频': 'xhs',
    '抖音视频': 'dy',
};

const HEADER_MAP: Record<string, { role: ColumnRole; platform?: Platform }> = {
    // Xiaohongshu headers (from src/collector/model.ts)
    '笔记id': { role: 'id', platform: 'xhs' },
    '笔记链接': { role: 'page', platform: 'xhs' },
    '博主昵称': { role: 'author', platform: 'xhs' },
    '笔记类型': { role: 'type', platform: 'xhs' },
    '笔记标题': { role: 'title', platform: 'xhs' },
    '笔记内容': { role: 'desc', platform: 'xhs' },
    '笔记视频时长': { role: 'duration', platform: 'xhs' },
    '笔记视频链接': { role: 'direct', platform: 'xhs' },

    // Douyin headers (from src/collector/model.ts)
    '视频id': { role: 'id', platform: 'dy' },
    '视频链接': { role: 'page', platform: 'dy' },
    '达人昵称': { role: 'author', platform: 'dy' },
    '视频类型': { role: 'type', platform: 'dy' },
    '视频描述': { role: 'title', platform: 'dy' },
    '视频时长': { role: 'duration', platform: 'dy' },
    '视频文件链接': { role: 'direct', platform: 'dy' },

    // Generic / legacy header aliases
    '作品id': { role: 'id' },
    'id': { role: 'id' },
    '原作品链接': { role: 'page' },
    '作品链接': { role: 'page' },
    '链接': { role: 'page' },
    '标题': { role: 'title' },
    '标题/描述': { role: 'title' },
    '视频标题': { role: 'title' },
    '作者': { role: 'author' },
    '昵称': { role: 'author' },
    '时长': { role: 'duration' },
    '视频直链': { role: 'direct' },
    '类型': { role: 'type' },
};

function normalizeHeader(value: unknown): string {
    return String(value ?? '').trim().toLowerCase().replace(/\s+/g, '');
}

function cellText(cell: XLSX.CellObject | undefined): string {
    if (!cell) return '';
    if (typeof cell.v === 'string') return cell.v.trim();
    if (typeof cell.w === 'string' && cell.w.trim()) return cell.w.trim();
    if (cell.v !== undefined && cell.v !== null) return String(cell.v).trim();
    return '';
}

function cellHyperlink(cell: XLSX.CellObject | undefined): string | undefined {
    const target = cell?.l?.Target;
    if (typeof target === 'string' && target.trim()) {
        return target.trim();
    }
    return undefined;
}

/**
 * Parse duration from Excel cell:
 * Supports "M:SS", "H:MM:SS", numeric seconds, "45s"/"45秒", or Excel formatted time string.
 */
export function parseDurationSeconds(cell: XLSX.CellObject | undefined): number | undefined {
    if (!cell) return undefined;
    const rawStr = typeof cell.w === 'string' && cell.w.trim() ? cell.w.trim() : cellText(cell);

    const hms = rawStr.match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/);
    if (hms) {
        if (hms[3] !== undefined) {
            return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
        }
        return Number(hms[1]) * 60 + Number(hms[2]);
    }

    const cn = rawStr.match(/^(?:(\d+)\s*分\s*)?(\d+(?:\.\d+)?)\s*(?:秒|s)?$/i);
    if (cn && (rawStr.includes('分') || rawStr.includes('秒') || /s$/i.test(rawStr))) {
        return (cn[1] ? Number(cn[1]) * 60 : 0) + Number(cn[2]);
    }

    if (typeof cell.v === 'number' && Number.isFinite(cell.v) && cell.v > 0) {
        if (cell.v < 1 && typeof cell.z === 'string' && /[hmst]/i.test(cell.z)) {
            return Math.round(cell.v * 86400);
        }
        return cell.v;
    }

    const plainNum = Number(rawStr);
    if (rawStr && Number.isFinite(plainNum) && plainNum > 0) {
        return plainNum;
    }

    return undefined;
}

function isRoundedNumericId(cell: XLSX.CellObject | undefined, rawId: string): boolean {
    if (!cell) return false;
    if (cell.t === 'n') {
        const v = Number(cell.v);
        if (!Number.isFinite(v)) return true;
        return Math.abs(v) > Number.MAX_SAFE_INTEGER || String(Math.trunc(v)).length >= 16;
    }
    if (/^\d+(?:\.\d+)?e\+\d+$/i.test(rawId)) {
        return true;
    }
    return false;
}

function matchesRoundedId(cell: XLSX.CellObject | undefined, rawId: string, urlId: string): boolean {
    if (!/^\d+$/.test(urlId)) return false;
    const urlNum = Number(urlId);
    if (!Number.isFinite(urlNum)) return false;

    const cellNum = cell?.t === 'n' ? Number(cell.v) : Number(rawId);
    if (!Number.isFinite(cellNum)) return false;

    if (cellNum === urlNum) return true;
    const relDiff = Math.abs(cellNum - urlNum) / Math.max(1, Math.abs(urlNum));
    return relDiff <= 1e-14;
}

function resolveCellUrl(cell: XLSX.CellObject | undefined): string | undefined {
    const link = cellHyperlink(cell);
    if (link) {
        return extractUrlFromText(link) ?? link;
    }
    const text = cellText(cell);
    if (!text) return undefined;
    return extractUrlFromText(text);
}

/**
 * Read video rows from an Excel workbook (read-only).
 * ONLY reads exact sheets "小红书视频" and "抖音视频"; ignores all other sheets even with identical headers.
 * Rejects video sheets missing relevant headers, platform-mismatched links, and modal_id conflicts.
 * Never scans unrelated columns (attachments/titles) to substitute for the original work link.
 * On ID conflict, preserves reliable table ID for reporting and omits page/direct so no fetch is possible.
 */
export async function readRows(
    input: string,
    selection?: { sheets?: string[]; rows?: number[] },
): Promise<Row[]> {
    const buf = await readFile(input);
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false });
    const rowFilter = selection?.rows?.length ? new Set(selection.rows) : undefined;
    const sheetFilter = selection?.sheets?.length ? new Set(selection.sheets) : undefined;

    const results: Row[] = [];

    for (const sheetName of wb.SheetNames) {
        if (sheetFilter && !sheetFilter.has(sheetName)) continue;

        // Strictly allow ONLY exact sheet names "小红书视频" and "抖音视频"
        const platform = EXACT_VIDEO_SHEETS[sheetName];
        if (!Object.hasOwn(EXACT_VIDEO_SHEETS, sheetName)) continue;

        const ws = wb.Sheets[sheetName];
        if (!ws || !ws['!ref']) {
            throw new Error('invalid_headers');
        }

        const range = XLSX.utils.decode_range(ws['!ref']);
        const cols = new Map<ColumnRole, number>();
        const headerRowIdx = range.s.r;

        for (let c = range.s.c; c <= range.e.c; c++) {
            const addr = XLSX.utils.encode_cell({ r: headerRowIdx, c });
            const h = normalizeHeader(cellText(ws[addr]));
            const mapped = HEADER_MAP[h];
            if (!Object.hasOwn(HEADER_MAP, h)) continue;
            // Ignore headers explicitly belonging to the opposite platform
            if (mapped.platform && mapped.platform !== platform) continue;
            if (!cols.has(mapped.role)) {
                cols.set(mapped.role, c);
            }
        }

        // Reject "小红书视频" / "抖音视频" sheets that have no relevant source/ID headers
        if (!cols.has('page') && !cols.has('direct') && !cols.has('id')) {
            throw new Error('invalid_headers');
        }

        for (let r = headerRowIdx + 1; r <= range.e.r; r++) {
            const excelRow = r + 1;
            if (rowFilter && !rowFilter.has(excelRow)) continue;

            const getCell = (role: ColumnRole): XLSX.CellObject | undefined => {
                const c = cols.get(role);
                if (c === undefined) return undefined;
                return ws[XLSX.utils.encode_cell({ r, c })];
            };

            let hasAnyContent = false;
            for (let c = range.s.c; c <= range.e.c; c++) {
                const cell = ws[XLSX.utils.encode_cell({ r, c })];
                if (cellText(cell) || cellHyperlink(cell)) {
                    hasAnyContent = true;
                    break;
                }
            }
            if (!hasAnyContent) continue;

            // Exclude non-video rows (图文 / 图集 / 音频)
            const typeVal = cellText(getCell('type'));
            if (typeVal && /图文|图集|音频|图片/.test(typeVal)) {
                continue;
            }

            const idCell = getCell('id');
            const pageCell = getCell('page');
            const directCell = getCell('direct');
            const titleCell = getCell('title');
            const descCell = getCell('desc');
            const authorCell = getCell('author');
            const durationCell = getCell('duration');

            // Read ONLY from dedicated page & direct columns (never scan title/attachment columns)
            const rawPageUrl = resolveCellUrl(pageCell);
            const parsedPage = rawPageUrl ? parsePlatformPageUrl(rawPageUrl) : undefined;

            const rawDirectUrl = resolveCellUrl(directCell);
            const validatedDirect = rawDirectUrl ? validateDirectMediaUrl(rawDirectUrl) : undefined;

            const rawIdText = cellText(idCell);
            const rounded = isRoundedNumericId(idCell, rawIdText);
            const reliableTableId = !rounded && rawIdText && isValidPlatformId(platform, rawIdText) ? rawIdText : undefined;

            let id: string | undefined;
            let error: string | undefined;
            let page: string | undefined;
            let direct: string | undefined;

            // Check page URL validity, platform match, and modal_id conflict
            if (rawPageUrl) {
                if (!parsedPage) {
                    error = 'unsupported';
                } else if (parsedPage.platform !== platform) {
                    error = 'platform_mismatch';
                } else if (parsedPage.conflict === 'id_conflict') {
                    error = 'id_conflict';
                } else {
                    page = parsedPage.page;
                }
            }

            // Check direct URL validity & platform match
            if (rawDirectUrl) {
                if (validatedDirect && validatedDirect.platform !== platform) {
                    if (!error) error = 'platform_mismatch';
                } else if (validatedDirect && validatedDirect.platform === platform) {
                    direct = validatedDirect.url;
                }
            }

            const urlId = !error && parsedPage && parsedPage.platform === platform ? parsedPage.id : undefined;

            if (error === 'id_conflict') {
                // On modal_id conflict: keep reliable table ID for reporting, never allow fetching
                id = reliableTableId;
                page = undefined;
                direct = undefined;
            } else if (error === 'platform_mismatch') {
                // On platform mismatch: keep reliable table ID for reporting, never allow fetching
                id = reliableTableId;
                page = undefined;
                direct = undefined;
            } else if (rawIdText && urlId) {
                if (rawIdText === urlId) {
                    id = urlId;
                } else if (rounded) {
                    if (matchesRoundedId(idCell, rawIdText, urlId)) {
                        id = urlId;
                    } else {
                        error = 'id_conflict';
                        id = reliableTableId;
                        page = undefined;
                        direct = undefined;
                    }
                } else {
                    // Reliable table ID disagrees with URL ID -> preserve reliable table ID for report, disallow fetch
                    error = 'id_conflict';
                    id = reliableTableId;
                    page = undefined;
                    direct = undefined;
                }
            } else if (urlId) {
                id = urlId;
            } else if (reliableTableId) {
                id = reliableTableId;
            }

            if (!error && !page && !direct && !id) {
                error = 'need_source';
            }

            const key = !error && id ? makeWorkKey(platform, id) : `${sheetName}:${excelRow}`;
            const title = cellText(titleCell) || cellText(descCell) || '';
            const author = cellText(authorCell) || '';
            const duration = parseDurationSeconds(durationCell);

            results.push({
                platform,
                sheet: sheetName,
                row: excelRow,
                ...(id ? { id } : {}),
                key,
                title,
                author,
                ...(page ? { page } : {}),
                ...(direct ? { direct } : {}),
                ...(duration !== undefined ? { duration } : {}),
                ...(error ? { error } : {}),
            });
        }
    }

    return results;
}
