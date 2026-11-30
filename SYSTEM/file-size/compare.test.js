const test = require('node:test');
const assert = require('node:assert/strict');
const { compare } = require('./compare');
const { format } = require('./report');

test('compare marks a file absent from the baseline as new and lists vanished debt as resolved', () => {
    const result = compare([{ file: 'new.js', lines: 401 }], { 'old.js': 410 });
    assert.deepEqual(result, {
        violations: [{ file: 'new.js', lines: 401, reason: 'new' }],
        resolved: ['old.js'],
    });
});

test('compare marks a known debt that grew past its recorded count', () => {
    const result = compare([{ file: 'a.js', lines: 420 }], { 'a.js': 410 });
    assert.deepEqual(result.violations, [{ file: 'a.js', lines: 420, reason: 'grown' }]);
});

test('compare accepts a known debt at its recorded count', () => {
    const result = compare([{ file: 'a.js', lines: 410 }], { 'a.js': 410 });
    assert.deepEqual(result, { violations: [], resolved: [] });
});

test('format shows a violating file and its reason', () => {
    const out = format({
        violations: [{ file: 'new.js', lines: 401, reason: 'new' }],
        measured: [{ file: 'new.js', lines: 401 }],
        resolved: [],
        maxLines: 400,
    });
    assert.match(out, /new\.js/);
    assert.match(out, /новый/);
});

test('format says clean when nothing new or grown is found', () => {
    const out = format({ violations: [], measured: [{ file: 'a.js', lines: 410 }], resolved: [], maxLines: 400 });
    assert.match(out, /чисто/);
    assert.match(out, /a\.js/);
});
