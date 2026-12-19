import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chooseCurrentImageIndex} from '../src/collector/current-image.ts';

const urls = [
    'https://sns-img-bd.xhscdn.com/a.jpg?sign=1',
    'https://p3.douyinpic.com/img/b.jpg?sign=2',
    'https://p3.douyinpic.com/img/c.jpg?sign=3',
];

test('current image prefers an active slide data index', () => {
    assert.equal(chooseCurrentImageIndex([
        {order: 0, visible: true, active: false, explicitIndex: 0},
        {order: 1, visible: true, active: true, explicitIndex: 2},
    ], urls), 2);
});

test('a visible neighbouring slide does not override the active slide', () => {
    assert.equal(chooseCurrentImageIndex([
        {order: 0, visible: true, active: true, explicitIndex: 5},
        {order: 1, visible: true, active: false, explicitIndex: 6},
    ], [
        ...urls,
        'https://p3.douyinpic.com/img/d.jpg?sign=4',
        'https://p3.douyinpic.com/img/e.jpg?sign=5',
        'https://p3.douyinpic.com/img/f.jpg?sign=6',
        'https://p3.douyinpic.com/img/g.jpg?sign=7',
    ]), 5);
});

test('current image matches the active DOM URL despite signed query strings', () => {
    assert.equal(chooseCurrentImageIndex([
        {order: 0, visible: true, active: false, source: 'https://p3.douyinpic.com/img/a.jpg'},
        {order: 1, visible: true, active: true, source: 'https://p3.douyinpic.com/img/b.jpg?different=signature'},
    ], urls), 1);
});

test('current image uses the centered visible image when no active marker exists', () => {
    assert.equal(chooseCurrentImageIndex([
        {order: 0, visible: true, distance: 240},
        {order: 1, visible: true, distance: 12},
        {order: 2, visible: false, distance: 0},
    ], urls), 1);
});

test('ambiguous visible images fail closed instead of guessing', () => {
    assert.equal(chooseCurrentImageIndex([
        {order: 0, visible: true, distance: 12},
        {order: 1, visible: true, distance: 12},
    ], urls), undefined);
});

test('a single-image post resolves without DOM evidence', () => {
    assert.equal(chooseCurrentImageIndex([], [urls[0]]), 0);
});

test('Douyin uses the player counter over a visible adjacent backdrop', () => {
    const photos = Array.from({length: 8}, (_, i) => 'https://p3.douyinpic.com/img/' + i);
    for (const page of [1, 4, 8]) {
        assert.equal(chooseCurrentImageIndex([
            {order: 0, counter: page + ' / 8'},
            {order: 4, visible: true, source: photos[2]},
        ], photos), page - 1);
    }
});

test('inconsistent Douyin counters require manual selection', () => {
    for (const counter of ['0/3', '4/3', '2/8']) {
        assert.equal(chooseCurrentImageIndex([{order: 0, counter}], urls), undefined);
    }
    assert.equal(chooseCurrentImageIndex([{order: 0, counter: '1/3'}, {order: 1, counter: '2/3'}], urls), undefined);
});
