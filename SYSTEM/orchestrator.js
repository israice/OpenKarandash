// Агент обслуживания, запускаемый по расписанию (каждые 2 часа) и вручную.
//
// Миссия: проверить проект, применить безопасные автоматические правки и
// записать отчёт. Оркестратор действует через сессии, которые заводит и
// проверяет сам; контекст не забивается — всё измеряется и пишется в отчёт,
// следующему запуску видно, что мешало.
//
// Живой ход (реальная сессия) — только по прямой просьбе, флагом --session.
// По расписанию он заводил у человека сессию в списке, которую тот не просил,
// и ход падал: модель по умолчанию у pi может лежать на неподнятом локальном
// провайдере. Проверки, тесты и правка репозитория сессий не заводят.
//
// Запуск:  node SYSTEM/orchestrator.js [--root <папка>] [--session]
// Выход: 0 — всё чисто, 1 — есть проблемы, смотри отчёт SYSTEM/orchestrator/last-run.json
//
// Каждый час (внешнее расписание, т. к. automation.create недоступен в оболочке):
//   0 * * * * cd "C:\0_PROJECTS\projects-factory\MY_REPOS\OpenKarandash" && node SYSTEM/orchestrator.js
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const rootArg = process.argv.indexOf('--root');
const ROOT = rootArg > 0 && process.argv[rootArg + 1] ? path.resolve(process.argv[rootArg + 1]) : path.join(__dirname, '..');
const REPORT_DIR = path.join(ROOT, 'SYSTEM', 'orchestrator');
const REPORT = path.join(REPORT_DIR, 'last-run.json');

const PORT = 3001;
const BASE = `http://127.0.0.1:${PORT}`;
const SESSION_PROMPT = '[orchestrator] Проверка живого хода: ответь одним словом «ок», ничего не читай и не запускай.';
const SESSION_TIMEOUT_MS = 180_000;

let failed = 0;
const report = {
    startedAt: new Date().toISOString(),
    phases: {},
    repo: {},
    done: [],
    autoFixed: [],
    blockers: [],
    ok: true,
};

async function phase(name, fn) {
    const t = process.hrtime.bigint();
    try {
        const result = await fn();
        report.phases[name] = { ok: true, durationMs: Number((process.hrtime.bigint() - t) / 1_000_000n), ...(result || {}) };
        console.log(`[${name}]: ok`);
        return result;
    } catch (error) {
        failed++;
        report.phases[name] = { ok: false, error: String(error.message), durationMs: Number((process.hrtime.bigint() - t) / 1_000_000n) };
        report.blockers.push(`${name}: ${error.message}`);
        console.log(`[${name}]: БЛОК — ${error.message}`);
        return null;
    }
}

function run(title, file, args) {
    const start = process.hrtime.bigint();
    try {
        const out = execFileSync(process.execPath, [file, ...args].map(String), {
            cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
        const text = (Buffer.isBuffer(out) ? out.toString('utf8') : String(out)).trim();
        report.phases[title] = { ok: true, output: text, durationMs: Number((process.hrtime.bigint() - start) / 1_000_000n) };
        console.log(`${title}: чисто`);
        return text;
    } catch (error) {
        failed++;
        const text = String(error.stdout || '') + String(error.stderr || '');
        report.phases[title] = { ok: false, output: text, durationMs: Number((process.hrtime.bigint() - start) / 1_000_000n) };
        report.blockers.push(`${title}: ${text.slice(0, 300)}`);
        console.log(`${title}: НАШЛОСЬ`);
        return text;
    }
}

function git(...args) {
    try { return String(execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).trim(); } catch { return ''; }
}

function httpPost(url, body, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(body || {});
        const req = http.request(url, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
            timeout: timeoutMs,
        });
        let out = '';
        req.on('response', (res) => {
            res.on('data', (c) => { out += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: out }));
        });
        req.on('timeout', () => { req.destroy(); reject(new Error(`timeout ${timeoutMs}ms`)); });
        req.on('error', reject);
        req.write(data);
        req.end();
    });
}

function httpGet(url, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { timeout: timeoutMs }, (res) => {
            let out = '';
            res.on('data', (c) => { out += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: out }));
        });
        req.on('timeout', () => { req.destroy(); reject(new Error(`timeout ${timeoutMs}ms`)); });
        req.on('error', reject);
    });
}

function serverAlive(timeoutMs = 4000) {
    return new Promise((resolve) => {
        const req = http.request(`${BASE}/api/agent/cooldowns`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, timeout: timeoutMs }, (res) => resolve(res.statusCode === 200));
        req.on('error', () => resolve(false));
        req.setTimeout(timeoutMs, () => { req.destroy(); resolve(false); });
        req.write('{}');
        req.end();
    });
}

function waitForHttp(url, timeoutMs) {
    return new Promise((resolve) => {
        const deadline = Date.now() + timeoutMs;
        const tryOnce = () => {
            httpPost(url, {}, 3000).then((r) => resolve(r.status === 200)).catch(() => {
                if (Date.now() < deadline) setTimeout(tryOnce, 1500);
                else resolve(false);
            });
        };
        tryOnce();
    });
}

// ---------- phase 1: статические проверки ----------
async function phaseChecks() {
    return run('проверки', path.join(ROOT, 'SYSTEM', 'checks.js'), []);
}

// ---------- phase 2: тесты ----------
async function phaseTests() {
    const start = process.hrtime.bigint();
    try {
        const out = execFileSync(process.execPath, ['--test',
            'SYSTEM/core/desktop-manager.test.js', 'SYSTEM/core/desktop-sessions.test.js',
            'SYSTEM/core/github-updater.test.js', 'SYSTEM/core/runs.test.js',
            'SYSTEM/core/run-turn.test.js', 'SYSTEM/cli/spawn.test.js',
            'TOOLS/record-version.test.js', 'SYSTEM/file-size/measure.test.js',
            'SYSTEM/file-size/compare.test.js', 'SYSTEM/file-size/check.test.js'],
            { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        const text = (Buffer.isBuffer(out) ? out.toString('utf8') : String(out));
        const pass = text.match(/pass (\d+)/); const fail = text.match(/fail (\d+)/);
        const ok = !fail || Number(fail[1]) === 0;
        if (!ok) failed++;
        return { ok, pass: pass ? Number(pass[1]) : null, fail: fail ? Number(fail[1]) : null, output: text.trim(), durationMs: Number((process.hrtime.bigint() - start) / 1_000_000n) };
    } catch (error) {
        failed++;
        throw new Error(`не удалось запустить: ${(error.stdout || error.stderr || error.message).slice(0, 300)}`);
    }
}

// ---------- phase 3: состояние репо + безопасная правка документации ----------
async function phaseRepo() {
    const lastCommit = (git('log', '--oneline', '-1').split(' ')[0] || '');
    const versionLast = (() => {
        const vs = [...fs.readFileSync(path.join(ROOT, 'VERSION.md'), 'utf8').matchAll(/^v\d+\.\d+\.\d+/gm)];
        return vs.length ? vs[vs.length - 1][0] : null;
    })();
    const changed = [];
    const checkpoint = path.join(ROOT, 'CHECKPOINT.md');
    let ck = fs.readFileSync(checkpoint, 'utf8');
    if (lastCommit && !ck.includes(lastCommit)) { ck = ck.replace(/Последний коммит.*/, `Последний коммит | \`${lastCommit}\``); changed.push('COMMIT'); }
    if (versionLast && !ck.includes(versionLast)) { ck = ck.replace(/Версия \| \*\*(?:[^*]+)\*\*/, `Версия | **${versionLast}**`); changed.push('VERSION'); }
    if (changed.length) { fs.writeFileSync(checkpoint, ck); report.autoFixed.push(`CHECKPOINT.md: синхронизировано (${changed.join(', ')})`); report.done.push(`CHECKPOINT.md: синхронизировано (${changed.join(', ')})`); }
    const repo = { branch: git('branch', '--show-current'), lastCommit, versionLast, envExists: fs.existsSync(path.join(ROOT, '.env')) };
    report.repo = repo;
    return repo;
}

// ---------- phase 4: сервер не отключается при изменениях ----------
// Запускает сервер (NO_RELOAD=1 — один процесс, без кластера, чтобы не зависеть
// от поведения cluster.fork в дочернем процессе), ждёт ответа, убеждается, что
// он остаётся живым. Сервер НЕ гасится здесь — он нужен для живой сессии ниже.
// Если владелец уже поднял сервер — используем его.
let orchestratorServer = null; // дочерний процесс, если запустили сами

async function phaseServer() {
    const existing = await serverAlive();
    if (existing) {
        return { ok: true, startedByUs: false, note: 'сервер владельца уже отвечает' };
    }

    orchestratorServer = spawn(process.execPath, ['server.js'], {
        cwd: ROOT, env: { ...process.env, NO_RELOAD: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const errChunks = [];
    orchestratorServer.stderr.on('data', (c) => errChunks.push(String(c)));

    const started = await waitForHttp(`${BASE}/api/agent/cooldowns`, 45000);
    if (!started) {
        const err = errChunks.join('').slice(0, 500);
        throw new Error(`сервер не отвечает после запуска за 45 с${err ? ': ' + err : ''}`);
    }
    await new Promise((r) => setTimeout(r, 3000));
    const still = await serverAlive();
    if (!still) throw new Error('сервер запустился, но вскоре перестал отвечать');
    report.done.push('сервер: запустился и остался жив (проверка устойчивости)');
    return { ok: true, startedByUs: true };
}

async function stopOrchestratorServer() {
    if (orchestratorServer) {
        try { orchestratorServer.kill('SIGTERM'); } catch {}
        try { await new Promise((r) => setTimeout(r, 1500)); if (!orchestratorServer.killed) orchestratorServer.kill('SIGKILL'); } catch {}
        orchestratorServer = null;
    }
}

// ---------- phase 5: реальная сессия с fallback ----------
async function phaseSession() {
    const alive = await serverAlive();
    if (!alive) {
        report.blockers.push('сессия: сервер не отвечает, живой ход невозможен. Поднимите сервер (node server.js) или дождитесь следующего запуска.');
        return { ok: false, skipped: 'server-down' };
    }

    // агент по умолчанию — pi. id установки ('pi-local') сюда класть нельзя:
    // это цель, а не имя коннектора, и сервер завёл бы коннектор на слово
    // «pi-local» (слиг pilocal), а сессия получила бы чужое имя
    const agentNames = ['pi'];

    // пробуем каждого провайдера до первого успешного хода (fallback)
    let lastError = '';
    for (const agent of agentNames) {
        const result = await runOneSession(agent);
        if (result.ok) {
            report.done.push(`сессия: успешна через ${agent} (сессия ${result.session})`);
            return { ok: true, agent, session: result.session, answer: result.answer };
        }
        lastError = result.error || 'неизвестная ошибка';
        report.blockers.push(`сессия: ${agent} отказал — ${lastError}`);
        console.log(`сессия: ${agent} отказал — ${lastError}`);
    }

    failed++;
    throw new Error(`все провайдеры отказали (последний: ${lastError}). Подключите провайдера в Settings (http://127.0.0.1:3001/settings) и задайте API-ключ, затем живые сессии начнут проходить автоматически.`);
}

async function runOneSession(agent) {
    // подключаем окружение провайдера (как connect-cli)
    try {
        const detect = await httpPost(`${BASE}/api/agent/detect`, { agent }, 10000);
        if (detect.status === 200) {
            const installs = JSON.parse(detect.body).installs || [];
            const target = (installs[0] && installs[0].id) || null;
            if (target) {
                await httpPost(`${BASE}/api/agent/connect`, { agent, id: target }, 15000);
            }
        }
    } catch { /* connect не критичен — ход может пойти без явного подключения */ }

    const request = { agent, mode: 'Chat', prompt: SESSION_PROMPT };
    const res = await httpPost(`${BASE}/api/agent/ask`, request, SESSION_TIMEOUT_MS);
    if (res.status !== 200) {
        return { ok: false, error: `HTTP ${res.status}: ${res.body.slice(0, 200)}` };
    }

    let sessionId = null;
    let answer = '';
    const errors = [];
    for (const line of String(res.body).split('\n').filter((l) => l.trim())) {
        try {
            const event = JSON.parse(line);
            if (event.type === 'session') sessionId = event.id;
            if (event.type === 'error') errors.push(event.error);
            if (event.type === 'text') answer = String(event.text || '');
            if (event.type === 'done' && event.text) answer = String(event.text);
        } catch { /* не-JSON строка — пропускаем */ }
    }

    if (errors.length) return { ok: false, error: errors.join('; ') };
    if (!sessionId) return { ok: false, error: 'ход не начался (нет session id)' };
    if (!answer) return { ok: false, error: 'пустой ответ' };

    // сверяем с базой: сессия видна в /api/sessions/messages
    try {
        const db = await httpPost(`${BASE}/api/sessions/messages`, { id: sessionId }, 10000);
        const messages = db.status === 200 ? (JSON.parse(db.body).messages || []) : [];
        const roles = messages.reduce((acc, m) => { acc[m.role] = (acc[m.role] || 0) + 1; return acc; }, {});
        if (!(roles.assistant >= 1)) {
            return { ok: false, error: `в базе нет assistant-строк для сессии ${sessionId}` };
        }
    } catch (e) {
        return { ok: false, error: `не удалось сверить с базой: ${e.message}` };
    }

    return { ok: true, session: sessionId, answer: answer.slice(0, 200) };
}

// ---------- финальный отчёт ----------
function finalize() {
    report.finishedAt = new Date().toISOString();
    report.ok = failed === 0 && report.blockers.length === 0;
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
    console.log(`\nИтог обслуживания: ${report.ok ? 'чисто' : failed + ' проблема(й)'}, автоисправлено: ${report.autoFixed.length}, блокеров: ${report.blockers.length}. Отчёт: ${REPORT}`);
    if (report.autoFixed.length) {
        console.log('Автоисправлено:');
        for (const fix of report.autoFixed) console.log(`  + ${fix}`);
    }
    if (report.blockers.length) {
        console.log('Блокеры (требуют внимания):');
        for (const b of report.blockers) console.log(`  ! ${b}`);
    }
    process.exit(report.ok ? 0 : 1);
}

// ---------- запуск ----------
(async () => {
    await phase('проверки', phaseChecks);
    await phase('тесты', phaseTests);
    await phase('репо', phaseRepo);
    await phase('сервер', phaseServer);
    // живая сессия — только по прямой просьбе (--session): по расписанию она
    // заводила у человека сессию, которой он не просил
    if (process.argv.includes('--session')) await phase('сессия', phaseSession);
    await stopOrchestratorServer();
    finalize();
})().catch(async (error) => {
    failed++;
    await stopOrchestratorServer();
    report.blockers.push(`orchestrator: ${error.message}`);
    finalize();
});
