const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CHECK = path.join(__dirname, 'check.js');

function fixture(t, files, baseline) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-gate-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [name, lines] of Object.entries(files)) {
        fs.writeFileSync(path.join(root, name), 'x\n'.repeat(lines - 1));
    }
    const baselineFile = path.join(root, 'baseline.json');
    fs.writeFileSync(baselineFile, JSON.stringify(baseline));
    return { root, baselineFile };
}

function run({ root, baselineFile }) {
    return spawnSync(process.execPath, [CHECK, '--root', root, '--baseline', baselineFile], { encoding: 'utf8' });
}

test('CLI passes when every long file is an unchanged debt', (t) => {
    const result = run(fixture(t, { 'a.js': 410 }, { 'a.js': 410 }));
    assert.equal(result.status, 0);
    assert.match(result.stdout, /чисто/);
});

test('CLI fails and names a new file over the threshold', (t) => {
    const result = run(fixture(t, { 'new.js': 401 }, {}));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /new\.js/);
});

test('CLI fails when a known debt grows past its recorded count', (t) => {
    const result = run(fixture(t, { 'a.js': 420 }, { 'a.js': 410 }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /вырос/);
});
