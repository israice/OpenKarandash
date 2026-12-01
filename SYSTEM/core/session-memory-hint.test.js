const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const memoryHint = require('./session-memory-hint.js');
const { create } = require('./handoff.js');
const { createRoutes } = require('./agent-routes.js');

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
