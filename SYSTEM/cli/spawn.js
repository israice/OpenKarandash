// Запуск и остановка процессов CLI: единственное место в проекте, где процесс
// физически создаётся. Коннекторы (SYSTEM/cli/pi.js) сюда ходят и больше ни
// к чему не прикасаются: их контракт — (Promise, onLine, onSpawn с .kill()).
//
// Локальный запуск живёт вне сервера: процесс отпускается (detached), а его
// вывод пишется в файлы под DATA/runs/ и читается оттуда. Труба умирает вместе
// с сервером, а файл переживает перезапуск — ход CLI не умирает вместе с
// проектом, и новый сервер подхватывает его по реестру живых ходов
// (SYSTEM/cli/run-registry.js, DOCS/decisions/141).
//
// exec-bridge: удалённый spawn, когда сам server.js в контейнере. Пока сервер
// работает на голом хосте, ничего не меняется — spawn() остаётся локальным.
// EXEC_MODE=remote включает пилот из DOCS/decisions/037: тот же вызов уходит
// HTTP-запросом к exec-bridge (exec-bridge/server.py, живёт на хосте) с тем же
// внешним контрактом, и коннектор не знает, локальный это spawn или поход через
// мост.
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const registry = require('./run-registry.js');
const { create: createReader } = require('./output-reader.js');

// Кнопка Stop гасила только тот процесс, который мы породили сами, и этого мало:
// на Windows потомки убитого процесса сигнала не получают и живут дальше. Поэтому
// гасим всё дерево taskkill /T. (У коннектора была ещё WSL-цель, где процесс жил
// в отдельном PID-namespace и его надо было гасить изнутри виртуалки — цели нет.)
function killTree(child) {
    if (process.platform === 'win32' && child.pid) {
        // /T — вместе с потомками, /F — принудительно: сигналов на Windows нет
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
            .on('error', () => {}); // процесс мог завершиться сам, пока мы собирались
    }
    child.kill();
}

// то же самое, но по одному pid: после перезапуска сервера у него нет ручки на
// процесс, а pid остался (он в реестре живых ходов)
function killByPid(pid) {
    if (!pid) return;
    if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
            .on('error', () => {});
    }
    try { process.kill(pid, 'SIGKILL'); } catch { /* процесса уже нет */ }
}

// жив ли процесс: проверка по pid нужна подхвату хода после перезапуска сервера
function processAlive(pid) {
    if (!pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

const EXEC_MODE = process.env.EXEC_MODE || null;
const EXEC_BRIDGE_URL = (process.env.EXEC_BRIDGE_URL || 'http://host.docker.internal:8789').replace(/\/+$/, '');

// Сколько молчать, прежде чем считать ход зависшим. Молчание CLI — не ошибка
// само по себе: модель думает, инструмент работает (bash-с шагом в 5 минут —
// обычное дело). Порог стоит выше самой долгой legit-тишины и заменяется
// STALL_TIMEOUT_MS в .env.
//
// Зачем он нужен: провайдерский лимит openrouter CLI переживает молча.
// Он не печатает события в поток (значит, лента не получает ни ошибки, ни
// конца хода), не отдаёт код возврата и не пишет в stderr — запрос висит, и
// ход остаётся «идущим» на все часы PI_ASK_TIMEOUT_MS, пока клиент не
// догадается нажать Stop. Проверено вживую: после «Rate limit exceeded:
// free-models-per-day-stealth» в логе CLI не было ни строки следующие полчаса,
// сессия так и осталась активной.
//
// Текст ошибки намеренно называет лимит: по нему суждение о поломке хода
// (failure-judgment.js, критерий limit) кладёт пару агент+модель в кулдаун до
// конца суток UTC — следующий ход не полезет в ту же исчерпанную модель.
const STALL_MS = Number(process.env.STALL_TIMEOUT_MS) || 10 * 60 * 1000;
const STALL_TEXT = (ms) => `No output from the CLI for ${Math.round(ms / 1000)}s — the turn is stuck. Most often the model provider's rate limit or daily quota is exhausted (openrouter: "Rate limit exceeded"), and the CLI keeps the request hanging instead of failing it.`;
const EXEC_BRIDGE_TOKEN = process.env.EXEC_BRIDGE_TOKEN || '';

// как часто смотрим файл вывода: чаще не надо (события CLI идут редко), а реже —
// лента отстаёт от хода
const POLL_MS = 50;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function execBridgeHeaders() {
    return EXEC_BRIDGE_TOKEN ? { Authorization: `Bearer ${EXEC_BRIDGE_TOKEN}` } : {};
}

function execViaBridge(cmd, args, { timeoutMs, stallMs, onLine, onSpawn } = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(`${EXEC_BRIDGE_URL}/exec`);
        const payload = JSON.stringify({ cmd, args, timeoutMs });
        const req = http.request({
            hostname: url.hostname,
            port: url.port || 80,
            path: url.pathname,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...execBridgeHeaders() },
        });

        // тот же сторож молчания, что и у локального spawn: мост шлёт события
        // построчно, и любая строка (event.type === 'line') доказывает, что
        // процесс жив. Без него зависший по лимиту ход ждал бы на мосте все
        // timeoutMs точно так же
        const stallAfter = Number(stallMs) > 0 ? Number(stallMs) : STALL_MS;
        let stallTimer = setTimeout(onStall, stallAfter);
        const fed = () => {
            clearTimeout(stallTimer);
            stallTimer = setTimeout(onStall, stallAfter);
        };
        function onStall() {
            if (finished) return;
            done(new Error(STALL_TEXT(stallAfter)));
            req.destroy();
            fakeChild.kill();
        }

        // мост сам применяет timeoutMs к процессу — это лишь страховка на случай,
        // если сам HTTP-запрос к мосту повиснет (сеть недоступна, мост завис)
        if (timeoutMs) {
            req.setTimeout(timeoutMs + 30_000, () => {
                req.destroy(new Error(`exec-bridge did not respond within ${Math.round(timeoutMs / 1000)}s (+30s grace)`));
            });
        }

        // тот же контракт onSpawn(child)/child.kill(), что и у локального spawn —
        // Stop (killTree) не знает и не должен знать, что цель удалённая
        const fakeChild = {
            __stoppedByUser: false,
            __runId: null,
            kill() {
                this.__stoppedByUser = true;
                if (!this.__runId) { req.destroy(new Error('Stopped by the user')); return; } // мост ещё не ответил started
                const killUrl = new URL(`${EXEC_BRIDGE_URL}/exec/${this.__runId}/kill`);
                http.request({ hostname: killUrl.hostname, port: killUrl.port || 80, path: killUrl.pathname, method: 'POST', headers: execBridgeHeaders() })
                    .on('error', () => {}) // мост мог уже погасить процесс сам — обычная гонка со Stop
                    .end();
            },
        };
        onSpawn?.(fakeChild);

        let stdout = '';
        let finished = false;
        const done = (err, value) => {
            if (finished) return;
            finished = true;
            clearTimeout(stallTimer);
            err ? reject(err) : resolve(value);
        };

        req.on('error', (err) => {
            done(fakeChild.__stoppedByUser ? new Error('Stopped by the user') : new Error(`exec-bridge unreachable: ${err.message}`));
        });

        req.on('response', (res) => {
            if (res.statusCode >= 400) {
                let body = '';
                res.on('data', (c) => { body += c; });
                res.on('end', () => done(new Error(body.trim() || `exec-bridge returned ${res.statusCode}`)));
                return;
            }
            // NDJSON: одна строка — одно событие (started/line/done), см. exec-bridge/README.md
            let tail = '';
            res.on('data', (chunk) => {
                tail += chunk;
                let cut;
                while ((cut = tail.indexOf('\n')) !== -1) {
                    const raw = tail.slice(0, cut);
                    tail = tail.slice(cut + 1);
                    if (!raw.trim()) continue;
                    let event;
                    try { event = JSON.parse(raw); } catch { continue; }
                    if (event.type === 'started') fakeChild.__runId = event.runId;
                    else if (event.type === 'line') { fed(); onLine ? onLine(event.text) : (stdout += event.text + '\n'); }
                    else if (event.type === 'done') {
                        if (event.timedOut) return done(new Error(`Timed out (${Math.round((timeoutMs || 0) / 1000)}s)`));
                        if (event.code === 0) return done(null, stdout);
                        done(new Error(fakeChild.__stoppedByUser ? 'Stopped by the user' : ((event.stderr || '').trim() || `CLI exited with code ${event.code}`)));
                    }
                }
            });
            res.on('end', () => done(new Error('exec-bridge closed the connection before finishing')));
        });

        req.end(payload);
    });
}

// Локальный запуск: процесс отпущен (detached) и пишет в файлы, сервер читает
// их оттуда. Он переживает смерть сервера — ход CLI не должен умирать вместе с
// проектом, который его запустил (DOCS/decisions/141).
function runLocal(cmd, args, { timeoutMs, stallMs, onLine, onSpawn } = {}) {
    return new Promise((resolve, reject) => {
        const files = registry.newOutput();
        const outFd = fs.openSync(files.out, 'w');
        const errFd = fs.openSync(files.err, 'w');
        const child = spawn(cmd, args, {
            windowsHide: true,
            // своя группа процессов: смерть сервера CLI не задевает
            detached: true,
            stdio: ['ignore', outFd, errFd],
        });
        fs.closeSync(outFd);
        fs.closeSync(errFd);
        child.unref();

        const reader = createReader({ outFile: files.out, errFile: files.err, onLine, collect: !onLine });
        // файлы вывода: пока ход идёт, они его; коннектор забирает их себе
        // (запись в реестре) и убирает, когда ход закончился
        child.__run = { outFile: files.out, errFile: files.err };
        child.__keepFiles = false;
        onSpawn?.(child);

        const stallAfter = Number(stallMs) > 0 ? Number(stallMs) : STALL_MS;
        let finished = false;
        let stallTimer = setTimeout(onStall, stallAfter);
        const timer = setTimeout(onTimeout, timeoutMs);

        const done = (err, value) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            clearTimeout(stallTimer);
            reader.close();
            if (!child.__keepFiles) {
                registry.removeFiles({ outFile: files.out, errFile: files.err });
            }
            err ? reject(err) : resolve(value);
        };

        // сторож молчания: ни байта от процесса за stallMs — считаем ход
        // зависшим и гасим дерево. Тишина CLI сама по себе нормальна (модель
        // думает, инструмент работает), поэтому порог большой, и любая прожитка
        // его сдвигает.
        const fed = () => {
            if (finished) return;
            clearTimeout(stallTimer);
            stallTimer = setTimeout(onStall, stallAfter);
        };
        function onStall() {
            if (finished) return;
            killTree(child);
            done(new Error(STALL_TEXT(stallAfter)));
        }
        function onTimeout() {
            if (finished) return;
            killTree(child);
            done(new Error(`Timed out (${Math.round(timeoutMs / 1000)}s)`));
        }

        child.on('error', (err) => {
            done(new Error(err.code === 'ENOENT' ? `${cmd} not found` : err.message));
        });

        (async () => {
            while (!finished) {
                if (reader.poll()) { fed(); continue; }
                if (child.exitCode !== null || child.signalCode !== null) {
                    reader.poll(); // последние байты, написанные перед уходом процесса
                    reader.flush(); // последняя строка без перевода строки — тоже часть вывода
                    break;
                }
                await sleep(POLL_MS);
            }
            if (finished) return;
            const code = child.exitCode;
            if (code === 0) done(null, reader.stdout());
            else done(new Error(child.__stoppedByUser ? 'Stopped by the user' : (reader.stderr().trim() || `CLI exited with code ${code}`)));
        })().catch((error) => done(error));
    });
}

// Чтение вывода процесса, который пережил сервер: новый сервер узнаёт о нём по
// реестру живых ходов и читает файл с того места, где остановился прежний.
// Пока процесс жив, followFile ждёт; когда он умер — дочитывает остаток и
// возвращает состояние чтения.
function followFile({ outFile, errFile, offset = 0, pid, onLine, stallMs, timeoutMs }) {
    return new Promise((resolve, reject) => {
        // ответом считается весь вывод процесса, когда построчного разбора нет
        // (семейство plain): без collect он был бы пустым
        const reader = createReader({ outFile, errFile, startAt: offset, onLine, collect: !onLine });
        const stallAfter = Number(stallMs) > 0 ? Number(stallMs) : STALL_MS;
        let finished = false;
        let stallTimer = setTimeout(onStall, stallAfter);
        const timer = setTimeout(onTimeout, timeoutMs);

        const done = (err) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            clearTimeout(stallTimer);
            reader.close();
            err ? reject(err) : resolve({ lineEnd: reader.lineEnd(), stdout: reader.stdout(), stderr: reader.stderr() });
        };
        const fed = () => {
            if (finished) return;
            clearTimeout(stallTimer);
            stallTimer = setTimeout(onStall, stallAfter);
        };
        function onStall() {
            if (finished) return;
            killByPid(pid);
            done(new Error(STALL_TEXT(stallAfter)));
        }
        function onTimeout() {
            if (finished) return;
            killByPid(pid);
            done(new Error(`Timed out (${Math.round((timeoutMs || 0) / 1000)}s)`));
        }

        (async () => {
            while (!finished) {
                if (reader.poll()) { fed(); continue; }
                if (!processAlive(pid)) {
                    reader.poll(); // последние байты, написанные перед уходом процесса
                    reader.flush(); // последняя строка без перевода строки — тоже часть вывода
                    break;
                }
                await sleep(POLL_MS);
            }
            done(null);
        })().catch((error) => done(error));
    });
}

// run(cmd, args, { timeoutMs, stallMs, onLine, onSpawn }) — все ветви (локальная,
// мост, desktop) отдают одно и то же: stdout строкой, если onLine не задан, и по
// одной строке в onLine, если задан. Таймаут, сторож молчания и Stop — тоже одни и те же
function run(cmd, args, { timeoutMs, stallMs, onLine, onSpawn, desktopSessionId } = {}) {
    if (desktopSessionId) {
        const desktop = require('../core/desktop-manager.js');
        return desktop.exec(desktopSessionId, [desktop.opencodeBin, ...args], desktop.workspace, {
            timeoutMs, onLine, onSpawn,
        });
    }
    if (EXEC_MODE === 'remote') return execViaBridge(cmd, args, { timeoutMs, stallMs, onLine, onSpawn });

    return runLocal(cmd, args, { timeoutMs, stallMs, onLine, onSpawn });
}

module.exports = { run, killTree, killByPid, processAlive, followFile };
