// Мастер-процесс кластера: не обслуживает запросы, только форкает воркеры,
// следит за серверными файлами и заменяет воркеры без остановки самого себя.
// Порт и EventSource-соединение с браузером остаются живыми при замене воркеров
// — изменения вступают в силу без отключения сервера (DOCS/decisions/020).
const cluster = require('cluster');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EXIT_LOCK_HELD } = require('./server-lock.js');

module.exports = { runMaster };

function runMaster({ serverFile, pollMs, logExit }) {
    // pid мастера записывается в окружение воркеры получат его при форке:
    // по замку остановка находит всё дерево процессов.
    process.env.SERVER_WATCHDOG_PID = String(process.pid);
    const workers = new Map();      // pid → worker
    let stopping = false;           // идёт остановка: новые воркеры не форкаются
    let restarting = false;         // замена воркеров запрошена

    function spawnWorker() {
        const worker = cluster.fork();
        workers.set(worker.process.pid, worker);
        worker.on('exit', (code, signal) => {
            workers.delete(worker.process.pid);
            if (stopping) return;
            if (code !== 0 && !restarting) {
                console.error(`worker ${worker.process.pid} died (code ${code}) — restarting`);
                spawnWorker();
            }
        });
        return worker;
    }

    // Начальные воркеры — один, потому что SQLite не поддерживает параллельную
    // запись из нескольких процессов. Мастер всё равно заменяет воркёр без
    // остановки самого себя — соединения с браузером не рвутся.
    spawnWorker();

    // Замена всех воркеров без остановки мастера: новый воркёр форкается первым,
    // старый отключается (перестаёт принимать соединения) и уходит после
    // завершения текущих запросов.
    function replaceWorkers() {
        if (restarting) return;
        restarting = true;
        const oldWorkers = [...workers.values()];
        const newWorkers = oldWorkers.map(() => spawnWorker());
        setTimeout(() => {
            for (const w of oldWorkers) w.disconnect();
            restarting = false;
        }, 1000).unref();
    }

    const serverModules = (dir) => {
        try {
            return fs.readdirSync(dir).filter((f) => f.endsWith('-server.js')).map((f) => path.join(dir, f));
        } catch { return []; }
    };
    const watchedFiles = () => {
        try {
            return [
                serverFile,
                ...fs.readdirSync(path.join(process.cwd(), 'PROJECTS')).flatMap((name) => serverModules(path.join(process.cwd(), 'PROJECTS', name))),
                ...serverModules(path.join(process.cwd(), 'SYSTEM')),
                ...fs.readdirSync(path.join(process.cwd(), 'SYSTEM/core')).map((f) => path.join(process.cwd(), 'SYSTEM/core', f)),
                ...fs.readdirSync(path.join(process.cwd(), 'SYSTEM/cli')).map((f) => path.join(process.cwd(), 'SYSTEM/cli', f)),
            ];
        } catch { return [serverFile]; }
    };
    const latestMtime = (files) => files.reduce((max, file) => {
        try { return Math.max(max, fs.statSync(file).mtimeMs); } catch { return max; }
    }, 0);
    let mtime = latestMtime(watchedFiles());

    setInterval(() => {
        if (stopping || restarting) return;
        const current = latestMtime(watchedFiles());
        if (current === mtime) return;
        mtime = current;
        console.log('server file changed — replacing workers without stopping the master...');
        replaceWorkers();
    }, pollMs).unref();

    const shutdown = (why) => {
        logExit(`master got ${why}`);
        stopping = true;
        for (const w of workers.values()) w.disconnect();
        setTimeout(() => process.exit(0), 10000).unref();
    };
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(signal));

    // Если мастер не может стартовать (порт занят), сообщаем кодом, по которому
    // вызывающий понимает, что ждать правок бессмысленно.
    process.on('exit', (code) => {
        if (code === EXIT_LOCK_HELD || code === 3) logExit(`master exit: code=${code}`);
    });
}
