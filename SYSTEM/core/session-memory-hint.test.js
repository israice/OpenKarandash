const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const memoryHint = require('./session-memory-hint.js');
const { create } = require('./handoff.js');
const { createRoutes } = require('./agent-routes.js');
const { create: createOutsideBrowser } = require('../cli/outside-browser.js');

// ход не из браузера (Telegram): тот же модуль памяти, но другой вход
function createOutside({ listSessions: sessions, sessionId }) {
    const state = { sent: null };
    const outside = createOutsideBrowser({
        agentByName: () => ({ connected: () => true, resolveTarget: async () => 'pi-local', version: async () => {}, activate: () => {} }),
        agentNameByTarget: () => 'pi',
        ask: async (name, body) => { state.sent = body; return { failure: null, started: true }; },
        turnJudgment: null,
        db: {
            getSessionTitle: { get: () => 'заголовок' },
            getSessionMeta: { get: () => ({ target: 'pi-local' }) },
            getLastTurnParams: { get: () => ({}) },
        },
        runs: { isStopping: () => false, restartError: null },
        listSessions: sessions,
    });
    return {
        ask: (...args) => outside.ask(...args).then(() => state.sent),
        startNew: (...args) => outside.startNew(...args).then(() => state.sent),
        get sent() { return state.sent; },
    };
}

// Память о прошлых сессиях лежит в базе сессий, но агент о ней не узнаёт: искать
// в DATA/ запрещено (DOCS/agents/карта-проекта.md). Значит сервер должен сам
// сказать агенту, что такая память есть и как её прочитать.
const PAST = [
    { id: 'old-1', title: 'исправить пробелы в карте проекта', updatedAt: '2026-11-20T10:00:00.000Z', messageCount: 4 },
    { id: 'old-2', title: 'сделать отчёт по индексам', updatedAt: '2026-11-19T10:00:00.000Z', messageCount: 2 },
    { id: 'fresh-1', title: 'New session', updatedAt: '2026-12-01T10:00:00.000Z', messageCount: 0 },
];
const listSessions = { all: () => PAST };
const REQUEST = 'исправить пробелы в карте проекта';

test('память находит прошлую сессию по общим словам запроса', () => {
    const memory = memoryHint.pickMemory({ request: REQUEST, sessionId: 'new-session', listSessions });
    assert.ok(memory, 'память не найдена');
    assert.equal(memory.sessions[0].id, 'old-1');
    assert.equal(memory.sessions.length, 1);
});

test('память молчит, когда общих слов нет', () => {
    const memory = memoryHint.pickMemory({ request: 'переписать разбор протокола', sessionId: 'new-session', listSessions });
    assert.equal(memory, null);
});

test('память узнаёт ту же тему, когда слова стоят в других падежах', () => {
    const past = [{
        id: 'old-cases',
        title: 'как мы можем сделать так чтобы каждую сессию не пришлось заного ознокамливаться с проектом и как он устроен и где что находиться?',
        updatedAt: '2026-11-20T10:00:00.000Z',
        messageCount: 4,
    }];
    const memory = memoryHint.pickMemory({
        request: 'сделай так, чтобы каждая сессия не перезнакомилась с проектом заново',
        sessionId: 'new-session',
        listSessions: { all: () => past },
    });
    assert.ok(memory, 'та же просьба другими падежами не найдена');
    assert.equal(memory.sessions[0].id, 'old-cases');
});

test('общие первые три буквы без второго совпадения темой не считаются', () => {
    const past = [{
        id: 'old-prefix',
        title: 'морковь меняем цвета интерфейса',
        updatedAt: '2026-11-20T10:00:00.000Z',
        messageCount: 4,
    }];
    const memory = memoryHint.pickMemory({
        request: 'море стало цветным',
        sessionId: 'new-session',
        listSessions: { all: () => past },
    });
    assert.equal(memory, null);
});

test('общая приставка у разных слов не даёт ложного совпадения', () => {
    const past = [{
        id: 'old-prefix',
        title: 'передать данные проекта',
        updatedAt: '2026-11-20T10:00:00.000Z',
        messageCount: 4,
    }];
    const memory = memoryHint.pickMemory({
        request: 'перезнакомиться с проектом заново',
        sessionId: 'new-session',
        listSessions: { all: () => past },
    });
    assert.equal(memory, null);
});

test('короткое слово узнаётся в другом падеже', () => {
    const past = [{
        id: 'old-short',
        title: 'файлы проекта',
        updatedAt: '2026-11-20T10:00:00.000Z',
        messageCount: 4,
    }];
    const memory = memoryHint.pickMemory({
        request: 'файла проекта',
        sessionId: 'new-session',
        listSessions: { all: () => past },
    });
    assert.ok(memory, 'форма «файла» не сопоставлена с «файлы»');
    assert.equal(memory.sessions[0].id, 'old-short');
});

test('одно слово в двух падежах не считается двумя совпадениями', () => {
    const past = [{
        id: 'old-one-word',
        title: 'файлы проекта',
        updatedAt: '2026-11-20T10:00:00.000Z',
        messageCount: 4,
    }];
    const memory = memoryHint.pickMemory({
        request: 'файл файла',
        sessionId: 'new-session',
        listSessions: { all: () => past },
    });
    assert.equal(memory, null);
});

test('память едет только в первый ход: начатая сессия её не получает', () => {
    const memory = memoryHint.pickMemory({ request: REQUEST, sessionId: 'old-1', listSessions });
    assert.equal(memory, null);
});

test('память называет id и команду чтения сессии', () => {
    const memory = memoryHint.pickMemory({ request: REQUEST, sessionId: 'new-session', listSessions });
    const text = memoryHint.memoryPreamble(memory);
    assert.match(text, /old-1/);
    assert.match(text, /TOOLS\/sessions\/read\.mjs/);
});

test('память попадает в текст запроса', async () => {
    const memory = memoryHint.pickMemory({ request: REQUEST, sessionId: 'new-session', listSessions });
    const handoff = create({
        getCliSession: { get: () => null },
        listMessages: { all: () => [] },
        clip: (text) => String(text),
        turnJudgment: { pickRelevantTurns: async () => [], hintPreamble: () => '' },
        planPreamble: () => '',
    });
    const { handoff: text } = await handoff.resumeAndHandoff('s1', 'pi-local', null, null, null, memory, null, REQUEST);
    assert.match(text, /old-1/);
});

test('сервер кладёт память в тело хода', async () => {
    let sent = null;
    const routes = createRoutes({
        agents: { byName: () => ({ id: 'pi' }), ask: async (agent, body) => { sent = body; } },
        cooldowns: { forget: () => {} },
        turnJudgment: null,
        runs: { isStopping: () => false, stop: () => {} },
        listSessions,
    });
    const req = Readable.from([JSON.stringify({ agent: 'pi', prompt: REQUEST, sessionId: 'new-session' })]);
    const res = { writeHead: () => {}, on: () => {}, write: () => {}, end: () => {}, writableEnded: false };
    await routes['/api/agent/ask'](req, res);
    assert.ok(sent, 'ход не начат');
    assert.ok(sent.memory, 'память в теле хода нет');
    assert.equal(sent.memory.sessions[0].id, 'old-1');
});

test('ход из Telegram получает память в первом ходе сессии', async () => {
    const outside = createOutside({
        listSessions: { all: () => [
            { id: 'old-1', title: 'исправить пробелы в карте проекта', updatedAt: '2026-11-20T10:00:00.000Z', messageCount: 4 },
            { id: 'live-1', title: 'исправить пробелы в карте проекта', updatedAt: '2026-12-01T10:00:00.000Z', messageCount: 0 },
        ] },
    });
    await outside.ask({ sessionId: 'live-1', text: REQUEST });
    assert.ok(outside.sent.memory, 'память в теле хода из Telegram нет');
    assert.equal(outside.sent.memory.sessions[0].id, 'old-1');
});

test('новая работа из Telegram получает память в первом ходе', async () => {
    const outside = createOutside({ listSessions });
    await outside.startNew({ text: REQUEST, likeSessionId: null });
    assert.ok(outside.sent.memory, 'память в теле новой работы из Telegram нет');
    assert.equal(outside.sent.memory.sessions[0].id, 'old-1');
});

test('ход из Telegram в начатую сессию памяти не получает', async () => {
    const outside = createOutside({
        listSessions: { all: () => [
            { id: 'old-1', title: 'исправить пробелы в карте проекта', updatedAt: '2026-11-20T10:00:00.000Z', messageCount: 4 },
            { id: 'live-1', title: 'исправить пробелы в карте проекта', updatedAt: '2026-12-01T10:00:00.000Z', messageCount: 6 },
        ] },
    });
    await outside.ask({ sessionId: 'live-1', text: REQUEST });
    assert.equal(outside.sent.memory, null);
});

test('команда из подсказки читает живую базу из рабочей ветки', () => {
    const main = fs.mkdtempSync(path.join(os.tmpdir(), 'session-read-'));
    const worktree = `${main}-agent`;
    try {
        fs.mkdirSync(path.join(main, 'TOOLS', 'sessions'), { recursive: true });
        fs.copyFileSync(path.join(__dirname, '..', '..', 'TOOLS', 'sessions', 'read.mjs'),
            path.join(main, 'TOOLS', 'sessions', 'read.mjs'));
        fs.mkdirSync(path.join(main, 'DATA'));
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(path.join(main, 'DATA', '.sessions.db'));
        db.exec(`
            CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, updated_at TEXT);
            CREATE TABLE session_cli (session_id TEXT, target TEXT, cli_session_id TEXT);
            CREATE TABLE messages (
                session_id TEXT, position INTEGER, role TEXT, text TEXT,
                tool_name TEXT, tool_input TEXT, model TEXT,
                input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
                cost_usd REAL, duration_ms INTEGER
            );
            INSERT INTO sessions VALUES ('old-1', 'прошлая тема', '2026-11-20T10:00:00.000Z');
            INSERT INTO messages (session_id, position, role, text) VALUES ('old-1', 1, 'user', 'расскажи о прошлой теме');
        `);
        db.close();
        const git = (...args) => spawnSync('git', args, { cwd: main, encoding: 'utf8' });
        assert.equal(git('init', '-q').status, 0);
        git('config', 'user.email', 'test@example.com');
        git('config', 'user.name', 'Test');
        assert.equal(git('add', 'TOOLS/sessions/read.mjs').status, 0);
        assert.equal(git('commit', '-qm', 'init').status, 0);
        assert.equal(git('worktree', 'add', '-q', '-b', 'agent', worktree).status, 0);

        const run = spawnSync(process.execPath, [path.join(worktree, 'TOOLS', 'sessions', 'read.mjs'), 'old-1'],
            { cwd: worktree, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /прошлая тема/);
        assert.match(run.stdout, /расскажи о прошлой теме/);

        // пустая локальная база — побочный файл других инструментов, а не живая
        // память: она не должна заслонять основную копию
        fs.mkdirSync(path.join(worktree, 'DATA'));
        new DatabaseSync(path.join(worktree, 'DATA', '.sessions.db')).close();
        const withLocal = spawnSync(process.execPath, [path.join(worktree, 'TOOLS', 'sessions', 'read.mjs'), 'old-1'],
            { cwd: worktree, encoding: 'utf8' });
        assert.equal(withLocal.status, 0, withLocal.stderr);
        assert.match(withLocal.stdout, /прошлая тема/);
    } finally {
        fs.rmSync(worktree, { recursive: true, force: true });
        fs.rmSync(main, { recursive: true, force: true });
    }
});
