// Передача сторожа свежей копии: когда правят код самого сторожа (или
// server.js), он гасит ребёнка и поднимает новую копию себя.
//
// Два требования к этой передаче, оба из живого случая (DATA/server-exits.log):
//
//  1. Умирающий сторож не поднимает своего ребёнка. Новый сторож поднимет
//     свой, и на порт и замок претендуют двое: проигравший уходит с кодом
//     «замок занят», его ребёнок умирает следом, и проект остаётся лежать.
//  2. Умирающий сторож дожидается, пока свежая копия поднимется. Уйдя сразу
//     после смерти ребёнка, он не поднимет новую копию никогда — и проект
//     останется лежать.
//
// Лаборатория полная: в temp собирается своё дерево, копируется настоящий
// SYSTEM/core/watchdog.js (ROOT у сторожа считается от своего __dirname),
// замок уводится переменной SERVER_LOCK_FILE — живой сервер и живой сторож
// не затрагиваются. Сервер — заглушка: пишет в штамп свою роль (ребёнок
// сторожа или свежая копия) и отвечает на просьбу о перезапуске, только
// когда её разбудили.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(cond, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (cond()) return true;
        await sleep(50);
    }
    return false;
}

// лаборатория: своё дерево, настоящий сторож, заглушка вместо сервера
function lab() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-handover-'));
    const p = (...x) => path.join(dir, ...x);
    fs.mkdirSync(p('PROJECTS'));
    fs.mkdirSync(p('SYSTEM', 'core'), { recursive: true });
    fs.mkdirSync(p('SYSTEM', 'cli'), { recursive: true });
    for (const name of ['watchdog.js', 'server-lock.js', 'host-deps.js']) {
        fs.copyFileSync(path.join(__dirname, name), p('SYSTEM', 'core', name));
    }
    fs.writeFileSync(p('SYSTEM', 'cli', 'target.js'), 'exports.x = 1;\n');
    fs.writeFileSync(p('server.js'), [
        'const fs = require("fs");',
        'fs.appendFileSync(process.env.LAB_STAMP, (process.env.SERVER_CHILD ? "child" : "parent") + " " + process.pid + "\\n");',
        'if (process.send) process.on("message", (m) => {',
        '    if (!m || !m.prepareRestart) return;',
        '    fs.appendFileSync(process.env.LAB_MSG, "prepareRestart\\n");',
        '    if (process.env.LAB_READY === "1") process.send({ readyToRestart: true });',
        '});',
        'setInterval(() => {}, 1000);',
    ].join('\n'));
    fs.writeFileSync(p('dog.js'), [
        'const w = require("./SYSTEM/core/watchdog.js");',
        'w.run({',
        `    serverFile: ${JSON.stringify(p('server.js'))},`,
        // опрос как в server.js (POLL_MS = 400): от частоты опроса зависит,
        // успеет ли сторож заметить смерть ребёнка до следующей правки
        '    pollMs: 400,',
        '    logExit: (m) => require("fs").appendFileSync(process.env.LAB_LOG, new Date().toISOString() + " " + m + "\\n"),',
        '});',
    ].join('\n'));
    return { dir, p, stamp: p('stamps.log'), msg: p('msgs.log'), log: p('dog.log') };
}

// сторож в лаборатории: что он поднимал (штампы) и что писал (журнал)
function startDog() {
    const l = lab();
    const dog = spawn(process.execPath, [l.p('dog.js')], {
        env: {
            ...process.env,
            LAB_STAMP: l.stamp, LAB_MSG: l.msg, LAB_LOG: l.log,
            SERVER_LOCK_FILE: l.p('lock.file'), HOST_DEPS: '0', LAB_READY: '0',
        },
        stdio: 'ignore',
    });
    const starts = () => (fs.existsSync(l.stamp)
        ? fs.readFileSync(l.stamp, 'utf8').split(/\r?\n/).filter(Boolean)
        : []);
    const log = () => (fs.existsSync(l.log)
        ? fs.readFileSync(l.log, 'utf8').split(/\r?\n/).filter(Boolean)
        : []);
    const cleanup = () => {
        for (const line of starts()) {
            const pid = line.split(' ')[1];
            try { execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore' }); } catch { /* уже мёртв */ }
        }
        try { execFileSync('taskkill', ['/PID', String(dog.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* уже мёртв */ }
        try { fs.rmSync(l.dir, { recursive: true, force: true }); } catch { /* Windows держит файл */ }
    };
    return { l, dog, starts, log, cleanup };
}

// момент в журнале, когда сторож передал дело
const handedOverAt = (log) => {
    const line = log.find((entry) => entry.includes('watchdog code changed'));
    return line ? Date.parse(line.split(' ')[0]) : null;
};

test('сторож, передающий дело свежей копии, своего ребёнка не поднимает', async () => {
    const h = startDog();
    try {
        assert.ok(await waitFor(() => h.starts().length >= 1, 15000), 'сторож не поднял ребёнка');

        // правка наблюдаемого файла: сторож спрашивает сервер «можно
        // перезапустить» и ждёт ответа — как при живом ходе. Ответа нет:
        // перезапуск просит, но не делает
        fs.utimesSync(h.l.p('SYSTEM', 'cli', 'target.js'), new Date(), new Date());
        assert.ok(await waitFor(() => fs.existsSync(h.l.msg)
            && fs.readFileSync(h.l.msg, 'utf8').includes('prepareRestart'), 15000),
        'сторож не спросил сервер о перезапуске');

        // правка кода самого сторожа: он гасит ребёнка и передаёт дело свежей копии
        fs.utimesSync(h.l.p('SYSTEM', 'core', 'watchdog.js'), new Date(), new Date());
        assert.ok(await waitFor(() => handedOverAt(h.log()) !== null, 15000), 'сторож не передал дело свежей копии');
        assert.ok(await waitFor(() => h.dog.exitCode !== null || h.dog.signalCode !== null, 20000), 'сторож не закончил передачу');
        await sleep(300); // дать дописаться последним штампам

        const children = h.starts().filter((line) => line.startsWith('child '));
        assert.equal(children.length, 1, `умирающий сторож поднял своего ребёнка: ${h.starts().join(' | ')}`);
    } finally {
        h.cleanup();
    }
});

test('сторож дожидается свежей копии и не трогает сервер после передачи', async () => {
    const h = startDog();
    try {
        assert.ok(await waitFor(() => h.starts().length >= 1, 15000), 'сторож не поднял ребёнка');

        // правка кода самого сторожа — без других правок: сервер занят, ответа
        // на просьбу о перезапуске не будет
        fs.utimesSync(h.l.p('SYSTEM', 'core', 'watchdog.js'), new Date(), new Date());
        assert.ok(await waitFor(() => handedOverAt(h.log()) !== null, 15000), 'сторож не передал дело свежей копии');
        assert.ok(await waitFor(() => h.dog.exitCode !== null || h.dog.signalCode !== null, 20000), 'сторож не закончил передачу');
        await sleep(300); // дать дописаться последним штампам

        const children = h.starts().filter((line) => line.startsWith('child '));
        assert.equal(children.length, 1, `сторож поднял ребёнка после передачи: ${h.starts().join(' | ')}`);

        const exited = h.log().find((entry) => entry.includes('watchdog exit'));
        const waited = Date.parse(exited.split(' ')[0]) - handedOverAt(h.log());
        assert.ok(waited >= 1000, `сторож ушёл сразу, не дождавшись свежей копии: ${waited} мс`);
    } finally {
        h.cleanup();
    }
});
