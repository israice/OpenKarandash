// Родительский процесс: сторож, который перезапускает сервер после правок
// серверных файлов.
//
// Замок от параллельного запуска и остановка сервера живут отдельно
// (SYSTEM/core/server-lock.js) — ими пользуется не только сторож, но и сервер,
// и команда остановки. Здесь только перезапуск.
//
// Почему это отдельный модуль, а не кусок server.js: в проекте работают два
// процесса. Родительский не обслуживает запросы — он только следит за файлами и
// держит дочерний живым, и поднимать его должен он, а не сервер
// (DOCS/decisions/020). Сервер при этом ничего не знает о стороже, кроме двух
// вещей: попросить перезапуск и получить отказ «уже перезапускаюсь».
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const hostDeps = require('./host-deps.js');
const serverLock = require('./server-lock.js');

// код выхода, по которому родительский процесс понимает, чего ждать бессмысленно:
// порт занят. Правкой серверных файлов это не лечится. Второй такой же код —
// «замок занят» — живёт рядом с замком (SYSTEM/core/server-lock.js)
const EXIT_PORT_BUSY = 3;

// корень проекта на два уровня выше: модуль лежит в SYSTEM/core
const ROOT = path.join(__dirname, '..', '..');

// ---------- сторож перезапуска ----------
//
// Node читает файл один раз при старте, поэтому сервер работает в дочернем процессе,
// а родительский следит за server.js и поднимает дочерний заново после правок.
//
// Запускается ли сторож — решает вызывающий (server.js): только в родительском
// процессе и только при включённой живой перезагрузке. В дочернем он не нужен,
// там наоборот нужен замок.
function run({ serverFile, pollMs, logExit }) {
    // папка данных: её раньше заводил модуль карты, а он подключается уже в
    // дочернем процессе. Родительскому она нужна для журнала выключений
    fs.mkdirSync(path.dirname(serverLock.LOCK_FILE), { recursive: true });

    let child = null;
    let restarting = false;    // перезапуск запрошен: ждём от сервера «можно»
    let retryTimer = null;     // отложенный повторный запуск после падения
    let retries = 0;           // сколько раз подряд сервер упал — основа паузы
    let stopping = false;      // идёт остановка: новый сервер не поднимаем

    // сервер подключает через require и серверные модули вне себя самого — их
    // правки тоже должны рестартовать сервер, иначе Node продолжает работать со
    // старой версией из памяти. Список собираем по правилам раскладки, а не руками:
    // перечисленный руками отставал от кода (PROJECTS/Sessions/pages-server.js и
    // SYSTEM/core/* в нём не было, и правка страниц молча не доезжала до сервера).
    //
    // Список перечитывается на каждом замере, а не собирается один раз при старте
    // сторожа: иначе модуль, заведённый уже после запуска, не попадал в него
    // никогда — сервер держал бы его первую версию
    // сутки крутил бы их первую версию, а правки молча не доезжали, потому что
    // Node держит require-кэш до перезапуска процесса. Соседний замер файлов
    // моста читает свой список именно так, и по той же причине
    const serverModules = (dir) => {
        try {
            return fs.readdirSync(dir).filter((f) => f.endsWith('-server.js')).map((f) => path.join(dir, f));
        } catch {
            return []; // не папка или её нет — просто нечего смотреть
        }
    };

    // Ядро (перезапуск процесса): server.js, всё SYSTEM/core и SYSTEM/cli.
    // Node держит require-кэш этих модулей до перезапуска процесса — правки
    // не доезжают без рестарта.
    const coreFiles = () => {
        try {
            return [
                serverFile,
                ...fs.readdirSync(path.join(ROOT, 'SYSTEM/core')).map((f) => path.join(ROOT, 'SYSTEM/core', f)),
                ...fs.readdirSync(path.join(ROOT, 'SYSTEM/cli')).map((f) => path.join(ROOT, 'SYSTEM/cli', f)),
            ];
        } catch {
            return [serverFile];
        }
    };

    // Фиче-модули (горячая перезагрузка без остановки): все *-server.js в
    // PROJECTS/ и SYSTEM/. Сервер перезагружает их через require-кэш,
    // не останавливая процесс (смотри reloadRoutes в server.js).
    const featureFiles = () => {
        try {
            return [
                ...fs.readdirSync(path.join(ROOT, 'PROJECTS')).flatMap((name) => serverModules(path.join(ROOT, 'PROJECTS', name))),
                ...serverModules(path.join(ROOT, 'SYSTEM')),
            ];
        } catch {
            return [];
        }
    };

    const watchedFiles = () => [...coreFiles(), ...featureFiles()];

    // сломанная правка не должна ронять сторожа вместе с сервером:
    // файл с синтаксической ошибкой не запускаем, старый процесс продолжает работать
    const isValid = () => {
        // имя файла в сообщении: без него провал isValid отлаживается перебором
        for (const file of coreFiles()) {
            try {
                execFileSync(process.execPath, ['--check', file], { stdio: 'ignore' });
            } catch {
                console.error(`${file} does not parse — keeping the previous version running`);
                return false;
            }
        }
        return true;
    };

    // момент смерти выбирает не сторож, а сам сервер: он один знает, идёт ли сейчас
    // ход и не начинается ли новый прямо сейчас. Сторож только просит — и ждёт
    // ответа readyToRestart, сколько бы ни длились текущие ходы
    const restart = () => {
        // ложь вернётся в замер: пока isValid не прошёл, срез mtime не потреблён,
        // и та же правка придёт снова (раньше срез съедался до проверки, и правка,
        // попавшая на полузаписанный соседний файл, терялась навсегда — DOCS/decisions/135)
        if (!isValid()) return false;
        if (!child) { start(); return true; } // прошлый процесс упал сам — просто поднимаем заново
        if (restarting) return true; // уже попросили: перезапустимся с последней версией файлов
        restarting = true;
        console.log('server file changed — restarting as soon as the current turns finish...');
        // канал мог закрыться, если процесс умирает прямо сейчас: без колбэка ошибка
        // прилетела бы событием 'error' на child и унесла сторожа вместе с сервером
        child.send({ prepareRestart: true }, () => {});
        return true;
    };

    const start = () => {
        // сервер поднялся — пауза между повторами снова короткая
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        retries = 0;
        child = spawn(process.execPath, [serverFile], {
            stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
            // свой pid ребёнку нужен, чтобы тот записал его в замок: по замку
            // остановка находит всё дерево, а не только сервер
            env: { ...process.env, SERVER_CHILD: '1', SERVER_WATCHDOG_PID: String(process.pid) },
        });

        // Агент из чата правит файлы проекта, в том числе серверные. перезапуск
        // посреди работы убил бы запущенный CLI, поэтому гасим сервер только
        // по его собственному «можно»: к этому мгновению ходов нет, а новые он
        // уже не берёт — раньше между этими двумя событиями была щель, и запрос,
        // отправленный в неё, умирал вместе с процессом
        child.on('message', (message) => {
            if (message && message.readyToRestart) child.kill();
        });

        child.on('exit', (code, signal) => {
            // На Windows kill() — это TerminateProcess: сервер не успевает ничего
            // подчистить, и его замок DATA/server.lock лежит ещё STALE_MS. Запуск
            // следом в эти секунды отказывал «другая копия уже работает». Ребёнок
            // мёртв — значит, его замок заведомо ничей, снимаем его сами (только
            // свой: в файле лежит pid держателя)
            serverLock.release(child.pid);
            child = null;
            // остановка: сервер погашен по команде человека, новый не поднимаем
            // (иначе Ctrl+C поднял бы его снова и страница ожила бы сама)
            if (stopping) {
                logExit('watchdog stopped');
                process.exit(0);
            }
            // Правку самого сторожа ребёнок не исполнит: его код мы только что
            // погасили. Поднимаем новую копию себя и уходим — она берёт порт и
            // замок сама (замок ребёнка мы уже сняли строкой выше) и смотрит за
            // проектом уже своим, свежим списком файлов
            if (respawnSelf) {
                logExit('watchdog code changed — restarting the watchdog itself');
                // пауза перед новой копией: порт и замок только что освободил
                // погашенный ребёнок, а поднявшийся сервер с портом, занятым хоть
                // на секунду, уходит с кодом «порт занят» и уносит сторожа следом
                setTimeout(() => {
                    spawn(process.execPath, [serverFile], { stdio: 'inherit' }).unref();
                    process.exit(0);
                }, 1500);
            }
            logExit(`child exited: code=${code} signal=${signal} restarting=${restarting}`);
            // Своего ребёнка тут не поднимаем: сервер поднимет новая копия
            // сторожа. Два претендента на замок — это гонка: проигравший уходит с
            // кодом «замок занят», а его ребёнок умирает вместе с ним (сторож
            // исчез — сервер умирает следом), и проект остаётся лежать: страница
            // не открывается, и поднять его может только человек
            if (respawnSelf) return;
            if (restarting) {
                restarting = false;
                start();
                return;
            }
            if (signal || code === 0) process.exit(0); // остановлен снаружи или завершился штатно
            // порт занят: правкой серверных файлов это не лечится, ждать нечего. иначе
            // сторож жил бы вечно — крутил опрос файлов и держал cwd проекта, из-за
            // чего папку проекта нельзя переименовать, пока процесс не убьют вручную
            if (code === EXIT_PORT_BUSY || code === serverLock.EXIT_LOCK_HELD) process.exit(code);
            // упал сам (например, ошибка в коде): раньше сторож просто ждал правки
            // серверного файла, и страница оставалась мёртвой минутами — выглядело
            // именно как «перестала запускаться». Теперь поднимаем сервер сами,
            // с растущей паузой: файлы уже проверены на разбор (иначе не
            // перезапускаем — тогда правка придёт по опросу mtime), а повторяющиеся
            // падения не превращаются в плотный цикл
            console.error(`server crashed (code ${code}) — trying again shortly`);
            const delay = Math.min(5000 * (retries++ + 1), 60000);
            retryTimer = setTimeout(() => {
                retryTimer = null;
                if (child || restarting) return; // успели поднять — отмена
                if (!isValid()) return; // файл не разбирается: дождёмся правки по mtime
                start();
            }, delay);
            retryTimer.unref();
        });
    };

    // Родительский процесс — сам серверный код, и его правка (server.js, сам
    // watchdog.js) не доезжает до него самого: Node держит require-кэш до
    // перезапуска процесса. Список watchedFiles перечитывается на каждом
    // замере, но сам список написан в коде этого процесса — сторож, запущенный
    // до правки, её не знает и молча крутит прежнюю версию (так потерялось
    // наблюдение за папкой SYSTEM/cli, и правки коннекторов не доезжали часами,
    // а ход падал на TypeError из кода, которого на диске уже нет).
    //
    // Поэтому за изменениями собственных файлов сторож следит отдельно: увидев
    // их, он гасит ребёнка и поднимает новую копию себя — та берёт и порт, и
    // замок, и смотрит за проектом уже новым списком.
    const ownFiles = () => [__filename, serverFile];

    // непрочитанный файл пропускаем, а не бросаем весь замер: раньше на любую
    // ошибку statSync замер падал целиком и опрос молча выходил из строя навсегда.
    // Достаточно было переименовать любой из watched-файлов (screenshot.js →
    // karandash-server.js) — и сервер до конца дня продолжал крутить старый код
    const latestMtime = (files) => files.reduce((max, file) => {
        try {
            return Math.max(max, fs.statSync(file).mtimeMs);
        } catch {
            return max; // файла нет — его правку всё равно поймает соседний
        }
    }, 0);
    let mtimeCore = latestMtime(coreFiles());
    let mtimeFeature = latestMtime(featureFiles());
    let ownMtime = latestMtime(ownFiles());

    // Горячая перезагрузка фиче-маршрутов: сторож шлёт серверу reloadRoutes,
    // сервер перезагружает require-кэш и таблицу маршрутов без остановки.
    const reloadFeatureRoutes = () => {
        if (!child) return;
        child.send({ reloadRoutes: true }, () => {});
    };
    // true — ребёнок погашен, и в его обработчике exit поднимается новая копия
    // сторожа. Флаг живёт вне restart(), потому что гасит он сам ребёнка.
    // Пока флаг стоит, сторож сервером больше не управляет: иначе он поднимет
    // своего ребёнка, пока новая копия поднимает свой, и на порт и замок
    // претендуют двое — проигравший уходит с кодом «замок занят» и уносит
    // проект с собой
    let respawnSelf = false;

    setInterval(() => {
        // дело уже у новой копии: своего ребёнка не поднимаем
        if (respawnSelf) return;
        // сначала собственный код сторожа: перезапуск ребёнка его не обновляет,
        // и без этой проверки правка watchdog.js не доезжала бы никогда
        const currentOwn = latestMtime(ownFiles());
        if (currentOwn !== ownMtime) {
            // срез потребляем только при успехе: провалившийся isValid()
            // оставляет правку несъеденной, и замер придёт к ней снова
            if (isValid() && child) {
                ownMtime = currentOwn;
                console.log('the watchdog itself changed — handing over to a fresh copy...');
                respawnSelf = true;
                child.kill();
                return;
            }
            if (isValid() && !child) { // прошлый процесс упал — поднимаем с новым кодом
                ownMtime = currentOwn;
                start();
            }
            return;
        }

        const currentCore = latestMtime(coreFiles());
        if (currentCore !== mtimeCore) {
            if (restart()) mtimeCore = currentCore;
        }

        const currentFeature = latestMtime(featureFiles());
        if (currentFeature !== mtimeFeature) {
            reloadFeatureRoutes();
            mtimeFeature = currentFeature;
        }
    }, pollMs);

    process.on('exit', (code) => logExit(`watchdog exit: code=${code}`));

    // Ctrl+C — кнопка «стоп» для сервера. Раньше сторож гасил ребёнка и сразу
    // выходил: обработчик 'exit' ребёнка, который снимает замок, не успевал
    // отработать, и следующий запуск отказывал «замок держит другой сервер»,
    // хотя никто не работал (DOCS/decisions/125). Теперь ждём смерти ребёнка
    // и уходим после неё — тогда и порт свободен, и замок снят.
    const shutdown = (why) => {
        logExit(`watchdog got ${why}`);
        stopping = true;
        if (!child) {
            process.exit(0);
            return;
        }
        const dead = child;
        dead.kill('SIGTERM');
        // ребёнок не умер (завис) — уходим, но замок снимаем сами
        setTimeout(() => {
            if (dead.exitCode === null && dead.signalCode === null) dead.kill('SIGKILL');
            serverLock.release(dead.pid);
            process.exit(0);
        }, 10000).unref();
    };
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(signal));

    // На Windows сигнала с клавиатуры может и не быть: консоль переходит в сырой
    // режим, и Ctrl+C перестаёт превращаться в событие — сторож живёт вечно.
    // Программный сигнал (GenerateConsoleCtrlEvent) при этом проходит. Поэтому
    // слушаем клавиатуру сами: в сыром режиме Ctrl+C приходит байтом 0x03
    // независимо от того, что сделали с консолью до нас. Режим переустанавливаем
    // раз в секунду — переключение false→true нужно, иначе setRawMode(true) при
    // уже «своём» сыром режиме ничего не делает
    if (process.platform === 'win32' && process.stdin.isTTY) {
        const arm = () => { try { process.stdin.setRawMode(false); process.stdin.setRawMode(true); } catch { /* консоль отобрали */ } };
        arm();
        process.stdin.resume();
        process.stdin.on('data', (chunk) => { if (chunk.includes(3)) shutdown('Ctrl+C (raw stdin)'); });
        setInterval(arm, 1000).unref();
    }

    // Системные зависимости хоста (git, python): чего нет — ставится,
    // SYSTEM/core/host-deps.js. HOST_DEPS=0 в .env выключает проверку.
    // Агентский CLI туда не входит: его подключает человек кнопкой в Settings
    if (process.env.HOST_DEPS !== '0') hostDeps.ensureHost();
    start();
}

// Замок от параллельного запуска живёт отдельно (SYSTEM/core/server-lock.js):
// им пользуются и сервер, и команда остановки, и он не про перезапуск. Здесь
// остаётся только то, что читает родительский процесс, — код его выхода
module.exports = { run, EXIT_PORT_BUSY };
