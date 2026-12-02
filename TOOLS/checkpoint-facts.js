// Факты о состоянии проекта в CHECKPOINT.md: версия, последний коммит и числа
// строк и модулей. Считает их скрипт, а не человек: числа протухают сами
// (файл растёт, модуль добавляется), и запись в файле становится ложью.
// Проза — что открыто, что нельзя трогать — остаётся ручной.
//
//   node TOOLS/checkpoint-facts.js        — посчитать и переписать значения
//
// Только чтение проекта и запись в CHECKPOINT.md. Git нужен только за коммитом:
// где git недоступен, строка коммита остаётся как есть.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const VERSION_LINE = /^v(\d+)\.(\d+)\.(\d+)/gm;

// строки файла — как их видит редактор: последняя строка без перевода строки
// тоже строка
function lineCount(file) {
    let text = '';
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch {
        return 0;
    }
    if (!text) return 0;
    const lines = text.split(/\r?\n/).length;
    return text.endsWith('\n') ? lines - 1 : lines;
}

function dirCount(dir) {
    try {
        return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
    } catch {
        return 0;
    }
}

// модули ядра: тесты модулями не считаются, они живут рядом и не входят в ядро
function moduleCount(dir) {
    try {
        return fs.readdirSync(dir).filter((name) => name.endsWith('.js') && !name.endsWith('.test.js')).length;
    } catch {
        return 0;
    }
}

function lastVersion(text) {
    const found = [...String(text || '').matchAll(VERSION_LINE)];
    return found.length ? found[found.length - 1][0] : '';
}

// git на Windows поднимается медленно (секунда на запуск), а факты считаются
// часто: кэшируем коммит и не идём в git там, где репозитория нет
const commitCache = new Map();

function gitCommit(root) {
    if (commitCache.has(root)) return commitCache.get(root);
    let commit = '';
    // .git — папка в клоне и файл в worktree; где его нет, git всё равно
    // ничего не вернёт, только потратит время на поиск вверх по дереву
    if (fs.existsSync(path.join(root, '.git'))) {
        try {
            commit = execFileSync('git', ['log', '--oneline', '-1'], {
                cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000,
            }).split(' ')[0].trim();
        } catch {
            commit = '';
        }
    }
    commitCache.set(root, commit);
    return commit;
}

function facts(root) {
    let version = '';
    try {
        version = lastVersion(fs.readFileSync(path.join(root, 'VERSION.md'), 'utf8'));
    } catch {
        version = '';
    }
    return {
        version,
        commit: gitCommit(root),
        indexHtml: lineCount(path.join(root, 'SYSTEM', 'index.html')),
        serverJs: lineCount(path.join(root, 'server.js')),
        sections: dirCount(path.join(root, 'PROJECTS')),
        modules: moduleCount(path.join(root, 'SYSTEM', 'core')),
    };
}

// русские числительные: 1 строка, 2 строки, 5 строк
function plural(n) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return 'строка';
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'строки';
    return 'строк';
}

// строки таблицы CHECKPOINT.md: первая группа — что заменяем, вторая — что
// оставляем (прозу). Значение неизвестно (нет git, нет файла) — строку не трогаем
const ROWS = [
    {
        label: 'Версия',
        re: /^\| Версия \| \*\*v[\d.]+\*\*(.*)$/,
        make: (f, m) => (f.version ? `| Версия | **${f.version}**${m[1]}` : m[0]),
    },
    {
        label: 'Последний коммит',
        re: /^\| Последний коммит \| `[^`]+`(.*)$/,
        // хвост строки сохраняем; если его не было (строка без закрывающей
        // «|») — достраиваем, иначе таблица остаётся кривой
        make: (f, m) => (f.commit ? `| Последний коммит | \`${f.commit}\`${m[1] || ' |'}` : m[0]),
    },
    {
        label: 'SYSTEM/index.html',
        re: /^\| `SYSTEM\/index\.html` \| \d+ строк[а-яё]*(.*)$/,
        make: (f, m) => `| \`SYSTEM/index.html\` | ${f.indexHtml} ${plural(f.indexHtml)}${m[1]}`,
    },
    {
        label: 'server.js',
        re: /^\| `server\.js` \| \d+ строк[а-яё]*(.*)$/,
        make: (f, m) => `| \`server.js\` | ${f.serverJs} ${plural(f.serverJs)}${m[1]}`,
    },
    {
        label: 'Разделов в PROJECTS/',
        re: /^\| Разделов в `PROJECTS\/` \| \d+(.*)$/,
        make: (f, m) => `| Разделов в \`PROJECTS/\` | ${f.sections}${m[1]}`,
    },
    {
        label: 'Модулей в SYSTEM/core/',
        re: /^\| Модулей в `SYSTEM\/core\/` \| \d+(.*)$/,
        make: (f, m) => `| Модулей в \`SYSTEM/core/\` | ${f.modules}${m[1]}`,
    },
];

// переписывает значения строк таблицы, прозу оставляет как есть.
// Строки, которых в файле нет, попадают в missing: иначе факт молча перестал бы
// обновляться, а CHECKPOINT.md продолжал бы показывать старое число
function sync(root) {
    const file = path.join(root, 'CHECKPOINT.md');
    const text = fs.readFileSync(file, 'utf8');
    const f = facts(root);
    const changed = [];
    const missing = [];
    let out = text;
    for (const row of ROWS) {
        let seen = false;
        out = out.split('\n').map((line) => {
            const m = line.match(row.re);
            if (!m) return line;
            seen = true;
            const next = row.make(f, m);
            if (next === line) return line;
            changed.push(row.label);
            return next;
        }).join('\n');
        if (!seen) missing.push(row.label);
    }
    if (out !== text) fs.writeFileSync(file, out);
    return { changed, missing, facts: f };
}

if (require.main === module) {
    const root = path.resolve(__dirname, '..');
    const { changed, missing, facts: f } = sync(root);
    console.log(`Версия ${f.version}, коммит ${f.commit}, index.html ${f.indexHtml}, server.js ${f.serverJs}, `
        + `разделов ${f.sections}, модулей ${f.modules}.`);
    console.log(changed.length ? `Переписано: ${changed.join(', ')}.` : 'Переписывать нечего — факты верны.');
    if (missing.length) console.log(`Внимание: в CHECKPOINT.md нет строк ${missing.join(', ')} — их вид не обновлялся.`);
}

module.exports = { facts, sync, plural };
