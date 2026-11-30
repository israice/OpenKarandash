const test = require('node:test');
const assert = require('node:assert/strict');

const { create } = require('./run-turn-core.js');

// Обвязка хода проверяется на настоящих функциях, с подменённым хранилищем:
// важно не то, какие строки базы прочёркивает обвязка, а что она НЕ делает
// (второй раз не пишет вопрос) и что дописывает в ту же строку ответа.
function harness({ lastUser = null, lastAssistant = null, cliSession = null } = {}) {
    const calls = { exchanges: [], finished: [], modes: [], judged: [], cliSessions: [] };
    const deps = {
        startExchange: (session, question) => { calls.exchanges.push({ session, question }); return 7; },
        setMessageMode: { run: (mode, session, position) => calls.modes.push({ mode, session, position }) },
        setCliSession: { run: (...args) => calls.cliSessions.push(args) },
        getCliSession: { get: () => (cliSession ? { id: cliSession } : undefined) },
        finishExchange: (session, answer, meta) => { calls.finished.push({ session, answer, meta }); return 9; },
        originOfTarget: (target) => ({ source: 'provider', provider: target }),
        countToolSteps: { get: () => ({ n: 0 }) },
        listToolSteps: { all: () => [] },
        getSessionTitle: { get: () => ({ title: 'A session' }) },
        getLastUserTurn: { get: () => lastUser },
        getLastAssistant: { get: () => lastAssistant },
        recordThinking: () => 1,
        recordNotice: () => 1,
        setMessageText: { run: () => {} },
        appendRaw: () => {},
        clip: (text) => String(text),
        setMessageInputSent: { run: () => {} },
        turnJudgment: {
            judgeTurn: async (input) => { calls.judged.push(input); return null; },
            classifyFailure: async () => null,
            judgeSteps: async () => null,
            shouldNotify: () => ({ send: false }),
            THRESHOLDS: { stepDestructive: 1, stepOffTask: 1 },
        },
        notifyTurnFinished: () => Promise.resolve(),
        runs: {
            beginTurn: (run) => { run.runId = 1; },
            open: () => {},
            stampEventSeq: (session, event) => event,
            broadcast: () => {},
            finishTurn: () => {},
            releaseTurn: () => {},
        },
        map: { scheduleMapUpdate: () => {} },
        live: { clientCount: () => 0, notifyClients: () => {} },
        ensureDesktop: null,
        finalizeDesktop: null,
    };
    return { deps, calls };
}

test('обычный ход записывает вопрос человека', async () => {
    const { deps, calls } = harness();
    const runTurn = create(deps);
    await runTurn({ target: { id: 'pi-local' }, prompt: 'the question', sessionId: 's1' }, () => {}, async () => {});
    assert.equal(calls.exchanges.length, 1);
    assert.equal(calls.exchanges[0].question, 'the question');
    assert.equal(calls.modes.length, 1);
});

test('начало хода запоминает id сессии CLI для продолжения', async () => {
    const { deps, calls } = harness();
    const runTurn = create(deps);
    const events = [];
    await runTurn({ target: { id: 'opencode-local' }, prompt: 'the question', sessionId: 's1' }, (event) => events.push(event), async (ctx) => {
        ctx.begin('cli-42');
    });
    assert.deepEqual(calls.cliSessions, [['s1', 'opencode-local', 'cli-42']]);
    assert.equal(events.some((event) => event.type === 'error'), false);
});

test('подхваченный ход не пишет вопрос второй раз и дописывает ту же строку ответа', async () => {
    const { deps, calls } = harness({
        lastUser: { position: 5, text: 'the question', model: 'pi/fable', effort: 'high', mode: 'Chat' },
        lastAssistant: { position: 6, text: 'the answer' },
        cliSession: 'cli-1',
    });
    const runTurn = create(deps);
    let ctx = null;
    await runTurn({ target: { id: 'pi-local' }, sessionId: 's1', resume: true }, () => {}, async (context) => { ctx = context; });

    // вопрос в базе уже есть — второй раз он не пишется
    assert.equal(calls.exchanges.length, 0);
    assert.equal(ctx.userPosition, 5);
    // ответ хода пришёл до падения сервера — он тот же, и учёт ложится на него
    assert.equal(ctx.answer, 'the answer');
    assert.equal(ctx.assistantPosition, 6);
    assert.equal(calls.finished.length, 1);
    assert.equal(calls.finished[0].meta.assistantPosition, 6);
    // модель и усилие хода — из его строки вопроса, а не из пустого запроса
    assert.equal(calls.finished[0].meta.model, 'pi/fable');
    // суждение о ходе читает тот же вопрос, что и ход
    assert.equal(calls.judged[0].request, 'the question');
    // своя сессия CLI нужна для продолжения хода
    assert.equal(ctx.cliSessionId, 'cli-1');
});

test('подхват хода без вопроса в базе падает с внятной ошибкой', async () => {
    const { deps, calls } = harness({ lastUser: null });
    const runTurn = create(deps);
    const events = [];
    await runTurn({ target: { id: 'pi-local' }, sessionId: 's1', resume: true }, (event) => events.push(event), async () => {});
    assert.equal(calls.exchanges.length, 0);
    assert.ok(events.some((event) => event.type === 'error' && /no question to resume/.test(event.error)));
});
