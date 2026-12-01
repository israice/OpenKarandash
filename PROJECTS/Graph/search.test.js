const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const SEARCH = path.join(__dirname, 'search.js');

// Поиск должен работать без поднятого сервера: индекс выводится из файлов
// проекта, а файлы проекта лежат в git и переживают клон (DOCS/decisions/145).
// Данные уходят в logs/ — эта папка и git не видит, и обход карты её пропускает.
test('поиск находит файл без сервера: индекс собирается сам', (t) => {
    const data = `logs/search-test-${process.pid}`;
    t.after(() => fs.rmSync(path.join(ROOT, data), { recursive: true, force: true }));
    const result = spawnSync(process.execPath, [SEARCH, 'server-lock'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 180000,
        // порт 1 — сервера нет: иначе тест сойдёт с чужого ответа
        env: { ...process.env, DATA_DIR: data, PORT: '1', OPENKARANDASH_URL: 'http://127.0.0.1:1' },
    });
    assert.equal(result.status, 0, `код выхода ${result.status}; stderr: ${result.stderr}`);
    assert.match(result.stdout, /server-lock/);
});
