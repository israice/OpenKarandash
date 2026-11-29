const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { measure } = require('./measure');

function tree(t, files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-size-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [name, lines] of Object.entries(files)) {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'x\n'.repeat(lines - 1));
    }
    return root;
}

test('measure finds a file longer than the threshold but not one exactly at it', (t) => {
    const root = tree(t, { 'long.js': 401, 'edge.js': 400 });
    assert.deepEqual(measure(root), [{ file: 'long.js', lines: 401 }]);
});

test('measure finds long markdown and python files', (t) => {
    const root = tree(t, { 'notes.md': 600, 'script.py': 500 });
    assert.deepEqual(measure(root), [
        { file: 'notes.md', lines: 600 },
        { file: 'script.py', lines: 500 },
    ]);
});

test('measure ignores skipped folders, the lock file and binary files', (t) => {
    const root = tree(t, { 'node_modules/pkg.js': 500, 'package-lock.json': 900, 'src/style.css': 402 });
    fs.writeFileSync(path.join(root, 'image.png'), Buffer.concat([Buffer.from([0]), Buffer.from('x\n'.repeat(500))]));
    assert.deepEqual(measure(root), [{ file: 'src/style.css', lines: 402 }]);
});

test('measure sorts long files by line count descending', (t) => {
    const root = tree(t, { 'small.js': 401, 'big.js': 900 });
    assert.deepEqual(measure(root).map((item) => item.file), ['big.js', 'small.js']);
});
