const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Правила проекта разложены по файлам в DOCS/agents/. Агент читает горячий
// AGENTS.override.md всегда, а остальные модули — по надобности. Если модуль
// не назван в горячем файле, сессия о нём не узнает: правило есть, но до него
// не доходят.
//
// Проверка машиная, потому что список модулей меняется, а забыть о новом
// модуле легко — это и было причиной находки.

const ROOT = path.join(__dirname, '..', '..');
const HOT = path.join(ROOT, 'AGENTS.override.md');
const MAP = path.join(__dirname, 'карта-кода.md');

// служебное: рантайм, зависимости и файлы git — не содержимое проекта
const SKIP_ROOT = new Set([
    'node_modules', 'logs', '.git', '.superpowers',
    '.gitignore', '.gitattributes', '.dockerignore', 'package-lock.json',
]);

function modules() {
    return fs.readdirSync(__dirname)
        .filter((name) => name.endsWith('.md') && name !== 'README.md');
}

test('каждый модуль правил назван строкой таблицы в горячем файле', () => {
    const lines = fs.readFileSync(HOT, 'utf8').split('\n');
    const route = lines.filter((line) => line.trim().startsWith('|'));
    // имя ищем в кавычках: подстрокой «проверка.md» нашлось бы и
    // «документация-и-проверка.md» — а это другой модуль
    const missing = modules().filter((name) => !route.some((line) => line.includes(`\`${name}\``)));
    assert.deepEqual(missing, [], `не названы в AGENTS.override.md: ${missing.join(', ')}`);
});

test('карта кода называет верхний уровень проекта', () => {
    const text = fs.readFileSync(MAP, 'utf8');
    const missing = fs.readdirSync(ROOT)
        .filter((name) => !SKIP_ROOT.has(name))
        .filter((name) => !text.includes(name));
    assert.deepEqual(missing, [], `не названы в карте кода: ${missing.join(', ')}`);
});

test('карта кода называет все разделы PROJECTS/', () => {
    const text = fs.readFileSync(MAP, 'utf8');
    const missing = fs.readdirSync(path.join(ROOT, 'PROJECTS'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .filter((name) => !text.includes(name));
    assert.deepEqual(missing, [], `не названы в карте кода: ${missing.join(', ')}`);
});
