// Точка входа сервера: только сборка.
//
// Всё, что относится к конкретной теме, живёт в своём модуле и подключается
// здесь одним вызовом create(...): .env и платформа (SYSTEM/core/env.js),
// живая перезагрузка (watch.js), приём запросов (http-server.js, api.js),
// общий слой хода (runs.js, run-turn.js, handoff.js), маршруты агентов и
// сессий и агентский слой (SYSTEM/cli/).
// Серверная половина фичи живёт рядом с фичей и приходит таблицей маршрутов
// (DOCS/decisions/022 — один файл, одна тема; раскладка — DOCS/decisions/017).
//
// При LIVE_RELOAD мастер-процесс не обслуживает запросы — только форкает
// воркеры, следит за серверными файлами и заменяет воркеры без остановки
// самого себя. Воркер обслуживает запросы. Граница проходит через `return`.
// Всё, что нужно только воркеру, подключается после неё: воркеры делят порт
// через кластер, поэтому базу и сокет открывает каждый воркер сам.
const cluster = require('cluster');
const os = require('os');
const env = require('./SYSTEM/core/env.js');
const serverLock = require('./SYSTEM/core/server-lock.js');
const turnJudgment = require('./SYSTEM/core/turn-judgment.js');
const branchPreview = require('./SYSTEM/core/branch-preview.js');
const cliIndex = require('./SYSTEM/cli/index.js');

const ROOT = __dirname;

// .env читается раньше всего: порт, режим перезагрузки и секреты живут в нём.
// Файла нет — создаём его с портом 3001 (env.js), значения из него не перетирают
// то, что уже задано в окружении
env.loadEnv();

const { detectRuntimePlatform, logExit, setEnvValue } = env;

const PORT = Number(process.env.PORT) || 3001;
const LIVE_RELOAD = process.env.NO_RELOAD !== '1';
const POLL_MS = 400; // как часто сверяем время изменения файлов

// ---------- мастер-процесс (кластер) ----------
//
// При LIVE_RELOAD мастер не обслуживает запросы — только форкает воркеры,
// следит за серверными файлами и приправляет воркеры без остановки самого себя.
// Браузер через EventSource соединяется с мастером, поэтому соединение не рвётся
// при замене воркеров. Момент замены выбирает мастер: новые воркеры форкаются
// первыми, старые отключаются (перестают принимать новые соединения) и уходят
// после завершения текущих запросов (DOCS/decisions/020).
if (LIVE_RELOAD && cluster.isMaster) {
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

    // Один воркёр: SQLite не поддерживает параллельную запись из нескольких
// процессов, поэтому не форкаем лишние воркеры. Мастер всё равно заменяет
// воркёр без остановки самого себя — соединения с браузером не рвутся.
    spawnWorker();

    // Замена всех воркеров без остановки мастера: новыеフォкруются первыми,
    // старые отключаются (перестают принимать соединения) и уходят после дренажа.
    function replaceWorkers() {
        if (restarting) return;
        restarting = true;
        const oldWorkers = [...workers.values()];
        const newWorkers = oldWorkers.map(() => spawnWorker());
        // Даём новым воркерам время подняться, потом отключаем старые
        setTimeout(() => {
            for (const w of oldWorkers) w.disconnect();
            restarting = false;
        }, 1000).unref();
    }

    // Опрос времени изменения серверных файлов (та же логика, что в watchdog).
    const fs = require('fs');
    const path = require('path');
    const serverModules = (dir) => {
        try {
            return fs.readdirSync(dir).filter((f) => f.endsWith('-server.js')).map((f) => path.join(dir, f));
        } catch { return []; }
    };
    const watchedFiles = () => {
        try {
            return [
                __filename,
                ...fs.readdirSync(path.join(ROOT, 'PROJECTS')).flatMap((name) => serverModules(path.join(ROOT, 'PROJECTS', name))),
                ...serverModules(path.join(ROOT, 'SYSTEM')),
                ...fs.readdirSync(path.join(ROOT, 'SYSTEM/core')).map((f) => path.join(ROOT, 'SYSTEM/core', f)),
                ...fs.readdirSync(path.join(ROOT, 'SYSTEM/cli')).map((f) => path.join(ROOT, 'SYSTEM/cli', f)),
            ];
        } catch { return [__filename]; }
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
    }, POLL_MS).unref();

    // Остановка мастера: отключаем всех воркеров и выходим
    const shutdown = (why) => {
        logExit(`master got ${why}`);
        stopping = true;
        for (const w of workers.values()) w.disconnect();
        setTimeout(() => process.exit(0), 10000).unref();
    };
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(signal));

    return; // код ниже выполняется только в воркере
}

// ---------- воркеры: сервер ----------

// Замок: второй экземпляр на той же папке подниматься не должен — они делят
// базу, vault и телеграм-токен (DOCS/decisions/001). Мастер передаёт свой pid
// в SERVER_WATCHDOG_PID: по замку остановка находит всё дерево, а не только сервер.
const lock = serverLock.acquire({ watchdogPid: Number(process.env.SERVER_WATCHDOG_PID) || null });
if (!lock.ok) {
    console.error(`Another OpenKarandash server is already holding ${serverLock.LOCK_FILE} (last heartbeat ${Math.round(lock.age / 1000)}s ago).`);
    console.error(serverLock.hintFor(lock.holder));
    process.exit(serverLock.EXIT_LOCK_HELD);
}

// исключение вне обработчика запроса (таймер пересборки карты, колбэк процесса CLI)
// иначе гасит сервер без следа: сторож видит только код выхода, а стек уходит
// в закрытое окно терминала
//
// uncaughtException — состояние процесса неизвестно, падаем. А вот
// unhandledRejection раньше ронял сервер так же: ошибка в фоновой задаче (перебор
// моделей, суждение о ходе, запись в базу) уносила все открытые вкладки с
// «Failed to fetch», хотя виновным был один фоновой вызов. Записываем и живём
// дальше — все пути запросов уже ловят свои ошибки сами (SYSTEM/core/api.js)
process.on('uncaughtException', (error) => {
    logExit(`uncaughtException: ${(error && error.stack) || error}`);
    console.error(error);
    process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    logExit(`unhandledRejection: ${(reason && reason.stack) || reason}`);
    console.error(reason);
});

const graph = require('./PROJECTS/Graph/graph-server.js');

// версия страницы — для подписи в верхнем меню (SYSTEM/topbar.eta): читает её
// модуль версии, он же подставляет меню в страницу (SYSTEM/core/version.js)
const { currentVersion } = require('./SYSTEM/core/version.js');

// телеграм-мост Settings: ему нужен и .env (ключ бота), и способ начать ход
// не из браузера — ответ человека в личке продолжает ту же сессию
const telegram = require('./PROJECTS/Settings/telegram-server.js');
// stop и status нужны мосту затем, что не всякое сообщение из Telegram — это
// поручение: «стоп» и «что там» раньше запускали настоящий ход (DOCS/decisions/054)
const telegramLetters = require('./PROJECTS/Settings/telegram-letters-server.js');

// слой базы — SYSTEM/core/sessions-db.js (DOCS/decisions/022): файл SQLite,
// схема, заготовленные запросы и функции записи сообщений. Подключается здесь,
// после границы процессов: базу открывает только тот, кто её реально читает.
// Таблица агентов живёт в SYSTEM/cli/index.js, поэтому «какой CLI вёл сессию»
// передаётся функцией: она объявлена как function и потому уже доступна
const {
    db, upsertSession, getCliSession, setCliSession, upsertMessage, setMessageToolResult,
    setMessageToolIds, setMessageMode, setMessageInputSent, setMessageExtraMeta, touchSession,
    setSessionThumb, getSessionThumb, setSessionContext, setSessionInfo, setSessionRateLimit,
    setMessageCreatedAt, lastMessageTime, getSessionMeta, getSessionTitle, getLastTurnParams,
    getLastUserTurn, getLastAssistant,
    listSessions, listMessages, sumSessionUsage, countMessages, listToolSteps,
    countToolSteps, getMessageRole, setMessageText, clip, toolResultText, toolResultImages, resetSessions,
    deleteSession, stampEvent, appendRaw, startExchange, extractTitle, sessionTitle, recordStep,
    recordHookStart, recordHookResponse, recordThinking, recordAssistantText, recordNotice,
    recordUnknownPart, recordSystemEvent, recordTopLevelEvent, finishExchange, originOfTarget,
    setDesktop, getDesktop, getStandbyDesktop, setStandbyDesktop, claimStandbyDesktop, clearStandbyDesktop,
} = require('./SYSTEM/core/sessions-db.js').open({
    ROOT, DATA_DIR: graph.DATA_DIR, agentNameByTarget: cliIndex.agentNameByTarget,
});

const desktopManager = require('./SYSTEM/core/desktop-manager.js');
const desktopSessions = require('./SYSTEM/core/desktop-sessions.js').create({
    desktop: desktopManager,
    db: {
        setDesktop, getDesktop,
        getStandbyDesktop, setStandbyDesktop, claimStandbyDesktop, clearStandbyDesktop,
    },
});
void desktopSessions.start().catch((error) => {
    console.error(`[desktop] failed to prepare the standby desktop: ${error.message}`);
});

// карта проекта (vault Obsidian) живёт в PROJECTS/Graph; здесь остаётся только её
// запуск — маршруты папка отдаёт сама (graph.createRoutes в featureRoutes ниже)
const { prepareVault, scheduleMapUpdate } = graph.init({
    listSessions,
    listMessages,
    sessionTitle,
    sumSessionUsage,
    onMapReady: () => { if (watch.clientCount()) watch.notifyClients('map'); },
});

// реестр идущих ходов: им же меряется занятость, им же отвечают запросам
// /api/agent/stop и /api/sessions/attach, им же решается, можно ли серверу
// сейчас умереть. Отпустить телеграм перед смертью — дело моста, а не ядра,
// поэтому он приходит аргументом
const runs = require('./SYSTEM/core/runs.js').create({
    releaseTelegram: () => telegram.stop(),
});

// Пересборка карты под тем именем, под каким её знают остальные (run-turn,
// sessions-routes): звать им «график» не нужно, нужен один способ сказать
// «карта стала неправдой». Занятость ходом знает только сервер, поэтому она
// подставляется здесь, а не спрашивается у каждого зовущего
const map = { scheduleMapUpdate: () => scheduleMapUpdate(() => runs.busyCount() > 0) };

// живая перезагрузка: канал до страницы, её скрипт и опрос коммитов, по которому
// события возникают. Карту он не собирает — этим владеет PROJECTS/Graph: по
// коммиту карта стала неправдой, но собирать её не его дело
const watch = require('./SYSTEM/core/watch.js').create({
    root: ROOT,
    pollMs: POLL_MS,
    onCommit: () => map.scheduleMapUpdate(),
});
const githubUpdater = require('./SYSTEM/core/github-updater.js').create({
    root: ROOT,
    runs,
    notify: (event) => watch.notifyClients(event),
});

// слой CLI и телеграм-мост замыкают друг на друга: ход зовёт подхват исполнителя,
// а мост умеет начать ход не из браузера. Обе ссылки разрешаются в момент вызова —
// к тому моменту, когда что-то зовётся, слой уже собран
let cli = null;
let bridge = null;

const handoff = require('./SYSTEM/core/handoff.js').create({
    getCliSession,
    listMessages,
    clip,
    turnJudgment,
    planPreamble: () => bridge.planPreamble(),
});

const runTurn = require('./SYSTEM/core/run-turn-core.js').create({
    startExchange,
    setMessageMode,
    // без этой функции runTurn нечем записать, что реально ушло модели: ctx.noteInput
    // звал setMessageInputSent.run(...), а её в списке не было, и поле input_sent
    // оставалось пустым во всех ходах, включая живые (DOCS/decisions/092)
    setMessageInputSent,
    setCliSession,
    getCliSession,
    // подхват хода, пережившего сервер: вопрос хода уже записан, второй раз его
    // писать нельзя, а ответ дописывается в ту же строку (DOCS/decisions/141)
    getLastUserTurn,
    getLastAssistant,
    finishExchange,
    // цель хода — источник его строк: сессию можно продолжить другим CLI, а
    // колонка target в sessions при смене не перебивается, и по ней ход
    // подписывался прежним исполнителем (DOCS/decisions/043)
    originOfTarget,
    countToolSteps,
    listToolSteps,
    getSessionTitle,
    recordThinking,
    // без recordNotice пометки хода («продолжил», «остановлен по лимиту»)
    // жили только в ленте до перезагрузки страницы, и три отображения
    // разходились (DOCS/decisions/039)
    recordNotice,
    setMessageText,
    appendRaw,
    clip,
    turnJudgment,
notifyTurnFinished: (letter) => bridge.notifyTurnFinished(letter),
runs,
    map,
    live: watch,
    ensureDesktop: desktopSessions.ensure,
    finalizeDesktop: desktopSessions.finalize,
});

cli = cliIndex.create({
    db,
    dbFns: {
        recordAssistantText, recordStep, setMessageToolResult, appendRaw, clip,
        getSessionTitle, getSessionMeta, getLastTurnParams, listMessages,
    },
    runTurn,
    handoff,
    turnJudgment,
    telegramLetters,
    runs,
    desktopSessions,
});

// хранилище вкладки Flow (PROJECTS/Flow/flow.js) живёт на сервере, а не в
// localStorage браузера — его маршруты подключаются в featureRoutes ниже
bridge = telegram.init({
    setEnvValue,
    ask: cli.askOutsideBrowser,
    startNew: cli.startOutsideBrowser,
    db,
    stop: (sessionId) => runs.stop(sessionId || null),
    // для вопроса опросом (telegram-polls-server.js): спросить можно только живую
    // сессию, а ответ ждёт, пока она освободится
    sessionExists: (id) => Boolean(getSessionTitle.get(id)),
    isRunning: (id) => runs.isRunning(id),
    status: () => ({
        running: runs.activeCount(),
        titles: runs.activeTitles((id) => getSessionTitle.get(id)?.title),
    }),
});

// Сторож исчез — сервер умирает вместе с ним, иначе он остался бы один:
// порт и база заняты, второй экземпляр не поднять (DOCS/decisions/125)
serverLock.dieWithParent(() => telegram.stop());

// Ходы, пережившие сервер: CLI живёт вне процесса сервера, и сервер упал —
// ход продолжается. Новый сервер подхватывает его по реестру живых ходов и
// читает вывод с того же места (DOCS/decisions/141).
cli.reattachLiveRuns();

// сводка по сессиям для списков и панелей — её читают Sessions и маршруты
const sessionList = require('./SYSTEM/core/session-list.js').create({
    listSessions,
    sessionTitle,
    runs,
});

// серверные половины фич: каждая заводит свои таблицы сама и отдаёт готовую
// таблицу маршрутов. server.js их только собирает и не знает, что внутри.
// Список ниже — единственное место, где ядро знает про фичи вообще.
// Вкладка Kanban сейчас чистая UI-заготовка без сервера — своих маршрутов не
// заводит, вид меняется по шагам пользователя (DOCS/decisions/032, отменяет 030 и 021)
const featureRoutes = buildFeatureRoutes();

// ---------- сервер ----------

// Горячая перезагрузка фиче-маршрутов без остановки сервера: мастер заменяет
// воркеры, не прерывая соединений. server.js и SYSTEM/core/* требуют замены
// воркеров, но порт и EventSource-соединение с браузером остаются живыми.
let apiInstance = null;

function buildFeatureRoutes() {
    return {
        ...graph.createRoutes(),
        ...require('./PROJECTS/Flow/flow-server.js').createRoutes({ db }),
        ...require('./PROJECTS/Sessions/pages-server.js').createRoutes({ db, root: ROOT }),
        ...require('./PROJECTS/Page 3/openrouter-cli-agents-server.js').createRoutes({ root: ROOT }),
        ...require('./PROJECTS/Sessions/sessions-server.js').createRoutes({
            sessions: sessionList.sessionSummaries,
            usage: (id) => sumSessionUsage.get(id),
            activeStartedAt: sessionList.activeStartedAt,
        }),
        ...require('./PROJECTS/Karandash/karandash-server.js').createRoutes({ setEnvValue }),
        ...telegram.createRoutes(),
        ...require('./PROJECTS/Book/book-server.js').createRoutes(),
        ...require('./PROJECTS/Settings/settings-server.js').createRoutes(),
        ...require('./SYSTEM/toolbar-icons-server.js').createRoutes({ db }),
        ...require('./SYSTEM/toolbar-buttons-server.js').createRoutes({ db }),
        ...require('./SYSTEM/topbar-server.js').createRoutes({ currentVersion }),
        ...branchPreview.createRoutes({ root: ROOT }),
        ...require('./SYSTEM/core/agent-routes.js').createRoutes({
            agents: { byName: cli.byName, ask: cli.ask },
            cooldowns: cli.cooldowns,
            turnJudgment,
            runs,
        }),
        ...require('./SYSTEM/cli/scan-server.js').createRoutes({ agents: cli.agents }),
        ...require('./SYSTEM/core/sessions-routes.js').createRoutes({
            db: {
                resetSessions, deleteSession, upsertSession, setSessionThumb, getSessionThumb, getMessageRole, setMessageText,
                getSessionMeta, listMessages, sumSessionUsage, getDesktop,
            },
            list: sessionList,
            map,
            runs,
            desktopSessions,
            targetIdForAgent: cliIndex.targetIdForAgent,
        }),
    };
}

function reloadRoutes() {
    try {
        // чистим require-кэш фиче-модулей, чтобы Node подхватил новые версии файлов
        for (const filePath of Object.keys(require.cache)) {
            if (/-server\.js$/.test(filePath) && (filePath.includes('PROJECTS') || filePath.includes('SYSTEM'))) {
                try { delete require.cache[filePath]; } catch { /* пропускаем неудаляемые */ }
            }
        }
        apiInstance.refresh(buildFeatureRoutes());
        console.log('фиче-маршруты перезагружены без остановки сервера');
    } catch (error) {
        console.error(`перезагрузка фиче-маршрутов не удалась, старые маршруты оставлены: ${error && error.message}`);
    }
}

// ---------- сервер ----------

const api = require('./SYSTEM/core/api.js').createApi(featureRoutes);
apiInstance = api;
const server = require('./SYSTEM/core/http-server.js').createServer({
    root: ROOT,
    liveReload: LIVE_RELOAD,
    reload: watch,
    api: api.handler,
    branch: branchPreview,
});

// Горячая перезагрузка маршрутов по сигналу от сторожа.
// Сторож шлёт { reloadRoutes: true } когда меняется файл фичи (*-server.js),
// чтобы сервер применил правку без остановки процесса.
process.on('message', (message) => {
    if (message && message.reloadRoutes) {
        reloadRoutes();
    }
});

// порт ровно один — тот, что записан в .env. соседние не пробуем: вторая копия
// сервера на той же папке дерётся за .sessions.db и .index.db («database is locked»)
// и вслепую перезаписывает vault/
// Код выхода: порт занят. Мастер понимает, что ждать правок бессмысленно.
const EXIT_PORT_BUSY = 3;

server.on('error', (err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    console.error(`Port ${PORT} is busy — the server is most likely already running: http://localhost:${PORT}`);
    console.error('A different port is set with the PORT= line in .env');
    process.exit(EXIT_PORT_BUSY);
});

// слушаем только loopback: порт не открывается для сети, а проверки в коде
// (isLocalRequest, Host, Origin — DOCS/decisions/103) остаются вторым рубежом
// HOST=0.0.0.0 в .env или env задаёт другой адрес (например, для контейнера)
server.listen(PORT, process.env.HOST || '127.0.0.1', () => {
    // prepareVault() синхронна и на этом проекте занимает ~20 с: пока она идёт,
    // event loop занят и сокет никому не отвечает. Поэтому «Сервер запущен»
    // печатается после неё — иначе человек идёт на порт, который молчит,
    // и получает таймаут вместо страницы
    console.log('Building the project map — this takes a few seconds...');
    prepareVault();
    console.log(`Server started: http://localhost:${PORT} (runtime: ${detectRuntimePlatform()})`);

    if (LIVE_RELOAD) {
        watch.start();
        console.log('Auto-reload is on — the page reloads once per commit.');
        githubUpdater.start();
    } else if (process.env.GITHUB_AUTO_UPDATE === '1') {
        console.error('GitHub auto-update requires NO_RELOAD=0 so the server can restart safely.');
    }
});
