// Агент обслуживания, запускаемый по расписанию (каждые 2 часа) и вручную.
//
// Миссия: проверить проект, попытаться завершить незавершённое, записать отчёт.
// Я (оркестратор) не делаю эту работу сам — это сценарий для сессии-исполнителя
// внутри проекта. Серверный рантайм и пользовательские данные не трогаются
// разрушительно: только чтение, machine-проверки и безопасная правка документации.
//
// Запуск:  node SYSTEM/orchestrator.js [--root <папка>]
// Выход: 0 — всё чисто, 1 — есть проблемы, смотри отчёт SYSTEM/orchestrator/last-run.json
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const rootArg = process.argv.indexOf('--root');
const ROOT = rootArg > 0 && process.argv[rootArg + 1] ? path.resolve(process.argv[rootArg + 1]) : path.join(__dirname, '..');
const REPORT_DIR = path.join(ROOT, 'SYSTEM', 'orchestrator');
const REPORT = path.join(REPORT_DIR, 'last-run.json');

let failed = 0;
const report = { startedAt: new Date().toISOString(), checks: {}, tests: {}, repo: {}, done: [] };

function run(title, file, args) {
    const start = process.hrtime.bigint();
    try {
        const out = execFileSync(process.execPath, [file, ...args].map(String), {
            cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
        report.checks[title] = { ok: true, output: String(out).trim(), durationMs: Number((process.hrtime.bigint() - start) / 1_000_000n) };
        console.log(`${title}: чисто`);
        return String(out);
    } catch (error) {
        failed++;
        report.checks[title] = { ok: false, output: String(error.stdout || '') + String(error.stderr || ''), durationMs: Number((process.hrtime.bigint() - start) / 1_000_000n) };
        console.log(`${title}: НАШЛОСЬ`);
        return String(error.stdout || '') + String(error.stderr || '');
    }
}

// 1. статические проверки проекта (npm run check без браузера)
run('проверки', path.join(ROOT, 'SYSTEM', 'checks.js'), []);

// 2. автоматические тесты (npm test без браузера)
try {
    const out = execFileSync(process.execPath, ['--test',
        'SYSTEM/core/desktop-manager.test.js', 'SYSTEM/core/desktop-sessions.test.js',
        'SYSTEM/core/github-updater.test.js', 'SYSTEM/core/runs.test.js',
        'SYSTEM/core/run-turn.test.js', 'SYSTEM/cli/spawn.test.js',
        'TOOLS/record-version.test.js', 'SYSTEM/file-size/measure.test.js',
        'SYSTEM/file-size/compare.test.js', 'SYSTEM/file-size/check.test.js'],
        { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const text = String(out);
    const pass = text.match(/pass (\d+)/); const fail = text.match(/fail (\d+)/);
    report.tests = { ok: !fail || Number(fail[1]) === 0, pass: pass ? Number(pass[1]) : null, fail: fail ? Number(fail[1]) : null, output: text.trim() };
    if (report.tests.ok) console.log(`тесты: чисто (${report.tests.pass} пройдено)`);
    else { failed++; console.log('тесты: ЕСТЬ ПРОВАЛЫ'); }
} catch (error) {
    failed++;
    report.tests = { ok: false, output: String(error.stdout || '') + String(error.stderr || '') };
    console.log('тесты: НЕ УДАЛОСЬ ЗАПУСТИТЬ');
}

// 3. фактное состояние репо
function git(...args) {
    try { return String(execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).trim(); } catch { return ''; }
}
report.repo = {
    branch: git('branch', '--show-current'),
    lastCommit: (git('log', '--oneline', '-1').split(' ')[0] || ''),
    versionLast: (() => {
        const vs = [...fs.readFileSync(path.join(ROOT, 'VERSION.md'), 'utf8').matchAll(/^v\d+\.\d+\.\d+/gm)];
        return vs.length ? vs[vs.length - 1][0] : null;
    })(),
    envExists: fs.existsSync(path.join(ROOT, '.env')),
};

// 4. недоработка: документация в синхроне — сверка CHECKPOINT.md с действительностью
//    (таблица «Текущее состояние» проверяется и чинится здесь — это dodeлка docs)
const checkpoint = path.join(ROOT, 'CHECKPOINT.md');
let ck = fs.readFileSync(checkpoint, 'utf8');
const lastCommit = report.repo.lastCommit;
const versionLast = report.repo.versionLast || '—';
const changed = [];
if (lastCommit && !ck.includes(lastCommit)) { ck = ck.replace(/Последний коммит.*/, `Последний коммит | \`${lastCommit}\``); changed.push('COMMIT'); }
if (versionLast && !ck.includes(versionLast)) { ck = ck.replace(/Версия \| \*\*(?:[^*]+)\*\*/, `Версия | **${versionLast}**`); changed.push('VERSION'); }
if (changed.length) { fs.writeFileSync(checkpoint, ck); report.done.push(`CHECKPOINT.md: синхронизировано (${changed.join(', ')})`); }

// 5. отчёт
report.finishedAt = new Date().toISOString();
report.ok = failed === 0;
fs.mkdirSync(REPORT_DIR, { recursive: true });
fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
console.log(`\nИтог обслуживания: ${failed === 0 ? 'чисто' : failed + ' проблема(й)'}. Отчёт: ${REPORT}`);
process.exit(failed === 0 ? 0 : 1);
