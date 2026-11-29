// Жизнь процесса CLI во время хода: запуск с записью в реестр живых ходов,
// разбор вывода по семействам и подхват хода, пережившего сервер.
//
// Отдельный файл по той же причине, что и any-openclaw.js: в any.js остаётся
// «кого зовём и какими флагами», а здесь — «как идёт ход» (DOCS/decisions/022).
//
// Главное здесь — то, что ход не обязан жить в процессе сервера. CLI
// запускается вне его (SYSTEM/cli/spawn.js), вывод пишется в файл, а запись
// живого хода лежит в реестре (SYSTEM/cli/run-registry.js). Сервер упал —
// процесс CLI продолжает работу, а новый сервер находит его по реестру и
// читает вывод с того же места (DOCS/decisions/141).
const registry = require('./run-registry.js');
const { followFile } = require('./spawn.js');
const { lineHandler } = require('./any-parse.js');
const { ask: askOpenClaw } = require('./any-openclaw.js');
const { ask: askHermes } = require('./any-hermes.js');

// create({ name, db, runTurn }): name — слово из списка CLI, db — функции
// записи сообщений, runTurn — общая обвязка хода
function create({ name, db, runTurn }) {
    // Живой ход пишется в реестр живых ходов (SYSTEM/cli/run-registry.js): CLI
    // запущен вне сервера и переживает его перезапуск, а по этой записи новый
    // сервер узнаёт, что ход ещё идёт, и читает его вывод с того же места
    // (DOCS/decisions/141).
    //
    // В записи нет аргументов запуска: в них весь запрос с пересказом истории,
    // а запись переписывается на каждое событие потока. Подхвату аргументы не
    // нужны: CLI уже работает, подхват читает его вывод.
    function trackedCli({ ctx, family, target, runner, usage }) {
        let current = null; // запись текущего запуска: у продолжения он свой
        return async (runTarget, args, options = {}) => {
            const entry = {
                sessionId: ctx.session, agent: name, family, target: runTarget.id,
                cmd: runTarget.cmd, args: runTarget.args || [],
                usageFile: options.usage || usage || null,
                pid: null, outFile: null, errFile: null, offset: 0, startedAt: Date.now(),
            };
            const save = (lineEnd) => {
                if (!entry.outFile) return;
                entry.offset = lineEnd ?? entry.offset;
                registry.save(entry);
            };
            try {
                return await runner(runTarget, args, {
                    ...options,
                    onLine: options.onLine ? (line, lineEnd) => { options.onLine(line); save(lineEnd); } : undefined,
                    onSpawn: (spawned) => {
                        // файлы вывода забирает ход: до его конца они нужны подхвату
                        spawned.__keepFiles = true;
                        entry.pid = spawned.pid;
                        // вывод в файл есть только у локального запуска: у моста и
                        // у desktop-хоста своего файла нет, и такой ход переживает
                        // сервер сам по себе — подхватывать его нечем
                        if (spawned.__run) {
                            entry.outFile = spawned.__run.outFile;
                            entry.errFile = spawned.__run.errFile;
                        }
                        if (current) registry.removeFiles(current); // файлы прошлого запуска больше не нужны
                        current = entry;
                        registry.save(entry);
                        options.onSpawn?.(spawned);
                    },
                });
            } finally {
                save(); // последний курсор — до него дойдёт подхват
            }
        };
    }

    // Ход семейства: разница между семействами — как запустить процесс и как
    // разобрать его вывод. Один и тот же код идёт и вживую, и в подхвате после
    // перезапуска сервера: разница только в том, чем вызов заменяет запуск
    // процесса (живой ход — процесс, подхват — его файл вывода).
    async function driveFamily({ ctx, family, cli: launch, target, args, usage, timeoutMs }) {
        if (family === 'openclaw') {
            await askOpenClaw({ ctx, cli: launch, target, args, timeoutMs });
            return;
        }
        if (family === 'hermes') {
            await askHermes({ ctx, cli: launch, target, args, usage, timeoutMs });
            return;
        }
        if (family === 'plain') {
            // потока событий нет — ответом считаем весь вывод процесса
            const stdout = await launch(target, args, {
                timeoutMs,
                onSpawn: (child) => { ctx.run.child = child; },
            }).catch((err) => { ctx.fail(err.message); return ''; });
            if (!stdout.trim()) return;
            ctx.answer = stdout.trim();
            ctx.emit({ type: 'text', text: ctx.answer });
            return;
        }
        // Один запуск CLI. Разбор потока создаётся на каждый запуск заново: у
        // продолжения своя сессия и свои вызовы инструментов, и Position-
        // карта прошлого запуска им не нужны
        const handler = lineHandler(family, db);
        await launch(target, args, {
            timeoutMs,
            onLine: (line) => handler(ctx, line),
            onSpawn: (child) => { ctx.run.child = child; },
        });
    }

    // Подхват хода, пережившего сервер: CLI продолжает работать, а новый сервер
    // читает его вывод с того же места и продолжает вести ход в базе. Отправителя
    // нет — события идут в живой поток сессии, к которому страница подключается
    // сама (POST /api/sessions/attach).
    async function attach(entry, timeoutMs) {
        const target = { id: entry.target, label: name, cmd: entry.cmd, args: entry.args || [] };
        const family = entry.family;
        const save = (lineEnd) => {
            entry.offset = lineEnd ?? entry.offset;
            registry.save(entry);
        };
        // запуск процесса заменён чтением его вывода: тот же контракт cli, что и
        // у живого хода, только вместо процесса — файл и pid
        let stderr = '';   // stderr процесса: после его смерти это и есть причина
        let stopped = false; // ход остановил человек
        const fromFile = async (runTarget, args, options = {}) => {
            const child = {
                pid: entry.pid,
                exitCode: null,
                signalCode: null,
                __stoppedByUser: false,
                kill() {
                    this.__stoppedByUser = true;
                    stopped = true;
                    try { process.kill(entry.pid, 'SIGTERM'); } catch { /* процесса уже нет */ }
                },
            };
            options.onSpawn?.(child);
            const result = await followFile({
                outFile: entry.outFile,
                errFile: entry.errFile,
                offset: entry.offset,
                pid: entry.pid,
                onLine: options.onLine,
                timeoutMs,
            });
            stderr = result.stderr;
            save(result.lineEnd);
            return result.stdout;
        };
        try {
            return await runTurn({ target, sessionId: entry.sessionId, resume: true }, () => {}, async (ctx) => {
                await driveFamily({
                    // аргументы запуска подхвату не нужны: CLI уже работает,
                    // подхват читает его вывод
                    ctx, family, cli: fromFile, target,
                    args: [], usage: entry.usageFile, timeoutMs,
                });
                // Код возврата CLI после перезапуска сервера никто не видел:
                // процесс жил уже без нас. Единственный след его гибели —
                // stderr. Ответ пришёл — значит, ход удался, и stderr тут
                // предупреждение; ответа нет — stderr и есть причина. Ответа
                // нет и stderr нет — ход молча умер, и сказать об этом надо
                // прямо: иначе в переписке останется вопрос без ответа.
                if (stopped) ctx.fail('Stopped by the user');
                else if (!ctx.answer && !ctx.errorText) {
                    ctx.fail(stderr.trim() || 'The CLI ended without an answer');
                }
            });
        } finally {
            registry.remove(entry.sessionId);
        }
    }

    return { trackedCli, driveFamily, attach };
}

module.exports = { create };
