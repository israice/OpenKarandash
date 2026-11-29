// Подхват хода, пережившего сервер: новый сервер находит запись в реестре
// живых ходов и дочитывает вывод CLI с того же места.
//
// Главное из живого прогона: CLI успевает закончить работу, пока сервер лежит
// (между падением сервера и его новым стартом проходит около минуты). Такую
// запись выбрасывать нельзя: ответ лежит в файле вывода.
//
// Тест работает в своей временной папке внутри DATA (папка данных сервера не
// отслеживается git), чтобы не трогать настоящие записи живых ходов
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after } = require('node:test');

const ROOT = path.join(__dirname, '..', '..');
const DATA_DIR = path.join('DATA', `.test-reattach-${Date.now().toString(36)}`);
process.env.DATA_DIR = DATA_DIR;

const registry = require('./run-registry.js');
const cliLayer = require('./index.js');

after(() => fs.rmSync(path.join(ROOT, DATA_DIR), { recursive: true, force: true }));

// pid, которого нет: подхват такого хода — это и есть случай «CLI закончился,
// пока сервер лежал»
const DEAD_PID = 2147483647;

function cliWith(seen) {
    return cliLayer.create({
        db: {
            exec() {},
            prepare: () => ({ get: () => undefined, all: () => [], run: () => {} }),
        },
        dbFns: {},
        runTurn: async (params, send, drive) => {
            const ctx = {
                session: params.sessionId, answer: '', errorText: '',
                run: { child: null },
                emit() {}, noteInput() {},
                fail(message) { this.errorText = message; },
            };
            await drive(ctx);
            Object.assign(seen, { answer: ctx.answer, errorText: ctx.errorText, resume: params.resume });
        },
        handoff: { resumeAndHandoff: async () => ({}) },
        turnJudgment: {
            judgeTurn: async () => null, judgeSteps: async () => null,
            classifyFailure: async () => null, knownFailure: () => null,
            shouldNotify: () => ({ send: false }),
        },
        telegramLetters: { reasonText: (reason) => reason },
        runs: { beginTurn() {}, open() {}, close() {}, release() {} },
        desktopSessions: { isEnabled: () => false },
    });
}

test('ход, чей CLI уже закончился, подхватывается по файлу его вывода', async () => {
    const files = registry.newOutput();
    fs.writeFileSync(files.out, 'ответ дошёл\n');
    const entry = {
        sessionId: 'plain-reattach-1', agent: 'pi', family: 'plain', target: 'plain-local',
        cmd: 'cmd', args: [], usageFile: null,
        pid: DEAD_PID, outFile: files.out, errFile: files.err, offset: 0, startedAt: Date.now(),
    };
    registry.save(entry);

    const seen = {};
    const cli = cliWith(seen);
    await cli.reattachLiveRuns();

    assert.equal(seen.resume, true, 'ход подхватывается в режиме resume');
    assert.equal(seen.answer, 'ответ дошёл', 'ответ CLI дочитывается из его файла');
    assert.equal(seen.errorText, '');
    assert.equal(registry.read(entry.sessionId), null, 'запись убрана после подхвата');
});

test('запись без файла вывода убирается, а ход не подхватывается', async () => {
    // файл вывода могли убрать (уборка папки, другой запуск): дочитать нечего,
    // и подхватывать такой ход незачем — он только напоминал бы о себе ошибкой
    const entry = {
        sessionId: 'plain-reattach-2', agent: 'pi', family: 'plain', target: 'plain-local',
        cmd: 'cmd', args: [], usageFile: null,
        pid: DEAD_PID, outFile: null, errFile: null, offset: 0, startedAt: Date.now(),
    };
    registry.save(entry);

    const seen = {};
    const cli = cliWith(seen);
    await cli.reattachLiveRuns();

    assert.equal(seen.resume, undefined, 'без файла вывода подхвата нет');
    assert.equal(registry.read(entry.sessionId), null, 'запись убрана');
});
