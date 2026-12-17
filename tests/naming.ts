import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NameContext, Naming } from '../src/collector/download-types.ts';
import {
    DEFAULT_NAMING,
    DEFAULT_PREFIX,
    DEFAULT_TEMPLATE,
    MAX_FILENAME_BYTES,
    MAX_STEM_BYTES,
    renderName,
    resolveFilename,
    safeStem,
    utf8ByteLength,
} from '../src/collector/naming.ts';

const encoder = new TextEncoder();

function baseCtx(overrides: Partial<NameContext> = {}): NameContext {
    return {
        title: '中秋鱼灯',
        author: 'BY',
        id: 'note123',
        platform: 'xhs',
        index: 0,
        time: new Date(2026, 11, 17, 9, 5, 3).getTime(),
        sequence: 1,
        ...overrides,
    };
}

test('default naming uses title_index and 素材 prefix', () => {
    assert.equal(DEFAULT_TEMPLATE, '{title}_{index}');
    assert.equal(DEFAULT_PREFIX, '素材');
    assert.deepEqual(DEFAULT_NAMING, {
        template: '{title}_{index}',
        prefix: '素材',
        conflict: 'rename',
    });

    assert.equal(renderName(DEFAULT_NAMING, baseCtx()), '中秋鱼灯_001');
    assert.equal(renderName({ template: '   ', prefix: '', conflict: 'rename' }, baseCtx({ index: 6 })), '中秋鱼灯_007');
});

test('renderName expands all 9 supported tokens with local time and padded counters', () => {
    const naming: Naming = {
        template: '{prefix}_{platform}_{author}_{title}_{id}_{date}_{time}_{seq}_{index}',
        prefix: '参考',
        conflict: 'rename',
    };
    const ctx = baseCtx({
        platform: 'dy',
        author: '作者甲',
        title: '海边日落',
        id: 'aweme99',
        time: new Date(2026, 0, 5, 21, 8, 9).getTime(),
        sequence: 42,
        index: 9,
    });
    assert.equal(
        renderName(naming, ctx),
        '参考_dy_作者甲_海边日落_aweme99_20260105_210809_0042_010',
    );
});

test('renderName handles index and sequence edge values cleanly', () => {
    const naming: Naming = { template: '{index}_{seq}', prefix: '', conflict: 'rename' };
    assert.equal(renderName(naming, baseCtx({ index: 0, sequence: 1 })), '001_0001');
    assert.equal(renderName(naming, baseCtx({ index: 999, sequence: 10000 })), '1000_10000');
    assert.equal(renderName(naming, baseCtx({ index: -5, sequence: 0 })), '001_0001');
    assert.equal(renderName(naming, baseCtx({ index: Number.NaN, sequence: Number.NaN })), '001_0001');
});

test('renderName applies fallbacks for title and prefix and cleans empty author separators', () => {
    const naming: Naming = { template: '{prefix}_{author}_{title}_{index}', prefix: '   ', conflict: 'rename' };
    assert.equal(
        renderName(naming, baseCtx({ title: '///...   ', author: '', id: 'post_77', index: 2 })),
        '素材_post_77_003',
    );
    assert.equal(
        renderName({ template: '{title}', prefix: '', conflict: 'rename' }, baseCtx({ title: '', id: '' })),
        '素材',
    );
});

test('renderName prevents token injection from user content', () => {
    const naming: Naming = { template: '{title}_{index}', prefix: '', conflict: 'rename' };
    const stem = renderName(naming, baseCtx({ title: '{author}_{seq}', author: 'Secret', sequence: 99 }));
    assert.equal(stem, '{author}_{seq}_001');
});

test('safeStem strips image extensions, normalizes Unicode, and removes unsafe characters', () => {
    assert.equal(safeStem('风景照.jpg'), '风景照');
    assert.equal(safeStem('风景照.JPEG'), '风景照');
    assert.equal(safeStem('风景照.png '), '风景照');
    assert.equal(safeStem('风景照.webp'), '风景照');
    assert.equal(safeStem('风景照.jpg.png'), '风景照');
    assert.equal(safeStem('v1.2.photo.heic'), 'v1.2.photo');
    assert.equal(safeStem('archive.tar.gz'), 'archive.tar.gz');

    // NFD -> NFC normalization
    assert.equal(safeStem('cafe\u0301.jpg'), 'caf\u00e9');

    // Illegal chars, control chars, bidi overrides, trailing dots/spaces
    assert.equal(safeStem('a/b\\c:d*e?f"g<h>i|j.png'), 'a_b_c_d_e_f_g_h_i_j');
    assert.equal(safeStem('hello\u0000\u001f\u202eworld...   '), 'helloworld');
    assert.equal(safeStem('   .jpg'), '素材');
    assert.equal(safeStem(''), '素材');
});

test('safeStem and renderName prevent path traversal and hidden dotfiles', () => {
    const traversalInputs = [
        '../../etc/passwd.png',
        '..\\..\\windows\\system32\\config.jpg',
        'foo/../bar.jpg',
        '..',
        '.',
        '///',
        '...hidden.png',
    ];
    for (const raw of traversalInputs) {
        const stem = safeStem(raw);
        assert.ok(stem.length > 0, `expected non-empty stem for ${raw}`);
        assert.ok(!stem.includes('..'), `unexpected ".." in ${stem}`);
        assert.ok(!stem.includes('/'), `unexpected "/" in ${stem}`);
        assert.ok(!stem.includes('\\'), `unexpected "\\" in ${stem}`);
        assert.ok(!stem.startsWith('.'), `unexpected leading dot in ${stem}`);
        assert.ok(!stem.endsWith('.'), `unexpected trailing dot in ${stem}`);
    }
    assert.equal(safeStem('../../etc/passwd.png'), 'etc_passwd');
    assert.equal(safeStem('..\\..\\secret.jpg'), 'secret');
    assert.equal(safeStem('..'), '素材');

    const rendered = renderName(
        { template: '../{title}/{index}', prefix: '', conflict: 'rename' },
        baseCtx({ title: '../../escape', index: 4 }),
    );
    assert.ok(!rendered.includes('..'));
    assert.ok(!rendered.includes('/'));
    assert.ok(!rendered.includes('\\'));
    assert.ok(rendered.endsWith('_005'));
});

test('safeStem and renderName avoid Windows reserved device names', () => {
    const reserved = ['CON', 'con.jpg', 'PRN', 'AUX', 'NUL', 'nul.foo', 'COM1', 'LPT9', 'COM\u00b9', 'CLOCK$'];
    for (const raw of reserved) {
        const stem = safeStem(raw);
        assert.ok(stem.startsWith('_'), `expected reserved name ${raw} to be escaped, got ${stem}`);
    }

    const fromTemplate = renderName(
        { template: '{title}.{index}', prefix: '', conflict: 'rename' },
        baseCtx({ title: 'CON', index: 0 }),
    );
    assert.equal(fromTemplate, '_CON.001');
});

test('byte-length bounding preserves counters and never splits multi-byte Unicode or emoji', () => {
    const longCjkTitle = '鱼灯夜景'.repeat(40); // 480 UTF-8 bytes
    const stemCjk = renderName(
        { template: '{title}_{index}', prefix: '', conflict: 'rename' },
        baseCtx({ title: longCjkTitle, index: 11 }),
    );
    assert.ok(stemCjk.endsWith('_012'), `expected _012 preserved in ${stemCjk}`);
    assert.equal(utf8ByteLength(stemCjk), encoder.encode(stemCjk).length);
    assert.ok(encoder.encode(stemCjk).length <= MAX_STEM_BYTES);

    const longEmojiTitle = '🏮🐟'.repeat(60); // 480 UTF-8 bytes
    const stemEmoji = renderName(
        { template: '{author}_{title}_{seq}_{index}', prefix: '', conflict: 'rename' },
        baseCtx({ author: '摄影师小王', title: longEmojiTitle, sequence: 88, index: 3 }),
    );
    assert.ok(stemEmoji.endsWith('_0088_004'), `expected counters preserved in ${stemEmoji}`);
    assert.ok(stemEmoji.startsWith('摄影师小王_'), `expected short author preserved in ${stemEmoji}`);
    assert.ok(encoder.encode(stemEmoji).length <= MAX_STEM_BYTES);
    // Ensure no unpaired UTF-16 surrogates remain.
    assert.equal(stemEmoji.isWellFormed(), true);

    const longDirect = safeStem(`${'中'.repeat(100)}_009.jpg`);
    assert.ok(longDirect.endsWith('_009'));
    assert.ok(encoder.encode(longDirect).length <= MAX_STEM_BYTES);
});

test('resolveFilename saves immediately when no conflict exists and strips extension from stem', async () => {
    const seen = new Set<string>();
    const res = await resolveFilename('海边.jpg', 'jpg', 'rename', async name => seen.has(name));
    assert.deepEqual(res, { state: 'save', name: '海边.jpg' });

    const resPng = await resolveFilename('夜景', 'png', 'skip', async name => seen.has(name));
    assert.deepEqual(resPng, { state: 'save', name: '夜景.png' });
});

test('resolveFilename respects skip, ask, and rename conflicts without ever overwriting', async () => {
    const existing = new Set(['鱼灯_001.jpg', '鱼灯_001 (1).jpg', '鱼灯_001 (2).jpg']);
    const exists = async (name: string) => existing.has(name);

    assert.deepEqual(
        await resolveFilename('鱼灯_001', 'jpg', 'skip', exists),
        { state: 'skip', name: '鱼灯_001.jpg' },
    );
    assert.deepEqual(
        await resolveFilename('鱼灯_001', 'jpg', 'ask', exists),
        { state: 'conflict', name: '鱼灯_001.jpg' },
    );

    const renamed = await resolveFilename('鱼灯_001', 'jpg', 'rename', exists);
    assert.deepEqual(renamed, { state: 'save', name: '鱼灯_001 (3).jpg' });
    assert.equal(existing.has(renamed.name), false);
});

test('resolveFilename bounds long filenames in UTF-8 bytes while preserving conflict suffix', async () => {
    const longStem = '超长文件名测试'.repeat(40);
    const first = await resolveFilename(longStem, 'png', 'rename', async () => false);
    assert.equal(first.state, 'save');
    assert.ok(first.name.endsWith('.png'));
    assert.ok(encoder.encode(first.name).length <= MAX_FILENAME_BYTES);

    const second = await resolveFilename(longStem, 'png', 'rename', async name => name === first.name);
    assert.equal(second.state, 'save');
    assert.ok(second.name.endsWith(' (1).png'));
    assert.ok(encoder.encode(second.name).length <= MAX_FILENAME_BYTES);
    assert.equal(second.name.isWellFormed(), true);
});
