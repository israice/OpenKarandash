// Агентский слой: кого зовём, кем это помнится и что делаем, когда
// исполнитель оборвался.
//
// Один контракт на все CLI (DOCS/decisions/017): коннектор отличается от соседнего
// только тем, как он запускает свой процесс и как разбирает вывод. Снаружи все они
// отвечают одинаково, поэтому маршруты /api/agent/* не знают, какой CLI за ними
// стоит, а новый коннектор добавляется строкой в таблице CONNECTORS, а не копией
// роутов.
//
// Коннектор тут один на всех — any.js, — и он работает с любым словом, каким
// назовут CLI (SYSTEM/cli-agents.js: список приходит с сайта и меняется).
// Таблица CONNECTORS поэтому не перечисляет CLI, а хранит уже созданные
// коннекторы: по имени, которое человек выбрал в строке выбора сессии.
// Один коннектор на слово — тоже граница: состояние подключения и кулдаун
// принадлежат именно этому CLI, и общий коннектор на всех смешал бы их между
// собой. Слово, для которого коннектора ещё нет, создаётся на лету и попадает
// в таблицу, поэтому подключить и позвать можно любое имя из списка.
//
// Агент по умолчанию — тот, чей коннектор ведёт ход, когда сессия ничего не
// говорит о своём CLI: пустой target или target удалённого коннектора
// (DOCS/decisions/075, 078, 094 — в проекте остался только pi)
const any = require('./any-cli.js');
const cooldown = require('./cooldown.js');
const outsideBrowser = require('./outside-browser.js');
const registry = require('./run-registry.js');
const { processAlive } = require('./spawn.js');
const { isDailyLimit } = require('./daily-limit.js');

// Модель считается бесплатной, если в конце имени есть суффикс :free / -free / /free
// (так OpenRouter помечает бесплатные модели). Fallback при лимите берёт только
// такие модели — плату за чужой счёт не списываем.
const isFreeModel = (model) => {
    const name = (String(model || '').split('/').pop() || '').trim();
    return /(:free|-free|\/free)$/i.test(name);
};

const DEFAULT_AGENT = 'pi';

// Слаг CLI → его имя, наполняется созданием коннектора. Живёт на уровне модуля
// ради одного потребителя: слой базы (sessions-db.js) открывается раньше
// коннекторов и зовёт agentNameByTarget при записи каждой строки, поэтому
// функция должна быть доступна и до create()
const namesBySlug = new Map();

// Какой CLI вёл сессию, видно по её target: id цели коннектора начинается с
// его слиги (SYSTEM/cli/any.js). Сессии удалённых коннекторов (opencode-windows)
// отдают DEFAULT_AGENT — их target никто не узнает, а история читается целиком.
// Чистая функция строки: ею пользуется и слой базы, который подключается раньше
// коннекторов
function agentNameByTarget(targetId) {
    if (!targetId) return DEFAULT_AGENT;
    return namesBySlug.get(String(targetId).split('-')[0]) || DEFAULT_AGENT;
}

function targetIdForAgent(name) {
    return `${any.slugOf(name)}-local`;
}

// create({ db, dbFns, runTurn, handoff, turnJudgment, telegramLetters, runs }):
//   db         — handle базы сессий (кулдаун кладёт записи в общую с ним базу)
//   dbFns      — функции записи сообщений, которые нужны коннектору
//   runTurn    — общая обвязка хода (SYSTEM/core/run-turn.js)
//   handoff    — продолжение сессии и пересказ истории (SYSTEM/core/handoff.js)
//   turnJudgment — необязательные локальные метаданные хода (SYSTEM/core/turn-judgment.js)
//   telegramLetters — слова для человека о поломке (telegram-letters-server.js)
//   runs       — реестр идущих ходов: «сервер уже уходит» знаем только он
//
// turnJudgment берём под тем именем, каким его передаёт server.js: с прошлым
// именем judgment в разборе аргументов он был undefined во всём этом слое,
// и суждение уезжало вместе с ходом.
//
// Сборка слоя целиком, а не только таблица коннекторов, потому что части связаны
// одной логикой: ход начинается здесь и идёт в коннектор по имени, а память о
// поломке — рядом с ним. Разложить это по файлам можно было бы, но тогда каждая
// часть брала бы половину соседней через require.
function create({ db, dbFns, runTurn, handoff, turnJudgment, telegramLetters, runs, desktopSessions, listSessions }) {
    const deps = { runTurn, resumeAndHandoff: handoff.resumeAndHandoff, db: dbFns, desktopSessions };
    const agents = {};

    function byName(name) {
        const key = String(name || '').trim();
        if (!agents[key]) {
            agents[key] = any.create(deps, key);
            namesBySlug.set(agents[key].slug, key);
        }
        return agents[key];
    }

    // Память о недоступных исполнителях (DOCS/decisions/071). Записывается поломкой
    // и больше ничего не решает: кого звать — решает человек в строке выбора
    const cooldowns = cooldown.create({ db, reasonText: telegramLetters.reasonText });

    // Ход ведёт тот, кого назвали в строке выбора над сессией, и ровно один раз
    // (DOCS/decisions/097). Подхвата нет: раньше сломанного исполнителя сменял
    // первый подключённый, и тот получал модель мёртвого — «kilo/stealth/
    // space-bunny-alpha» уходило в pi, который такого пути не знает, и ход падал
    // с «Model not found». Слово из уровня CLI уходит в CLI буквально тем же
    // словом: сломалось — человек видит настоящую ошибку и решает сам.
    //
    // started — завелся ли ход вообще (отказ до старта в базу не попадает, и без
    // этого признака отказ не отличить от ответа); failure — ошибка того, кого
    // звали. Разбором причины занимается run-turn сам, здесь она нужна только
    // для памяти о недоступных
    async function ask(name, params, onEvent) {
        let failure = null;
        let started = false;
        const triedModels = new Set();

        // Один запуск хода с заданной моделью. resume=true не пишет вопрос
        // человека во второй раз — runTurn берёт последний вопрос из базы
        // (DOCS/decisions/097).
        const tryModel = async (model, resume) => {
            triedModels.add(model);
            const attempt = { ...params, model, resume };
            await byName(name).ask(attempt, (event) => {
                if (event.type === 'session') started = true;
                if (event.type === 'error') failure = event.error;
                onEvent(event);
            });
            return failure;
        };

        // Первый ход с моделью, которую выбрал человек
        await tryModel(params.model, false);

        if (!failure) return { failure: null, started: true };

        // Не дневной лимит — ошибка не провайдера, fallback не применяем
        if (!isDailyLimit(failure)) {
            const known = turnJudgment && typeof turnJudgment.knownFailure === 'function'
                ? turnJudgment.knownFailure(failure)
                : null;
            cooldowns.record(name, null, known?.reason);
            return { failure, started, fallbackModel: null, fallbackFrom: null };
        }

        // Дневной лимит модели: пробуем следующую бесплатную модель того же CLI.
        // Культ в другом CLI не переключаем — человек выбрал этого исполнителя,
        // и только модель меняется на_free из его каталога. Каталог заполняется
        // при подключении CLI (adapter.setModels в agent-routes.js).
        const models = byName(name).getModels() || [];
        const freeModels = models.filter((m) => isFreeModel(m));
        const currentModel = params.model;
        cooldowns.record(name, currentModel, 'limit'); // исчерпанная модель в кулдаун до конца суток

        const currentIndex = freeModels.indexOf(currentModel);
        const startIndex = currentIndex >= 0 ? currentIndex + 1 : 0;

        for (let i = startIndex; i < freeModels.length; i++) {
            const nextModel = freeModels[i];
            if (triedModels.has(nextModel)) continue;

            failure = null;
            await tryModel(nextModel, true); // resume — вопрос не пишется повторно

            if (!failure) {
                return {
                    failure: null,
                    started: true,
                    fallbackModel: nextModel,
                    fallbackFrom: currentModel,
                };
            }

            // Эта модель тоже в лимите — в кулдаун и пробуем следующую
            if (isDailyLimit(failure)) {
                cooldowns.record(name, nextModel, 'limit');
            }
        }

        // Все бесплатные модели того же CLI исчерпаны
        return {
            failure,
            started,
            fallbackModel: null,
            fallbackFrom: currentModel,
        };
    }

    // ход, начатый не из браузера: ответ человека в Telegram продолжает ту же
    // сессию или заводит новую
    const outside = outsideBrowser.create({
        agents,
        agentByName: byName,
        agentNameByTarget,
        ask,
        turnJudgment,
        db: dbFns,
        runs,
        listSessions,
    });

    // Подхват ходов, переживших сервер: CLI живёт вне процесса сервера, и
    // сервер упал — ход продолжается. Новый сервер находит его по реестру живых
    // ходов и читает вывод с того же места, продолжая вести ход в базе
    // (DOCS/decisions/141).
    function reattachLiveRuns() {
        const entries = registry.list();
        registry.sweep(entries); // файлы запусков, чьи записи не сохранились
        for (const entry of entries) {
            if (!processAlive(entry.pid)) {
                registry.remove(entry.sessionId); // процесс умер — подхватывать нечего
                continue;
            }
            // подхват не ждём: ход идёт своим чередом, а следующие подхватываются
            // сразу, а не по его окончании
            byName(entry.agent).attach(entry).catch((error) => {
                console.error(`[cli] the turn ${entry.sessionId} could not be resumed: ${error.message}`);
            });
        }
    }

    return {
        agents,
        cooldowns,
        byName,
        agentNameByTarget,
        ask,
        // ответ человека в личке / новая работа оттуда же
        askOutsideBrowser: outside.ask,
        startOutsideBrowser: outside.startNew,
        // ходы, пережившие сервер: подхват при его старте
        reattachLiveRuns,
    };
}

// Наружу отдаётся и разбор цели сессии: его зовёт слой базы (server.js), и он
// открывается раньше, чем коннекторы созданы
module.exports = { create, agentNameByTarget, targetIdForAgent, DEFAULT_AGENT };
