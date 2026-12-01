// Коннектор CLI, имя которого мы не знаем заранее.
//
// Список агентов приходит с сайта (SYSTEM/cli-agents.js) и меняется: сегодня в
// нём «Kilo Code», завтра будет что-то ещё. Коннектор на каждое имя заводить
// нельзя — список всё равно обгоняет код, — поэтому здесь один коннектор на
// всех, и он работает с тем словом, которое человек выбрал в строке выбора
// (SYSTEM/model-cascade.js). Слово приходит полем agent в теле запроса и
// разбирается здесь один раз: имя → команда на этой машине → семейство
// протокола → свои флаги запуска и свой разбор потока.
//
// Пять семейств, все пять проверены живьём на этой машине:
//
// - **pi.** `pi --mode json -p …` печатает NDJSON с session,
//   tool_execution_start/end и message_end. Список моделей —
//   `pi --list-models` (таблица с заголовком «provider»). На Windows у pi нет
//   бинарника: `where pi` находит npm-шим pi.cmd, а spawn без shell такой файл
//   не запускает (Node 20.12 отвечает EINVAL) — общий разбор шима ниже снимает
//   и это, и случай kilo.
// - **opencode.** `kilo run "…" --format json --thinking` печатает события с
//   part: text, reasoning, tool_use, step_finish, error. Список моделей —
//   `kilo models`. На этой же схеме говорит сам opencode, от которого kilo
//   произошёл.
// - **plain.** Всё остальное, о чём `--help` не сказал ничего похожего: ход
//   идёт как `run "…"`, ответом считается весь вывод. Шагов и размышлений такой
//   CLI не отдаёт, но работа не теряется.
// - **openclaw.** `openclaw agent --local --json --message-file …` печатает в
//   конце один JSON-объект на весь ход (ответ в payloads, сессия в
//   meta.agentMeta.sessionId), а в stderr — служебный шум. Потока событий нет
//   вовсе, поэтому ответ собирается из объекта целиком, а не построчно.
// - **hermes.** Подкоманды `run` у hermes нет: ход на один промпт делает флаг
//   `-z/--oneshot`, печатающий в stdout только ответ, а учёт (токены, цена,
//   session_id следующего хода) приходит отдельным файлом `--usage-file`.
//   Поэтому он уводился в plain и слал несуществующую команду — см. DOCS/decisions/100.
//
// Семейство определяется один раз на цель и запоминается: `--help` при каждом
// ходе стоил бы целого запуска процесса.
//
// Разбор команды на этой машине — в any-command.js; специфика openclaw и hermes
// — в any-openclaw.js и any-hermes.js; разбор вывода — в any-family.js,
// any-parse.js и turn-continuation.js; запуск процессов — в spawn.js и any-run.js.
const { run } = require('./spawn.js');
const registry = require('./run-registry.js');
const modelPrices = require('../core/model-prices.js');
const { piModels, opencodeModels, boxedModels } = require('./any-parse.js');
const { create: createRun } = require('./any-run.js');
const cliFamily = require('./any-family.js');
const capture = cliFamily.capture;
const { driveToEnd, CONTINUE_PROMPT } = require('./turn-continuation.js');
const { slugOf, resolveCommand, parseVersion, PI_CHAT_TOOLS } = require('./any-command.js');

const { buildArgs: openclawBuildArgs, models: openclawModels } = require('./any-openclaw.js');
const { buildArgs: hermesBuildArgs, models: hermesModels } = require('./any-hermes.js');

const ASK_TIMEOUT_MS = Number(process.env.CLI_ASK_TIMEOUT_MS) || Number(process.env.PI_ASK_TIMEOUT_MS) || 3_600_000;
const DETECT_TIMEOUT_MS = 15000;
const MODELS_TIMEOUT_MS = 30000;

// Заглушка уборки для семейств, у которых промпт лежит прямо в аргументах:
// файла не было — чистить нечего
const noop = () => {};

// create(deps, name): deps — как у всех коннекторов (runTurn,
// resumeAndHandoff, db), name — слово из списка CLI, выбранное человеком.
// Контракт наружу прежний (targets/detect/version/models/activate/connected/
// ask), поэтому маршруты /api/agent/* одинаковы для любого имени
function create(deps, name) {
    const { runTurn, resumeAndHandoff, db, desktopSessions } = deps;
    const slug = slugOf(name);
    const desktopOpenCode = slug === 'opencode' && desktopSessions?.isEnabled();

    // жизнь процесса CLI во время хода: запуск с записью в реестр живых ходов,
    // разбор вывода по семействам и подхват хода, пережившего сервер
    const turn = createRun({ name, db, runTurn });

    let activeTarget = null;
    let modelsList = null; // каталог моделей активного CLI, заполняется при connect

    const cli = (target, args, options) => run(target.cmd, [...target.args, ...args], {
        ...options,
        desktopSessionId: target.desktopSessionId,
    });

    const captureTarget = async (target, args, timeoutMs = 20000) => {
        if (!target.desktopSessionId) return capture(target, args, timeoutMs);
        try {
            return await cli(target, args, { timeoutMs });
        } catch (error) {
            return error.message || String(error);
        }
    };

    // Семейство протокола — навсегда для этой цели: спрашивать `--help` на
    // каждом ходе означало бы платить целый запуск процесса за ничего.
    // OpenCode desktop проверяется через тот же exec-мост, что и сами ходы.
    const families = cliFamily.create(captureTarget);

    // id цели — с префиксом-слигой: все цели идут в общую колонку sessions.target,
    // и по нему agentNameByTarget (SYSTEM/cli/index.js) понимает, чьим был ход
    function targets() {
        if (desktopOpenCode) {
            return [{
                id: `${slug}-local`,
                label: `${name} (Linux desktop)`,
                cmd: String(process.env.DESKTOP_OPENCODE_BIN || 'opencode').trim() || 'opencode',
                args: [],
                desktop: true,
            }];
        }
        const command = resolveCommand(name);
        if (!command) return [];
        return [{ id: `${slug}-local`, label: name, cmd: command.cmd, args: command.args }];
    }

    async function resolveTarget(id, sessionId) {
        const target = targets().find((candidate) => candidate.id === id);
        if (!target) return null;
        if (!target.desktop) return target;
        const desktopSessionId = await desktopSessions.desktopIdFor(sessionId || null);
        if (!desktopSessionId) return null;
        return { ...target, desktopSessionId };
    }

    async function familyOfTarget(target) {
        return families.of(target);
    }

    // как запускать ход именно у этого CLI: его семейство и его флаг прав
    function launchFlags(target) {
        return families.flags(target);
    }

    async function detectInstalls(sessionId) {
        if (desktopOpenCode) {
            const candidate = targets()[0];
            const target = await resolveTarget(candidate.id, sessionId);
            if (!target) throw new Error(`No desktop is available for ${name}`);
            return [{
                id: target.id,
                label: target.label,
                version: parseVersion(await cli(target, ['--version'], { timeoutMs: DETECT_TIMEOUT_MS })),
            }];
        }
        const checks = await Promise.allSettled(targets().map(async (candidate) => {
            const target = await resolveTarget(candidate.id, sessionId);
            if (!target) throw new Error(`No desktop is available for ${name}`);
            return {
                id: target.id,
                label: target.label,
                version: parseVersion(await cli(target, ['--version'], { timeoutMs: DETECT_TIMEOUT_MS })),
            };
        }));
        return checks.filter((check) => check.status === 'fulfilled').map((check) => check.value);
    }

    // Список моделей спрашивает сам CLI — заранее знать его нельзя, и способ
    // свой у каждого семейства: у pi это `--list-models` (таблица с заголовком
    // «provider»), у omp — подкоманда `models list` (та же таблица в рамке, у
    // которой шлюз подписан сверху), у opencode-схемы — `kilo models` (путь
    // по строке на модель). Ответ приходит тем же путём, что и подключение, и
    // сохраняется у человека в каскаде выбора, поэтому пустой список (нет сети,
    // сломанный каталог) оставляет строку выбора на дефолте, а не ломает
    // подключение. Каталог приходит весь, платные модели в нём есть, — в
    // список выбора попадают только бесплатные (DOCS/decisions/145)
    async function fetchModels(target) {
        const family = await familyOfTarget(target);
        const listed = await listModelsOf(target, family);
        // В каталоге остаются только бесплатные модели: платные в каскад
        // выбора попадать не должны (DOCS/decisions/145). Фильтр один на все
        // CLI — список моделей в приложение входит только отсюда
        const keys = await modelPrices.loadFreeKeys();
        return modelPrices.freeOnly(listed, keys);
    }

    // Каталог моделей, каким его отдал сам CLI
    async function listModelsOf(target, family) {
        if (family === 'pi') {
            const table = await captureTarget(target, ['--list-models'], MODELS_TIMEOUT_MS);
            return piModels(table).length ? piModels(table) : boxedModels(await captureTarget(target, ['models', 'list'], MODELS_TIMEOUT_MS));
        }
        if (family === 'opencode') {
            const listing = await captureTarget(target, ['models'], MODELS_TIMEOUT_MS);
            return opencodeModels(listing).length ? opencodeModels(listing) : boxedModels(listing);
        }
        if (family === 'openclaw') {
            // каталог openclaw без `--all` пуст до первого хода: он показывает
            // только то, чем пользовалась текущая сессия
            return openclawModels({ target, capture, timeoutMs: MODELS_TIMEOUT_MS });
        }
        if (family === 'hermes') {
            return hermesModels({ target, capture, timeoutMs: MODELS_TIMEOUT_MS });
        }
        return [];
    }

    // Флаги запуска — единственное, что у семейств различается besides разбора:
    // пишет ли CLI поток событий, чем заменить `--` перед промптом и куда его
    // положить. Возвращает аргументы и уборку: у openclaw промпт живёт в
    // файле, который переживает ровно один ход
    async function buildArgs(target, family, { model, effort, resumeId, mode, text, approve }) {
        if (family === 'pi') {
            const args = ['-p', '--mode', 'json'];
            if (model) args.push('--model', model);
            // глубина размышления: у pi это `--thinking <level>`, и значения
            // называет он сам (off, minimal, low, medium, high, xhigh, max) —
            // тот же набор, что показывает строка выбора в интерфейсе
            if (effort) args.push('--thinking', effort);
            if (resumeId) args.push('--session', resumeId);
            if (mode === 'Chat') args.push('--tools', PI_CHAT_TOOLS);
            // ход неинтерактивный — спрашивать права некому (headlessApproveFlag)
            if (approve) args.push(approve);
            // `--` обязателен: без него промпт, начинающийся с дефиса, ушёл бы
            // в разбор флагов
            args.push('--', text);
            return { args, cleanup: noop };
        }
        if (family === 'opencode') {
            const args = ['run', text, '--format', 'json'];
            // рассуждение печатается отдельными событиями только с этим флагом
            args.push('--thinking');
            if (model) args.push('--model', model);
            // глубина здесь «--variant», и она provider-specific: уезжает
            // только тем значением, которое эта модель знает (variantEfforts),
            // иначе CLI ответил бы ошибкой на незнакомый вариант
            if (effort && (launchFlags(target).variants || []).includes(effort)) args.push('--variant', effort);
            if (resumeId) args.push('--session', resumeId);
            if (approve) args.push(approve);
            return { args, cleanup: noop };
        }
        if (family === 'openclaw') {
            return openclawBuildArgs({ model, resumeId, text });
        }
        if (family === 'hermes') {
            return hermesBuildArgs({ model, effort, resumeId, text });
        }
        const plain = ['run', text];
        if (approve) plain.push(approve);
        return { args: plain, cleanup: noop };
    }

async function ask({ prompt, model, effort, sessionId, mode, hints, skill, homework, plan, profile, resume }, send) {
    if (!activeTarget) return send({ type: 'error', error: `${name} is not connected` });
    const connectedTarget = activeTarget;
    const target = { ...connectedTarget, desktopSessionId: null };
    if (!prompt) return send({ type: 'error', error: 'Empty request' });

    const family = await familyOfTarget(connectedTarget);
    // При fallback на другую модель того же CLI (лимит на текущей) ход не
    // пишет вопрос во второй раз: resume=true заставляет runTurn взять последний
    // вопрос из базы вместо startExchange (DOCS/decisions/097 — вопрос человека
    // не дублируется).
    const { resumeId, handoff } = resume ? { resumeId: null, handoff: '' }
        : await resumeAndHandoff(sessionId, target.id, hints, skill, homework, plan, prompt);
    const text = handoff + prompt;
    // флаг одобрения прав — из справки этого же CLI (headlessApproveFlag):
    // ход неинтерактивный, и право «спросить человека» в нём означало бы
    // молчаливый отказ на первом же шаге
    const { approve } = launchFlags(connectedTarget) || {};
    const { args, cleanup, usage } = await buildArgs(connectedTarget, family, { model, effort, resumeId, mode, text, approve });
    // уборка запуска: у openclaw и hermes запуск оставляет свои файлы (промпт в
    // файле, файл с учётом usage), и убирает их тот, кто их создал. Продолжение
    // хода собирает новый запуск — уборка переезжает на него, а прошлый убирается
    // сразу: иначе в %TEMP% копились бы каталоги с промптами
    let cleanupRun = cleanup;

        // id сессии может завести сама обвязка хода: он нужен для уборки записи
        // реестра в конце хода
        let session = sessionId;

        // подсказки, приём и отчёт разведки едут в runTurn не ради текста
        // запроса (он уже собран в handoff выше), а ради своих оценок: они
        // ложатся в result_meta хода
        try {
            return await runTurn({ target, prompt, sessionId, model, effort, mode, plan, hints, skill, homework, profile, resume }, send, async (ctx) => {
                session = ctx.session;
                // весь текст, который уходит в CLI, а не только вопрос человека
                ctx.noteInput(text);
                // живой запуск CLI пишется в реестр живых ходов: ход переживает
                // перезапуск сервера, а новый сервер подхватит его по записи
                const tracked = turn.trackedCli({ ctx, family, target, runner: cli, usage });
                if (family === 'openclaw' || family === 'hermes' || family === 'plain') {
                    await turn.driveFamily({ ctx, family, cli: tracked, target, args, usage, timeoutMs: ASK_TIMEOUT_MS });
                    return;
                }
                // Пока CLI сам не довёл ход до ответа, пульт продолжает его тем же
                // CLI и тем же выбором модели (DOCS/decisions/101)
                await driveToEnd({
                    ctx,
                    args,
                    runOnce: (current) => turn.driveFamily({ ctx, family, cli: tracked, target, args: current, usage: null, timeoutMs: ASK_TIMEOUT_MS }),
                    // Аргументы следующего запуска — обещание, а не готовый
                    // список: buildArgs объявлен async. Без ожидания у обещания
                    // нет поля args, и продолжение хода падало с «args is not
                    // iterable» — ход умирал, не досказав ничего
                    buildArgs: async (resume) => {
                        const built = await buildArgs(connectedTarget, family, { model, effort, resumeId: resume, mode, text: CONTINUE_PROMPT, approve });
                        const past = cleanupRun;
                        cleanupRun = built.cleanup;
                        past();
                        return built.args;
                    },
                });
            });
        } finally {
            cleanupRun();
            registry.remove(session);
        }
    }

    // Подхват хода, пережившего сервер: CLI продолжает работать, а новый сервер
    // читает его вывод с того же места и продолжает вести ход в базе.
    // Само чтение живёт в any-run.js — там же, где и живой ход.
    const attach = (entry) => turn.attach(entry, ASK_TIMEOUT_MS);

    return {
        name,
        slug,
        targets,
        detect: detectInstalls,
        resolveTarget,
        version: (target) => cli(target, ['--version'], { timeoutMs: DETECT_TIMEOUT_MS }).then(parseVersion),
        models: fetchModels,
        setModels: (models) => { modelsList = models; },
        getModels: () => modelsList || [],
        activate: (target) => { activeTarget = target; },
        connected: () => Boolean(activeTarget),
        ask,
        // подхват хода, пережившего сервер (DOCS/decisions/141)
        attach,
    };
}

module.exports = { create, slugOf };
