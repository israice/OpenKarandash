const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after } = require('node:test');

// Реестр живых ходов пишет в DATA/runs: тест работает в своей временной папке
// внутри DATA (папка данных сервера не отслеживается git), чтобы не трогать
// настоящие записи живых ходов
const ROOT = path.join(__dirname, '..', '..');
const DATA_DIR = path.join('DATA', `.test-runs-${Date.now().toString(36)}`);
process.env.DATA_DIR = DATA_DIR;

const { run, followFile, processAlive } = require('./spawn.js');
const { create: createReader } = require('./output-reader.js');
const registry = require('./run-registry.js');

after(() => fs.rmSync(path.join(ROOT, DATA_DIR), { recursive: true, force: true }));

test('локальный запуск отдаёт строки процесса и держит его вывод в файле', async () => {
    const lines = [];
    let child = null;
    const stdout = await run(process.execPath, ['-e', 'console.log("one"); console.log("two");'], {
        timeoutMs: 15000,
        onLine: (line) => lines.push(line),
        onSpawn: (spawned) => { child = spawned; spawned.__keepFiles = true; },
    });
    assert.deepEqual(lines, ['one', 'two']);
    assert.equal(stdout, ''); // с onLine вывод не собирается: его отдают построчно
    assert.ok(child.__run.outFile.endsWith('.out'));
    assert.ok(fs.existsSync(child.__run.outFile));
});

test('последняя строка без перевода строки тоже попадает в вывод', async () => {
    // CLI не обязан кончать вывод переводом строки: последняя строка — часть
    // ответа, а её не должно теряться
    const stdout = await run(process.execPath, ['-e', 'process.stdout.write("no newline")'], { timeoutMs: 15000 });
    assert.equal(stdout, 'no newline');
});

test('последняя строка без перевода строки доходит до разбора', async () => {
    // поток событий CLI: последнее событие может остаться без знака конца
    // строки — иначе ответ хода терялся бы
    const lines = [];
    await run(process.execPath, ['-e', 'process.stdout.write("last line")'], {
        timeoutMs: 15000,
        onLine: (line) => lines.push(line),
    });
    assert.deepEqual(lines, ['last line']);
});

test('вывод процесса читается с того места, где чтение остановилось', () => {
    const files = registry.newOutput();
    fs.writeFileSync(files.out, 'first\n');
    const reader = createReader({ outFile: files.out, errFile: files.err });
    reader.poll();
    assert.equal(reader.lineEnd(), 'first\n'.length);

    // продолжение чтения: строки, которые уже прочитаны, не повторяются
    fs.appendFileSync(files.out, 'second\n');
    const lines = [];
    const next = createReader({
        outFile: files.out, errFile: files.err, startAt: reader.lineEnd(),
        onLine: (line) => lines.push(line),
    });
    next.poll();
    assert.deepEqual(lines, ['second']);
    assert.equal(next.lineEnd(), 'first\nsecond\n'.length);
});

test('подхват читает вывод процесса, который ещё жив', async () => {
    let child = null;
    const running = run(process.execPath, ['-e', 'console.log("first"); setTimeout(() => console.log("second"), 200);'], {
        timeoutMs: 15000,
        onSpawn: (spawned) => { child = spawned; spawned.__keepFiles = true; },
    });
    assert.ok(child.pid, 'процесс не запустился');
    assert.equal(processAlive(child.pid), true);

    // чтение вывода живого процесса — то, чем новый сервер подхватывает ход
    const lines = [];
    const result = await followFile({
        outFile: child.__run.outFile,
        errFile: child.__run.errFile,
        offset: 0,
        pid: child.pid,
        onLine: (line) => lines.push(line),
        timeoutMs: 15000,
    });
    await running;
    assert.deepEqual(lines, ['first', 'second']);
    assert.equal(result.lineEnd, 'first\nsecond\n'.length);
});

test('подхват без построчного разбора отдаёт весь вывод процесса', async () => {
    // семейство plain: потока событий нет, ответом считается весь вывод
    let child = null;
    const running = run(process.execPath, ['-e', 'console.log("plain answer");'], {
        timeoutMs: 15000,
        onSpawn: (spawned) => { child = spawned; spawned.__keepFiles = true; },
    });
    const result = await followFile({
        outFile: child.__run.outFile,
        errFile: child.__run.errFile,
        offset: 0,
        pid: child.pid,
        timeoutMs: 15000,
    });
    await running;
    assert.equal(result.stdout.trim(), 'plain answer');
});

test('реестр живых ходов хранит запись хода и убирает её вместе с файлами', () => {    const files = registry.newOutput();
    const entry = {
        sessionId: 'test-session-1', agent: 'pi', family: 'pi', target: 'pi-local',
        pid: 1, outFile: files.out, errFile: files.err, offset: 0,
    };
    registry.save(entry);
    const found = registry.list().find((one) => one.sessionId === 'test-session-1');
    assert.ok(found);
    assert.equal(found.outFile, files.out);

    registry.remove('test-session-1');
    assert.equal(registry.list().find((one) => one.sessionId === 'test-session-1'), undefined);
    assert.equal(fs.existsSync(files.out), false);
    assert.equal(fs.existsSync(files.err), false);
});

test('процесс CLI переживает смерть процесса, который его запустил', async () => {
    // сервер умирает — ход должен продолжиться. Проверяем на живом процессе:
    // отдельный node запускает CLI и умирает сразу, не дожидаясь его конца
    const pidFile = path.join(ROOT, DATA_DIR, 'cli-pid.txt');
    const runner = path.join(ROOT, DATA_DIR, 'runner.js');
    fs.writeFileSync(runner, `
        const fs = require('fs');
        const { run } = require(${JSON.stringify(path.join(__dirname, '..', 'cli', 'spawn.js'))});
        run(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
            timeoutMs: 60000,
            onSpawn: (child) => fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)),
        });
        process.exit(0);
    `);
    const { execFileSync } = require('node:child_process');
    execFileSync(process.execPath, [runner], { stdio: 'ignore' });

    let pid = 0;
    for (let i = 0; i < 100 && !pid; i++) {
        pid = Number(fs.readFileSync(pidFile, 'utf8')) || 0;
        if (!pid) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(pid, 'процесс CLI не запустился');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(processAlive(pid), true, 'CLI умер вместе с процессом, который его запустил');
    try { process.kill(pid, 'SIGKILL'); } catch { /* процесса уже нет */ }
});
