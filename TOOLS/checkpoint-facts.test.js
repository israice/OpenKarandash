const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { facts, sync } = require('./checkpoint-facts.js');

const ROOT = path.join(__dirname, '..');

// Временный проект: те же строки таблицы, что и в настоящем CHECKPOINT.md,
// но с заведомо неверными числами — их и должен переписать скрипт.
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-facts-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'VERSION.md'), 'v0.0.1 - начало\nv0.0.2 - дальше\n');
    fs.mkdirSync(path.join(root, 'SYSTEM', 'core'), { recursive: true });
    fs.mkdirSync(path.join(root, 'PROJECTS', 'Feed'), { recursive: true });
    fs.mkdirSync(path.join(root, 'PROJECTS', 'Flow'), { recursive: true });
    fs.writeFileSync(path.join(root, 'SYSTEM', 'index.html'), 'a\nb\nc\n');
    fs.writeFileSync(path.join(root, 'server.js'), 'x\ny\nz\nw\nv\n');
    fs.writeFileSync(path.join(root, 'SYSTEM', 'core', 'one.js'), '');
    fs.writeFileSync(path.join(root, 'SYSTEM', 'core', 'one.test.js'), '');
    fs.writeFileSync(path.join(root, 'CHECKPOINT.md'), [
        '# CHECKPOINT',
        '',
        '| Что | Значение |',
        '|---|---|',
        '| Версия | **v0.0.1** (последняя строка `vX.Y.Z` в `VERSION.md`) |',
        '| Последний коммит | `abc1234` |',
        '| `SYSTEM/index.html` | 99 строка |',
        '| `server.js` | 99 строки |',
        '| Разделов в `PROJECTS/` | 99 (`Feed`, `Kanban` — заготовки) |',
        '| Модулей в `SYSTEM/core/` | 99 (без тестов) |',
        '',
    ].join('\n'));
    return root;
}

test('факты считаются по файлам проекта', (t) => {
    const root = fixture(t);
    const f = facts(root);
    assert.equal(f.version, 'v0.0.2');
    assert.equal(f.indexHtml, 3);
    assert.equal(f.serverJs, 5);
    assert.equal(f.sections, 2);
    assert.equal(f.modules, 1); // тесты модулями не считаются
});

test('пустые файлы имеют ноль строк', (t) => {
    const root = fixture(t);
    fs.writeFileSync(path.join(root, 'SYSTEM', 'index.html'), '');
    fs.writeFileSync(path.join(root, 'server.js'), '');
    const f = facts(root);
    assert.equal(f.indexHtml, 0);
    assert.equal(f.serverJs, 0);
});

test('факты переписывают значения и сохраняют прозу', (t) => {
    const root = fixture(t);
    const { changed } = sync(root);
    const text = fs.readFileSync(path.join(root, 'CHECKPOINT.md'), 'utf8');
    assert.ok(changed.length, 'ничего не переписано');
    assert.match(text, /\| Версия \| \*\*v0\.0\.2\*\*/);
    assert.match(text, /\| `SYSTEM\/index\.html` \| 3 строки \|/);
    assert.match(text, /\| `server\.js` \| 5 строк \|/);
    assert.match(text, /\| Разделов в `PROJECTS\/` \| 2 \(`Feed`, `Kanban` — заготовки\) \|/);
    assert.match(text, /\| Модулей в `SYSTEM\/core\/` \| 1 \(без тестов\) \|/);
});

test('повторный запуск ничего не меняет', (t) => {
    const root = fixture(t);
    sync(root);
    const { changed } = sync(root);
    assert.deepEqual(changed, []);
});

test('версия и коммит читаются из настоящего репозитория', () => {
    const f = facts(ROOT);
    assert.match(f.version, /^v\d+\.\d+\.\d+$/);
    assert.match(f.commit, /^[0-9a-f]{7,40}$/);
});
