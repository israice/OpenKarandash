// Общая обвязка хода: одна на все CLI.
//
// Коннекторы отличаются ровно двумя вещами: как запустить свой процесс и как
// разобрать его вывод. Всё остальное у хода общее — состояние хода в реестре
// идущих ходов (runs), поток событий живым слушателям, запись хода в базу и
// уборка в finally. Эта общая часть живёт здесь, а различия коннектор передаёт
// функцией drive(ctx).
//
// ctx, который получает drive():
//   begin(cliSessionId)  — открыть ход в базе (startExchange) и объявить сессию
//                          наружу; повторные вызовы игнорируются
//   emit(event)          — событие и отправителю, и подключённым к сессии
//   session              — наш id сессии (null, пока не позвали begin)
//   origin               — источник строк хода: кто его ведёт (CLI и его цель)
//   meta                 — turnMeta хода: usage/cost/stopReason/resultMeta
//   run                  — запись хода в реестре runs: сюда драйвер кладёт child,
//                          а снять ход может кто угодно — уборка здесь или Stop
//   answer / fail(text)  — итоговый текст ответа и текст ошибки хода
//
// create(deps): нужные функции хранилища сессий (SYSTEM/core/sessions-db.js),
// суждение о ходе (turnJudgment), письмо о конце работы
// (PROJECTS/Settings/telegram-server.js), реестр идущих ходов (runs), отложенная
// пересборка карты (map) и канал живой перезагрузки (live). Всё это состояние
// живёт в своих модулях, поэтому приходит аргументом: ядро хода не знает, кто
// пишет в базу и кто отправляет письма.
function create(deps) {
    const {
        startExchange, setMessageMode, setCliSession, getCliSession, finishExchange, originOfTarget,
        countToolSteps, listToolSteps, getSessionTitle, getLastUserTurn, getLastAssistant,
        recordThinking, recordNotice, setMessageText, appendRaw, clip, setMessageInputSent,
        turnJudgment, notifyTurnFinished, runs, map, live, ensureDesktop, finalizeDesktop,
    } = deps;

    // сколько отложенный перезапуск сервера ждёт письмо о конце хода (см. finally)
    const MAIL_WAIT_MS = 30000;

    return async function runTurn({ target, prompt, sessionId, model, effort, mode, plan, hints, skill, homework, profile, resume }, send, drive) {
        // startedAt — момент начала именно этого хода: по нему панель Sessions
        // тикает «живую» длительность активной сессии (см. runs.activeStartedAt
        // и /api/fragment/session-list), пока finishExchange не зафиксирует
        // итоговый duration_ms в базе
        const run = { sessionId: sessionId || null, child: null, target, startedAt: Date.now() };
        let mail = null; // письмо о конце хода: перезапуск сервера его дожидается
        // вопрос хода: у подхваченного хода он уже записан в базе, и в базу же
        // берётся исходный (см. ветку resume ниже)
        let request = prompt;

        // usage/cost/duration копим по ходу стрима и пишем разом в finishExchange:
        // событие с итогами приходит раньше, чем процесс CLI завершится
        const meta = {
            model: model || null, effort: effort || null, mode: mode || null,
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
            costUsd: null, durationMs: null, stopReason: null,
            thinkingTokensPeak: null, resultMeta: null, lastRequestTokens: null,
            // исходные итоговые события хода (result у Claude, run.completed у
            // Hermes — у него их бывает несколько: автоповтор внутри хода)
            resultRaws: [],
        };

        // Рассуждение модели — одна строка базы на блок мыслей, а не на
        // каждый пришедший кусок. Строка базы — это то, что показывают все
        // три отображения (DOCS/decisions/039), и Sessions рисует такую
        // строку гармошкой: в заголовке последний абзац мыслей, в теле все
        // абзацы блока. Копить на клиенте нельзя — в базе оказалось бы N
        // строк, на странице одна, и сверка three-views сочла бы это
        // расхождением (TOOLS/live-verify/scenarios/three-views.js).
        //
        // Блок дополняется, пока идут мысли, и закрывает первое событие
        // хода, которое не мысль: действие, ответ, ошибка. Закрывать его
        // порой нельзя — иначе строка базы и блок на странице разойдутся:
        // мысли после действия дописались бы в строку до него, а на странице
        // встали бы отдельным блоком
        const CLOSES_THOUGHT = new Set(['tool', 'notice', 'text', 'error']);
        const thought = { position: null, parts: [] };

        // следующая мысль встанет новой строкой базы и новым блоком в ленте
        function closeThought() {
            thought.position = null;
            thought.parts = [];
        }

        const ctx = {
            run, target, meta,
            session: null,
            answer: '',
            errorText: null,
            // Откуда ход — то есть кто его ведёт: имя CLI и его цель. Источник
            // всех строк этого хода (шаги, размышления, ответ): сессию можно
            // продолжить другим CLI, а колонка target в sessions при смене не
            // перебивается, и по ней строки хода подписывались прежним
            // исполнителем (originForSession в sessions-db-records.js)
            origin: originOfTarget(target.id),
            // id, который выдал сам CLI. Он же уходит в его --session, когда
            // ход продолжают после обрыва, поэтому хранится в ходе, а не
            // только в session_cli: там он лежит по сессии, а нужен по ходу
            cliSessionId: null,
            // всё, что ушло в модель за этот ход, нарастающим текстом: ход
            // может быть продолжен, и тогда в «Sent to model» лежит не первый
            // запрос, а оба
            sentToModel: '',
            // позиция последней записанной строки ответа: finishExchange дописывает
            // метаданные хода на неё, а не вставляет ещё одну строку
            assistantPosition: null,
            // Строка «[PLAN] …» в начале ответа — как агент понял поручение. Ловим её
            // из текста по мере прихода и отдаём только начавшему ход (send), не в
            // ленту: в ленте она и так останется частью ответа. Один раз за ход
            planBuffer: '',
            planDone: !plan,
            // flush — текста больше не будет (начался шаг): строка плана могла прийти
            // кусками и без перевода строки в конце
            planFeed(chunk, flush = false) {
                if (ctx.planDone) return;
                ctx.planBuffer += chunk;
                const found = ctx.planBuffer.match(flush ? /\[PLAN\][ \t]*([^\n]+)/ : /\[PLAN\][ \t]*([^\n]+)\n/);
                if (found) send({ type: 'plan', text: found[1].trim().slice(0, 500) });
                // длинный текст без строки плана — агент правило не выполнил, дальше не ждём
                if (found || ctx.planBuffer.length > 1500) ctx.planDone = true;
            },
            emit(event) {
                if (CLOSES_THOUGHT.has(event.type)) closeThought();
                if (event.type === 'text') ctx.planFeed(`${event.text}\n`);
                // план после первого шага — уже не план, а отчёт: такой не пересылаем
                if (event.type === 'tool') { ctx.planFeed('', true); ctx.planDone = true; }
                // номер получает и отправитель: оборвись его поток — он продолжит
                // через /api/sessions/attach с того же места
                const stamped = ctx.session ? runs.stampEventSeq(ctx.session, event) : event;
                send(stamped);
                if (ctx.session) runs.broadcast(ctx.session, stamped);
            },
            // кусок текста по мере набора: в буфер хода не идёт и номера не получает
            emitLive(event) {
                send(event);
                runs.emitLive(ctx.session, event);
            },
            // мысль модели (thinking у pi, reasoning у OpenCode).
            //
            // Лента получает не кусок, а блок целиком: заголовок гармошки
            // показывает последний абзац мыслей, и по кускам он прыгал бы с
            // каждой новой мыслью. В базу кладётся тот же самый текст, поэтому
            // живая лента и лента, перечитанная после хода, рисуют одно и
            // то же. Обрезка clip — общая с записью в базу, иначе после
            // перечитывания блок выглядел бы иначе, чем во время хода
            think(text, raw, signature) {
                const part = String(text || '').trim();
                if (!ctx.session || !part) return;
                thought.parts.push(part);
                const block = clip(thought.parts.join('\n\n'));
                if (thought.position === null) {
                    thought.position = recordThinking(ctx.session, block, signature || null, raw, ctx.origin);
                } else {
                    setMessageText.run(block, ctx.session, thought.position);
                    if (raw) appendRaw(ctx.session, thought.position, raw);
                }
                ctx.emit({ type: 'thinking', text: block });
            },
            fail(text) {
                ctx.errorText = text;
                ctx.emit({ type: 'error', error: text });
            },
            // позиция строки с вопросом человека — на неё драйвер дописывает то,
            // что реально ушло модели (input_sent), если это не сам prompt
            userPosition: null,
            // Что реально ушло модели целиком: не только вопрос человека, но и
            // преамбула хода (записки, приём, отчёт разведки, пересказ истории).
            // Ложатся в поле input_sent строки вопроса — его показывают все три
            // отображения (DOCS/decisions/039), а лента Sessions рисует его
            // отдельной строкой сразу за репликой человека: видно, из чего
            // собран ход, до того как начнутся шаги
            noteInput(text) {
                if (!ctx.session || !ctx.userPosition) return;
                const chunk = String(text ?? '');
                // второй вызов — это продолжение хода тем же CLI: всё, что ушло
                // в модель, лежит одной строкой, иначе «Sent to model» молча
                // врёт про половину запроса
                ctx.sentToModel = ctx.sentToModel ? `${ctx.sentToModel}\n\n--- continuation ---\n\n${chunk}` : chunk;
                setMessageInputSent.run(ctx.sentToModel, ctx.session, ctx.userPosition);
                ctx.emit({ type: 'input', text: chunk });
            },
            // Пометка хода, которую делает сам пульт, а не модель: работает
            // он (продолжил ход, остановил его по лимиту или по пределу
            // продолжений). Строка в базе обязательна — её видят все три
            // отображения (DOCS/decisions/039), а одна живая лента после
            // перезагрузки страницы потеряла бы расхождение с Sessions и Flow
            notice(name, text) {
                if (!ctx.session) return;
                recordNotice(ctx.session, name, text, null, null, ctx.origin);
                ctx.emit({ type: 'notice', name, text });
            },
            // cliSessionId — id, который выдал сам CLI. Наш id сессии от него не зависит
            // (заведён в open() ещё до очереди), этот нужен только для «--resume» того же
            // CLI и потому живёт отдельно, в session_cli
            begin(cliSessionId) {
                if (!cliSessionId) return;
                ctx.cliSessionId = cliSessionId;
                setCliSession.run(ctx.session, target.id, cliSessionId);
            },
        };

        // сессию заводим ДО очереди: пока ход ждёт своей очереди, он уже должен быть
        // виден в списке как обычная активная сессия — иначе отправленный запрос
        // выглядит потерянным, пока не закончит предыдущий (событие 'queued' клиент
        // показывает статусом, но без id ему нечего выделять в списке)
        ctx.session = sessionId || `${target.id}-${Date.now().toString(36)}`;
        run.sessionId = ctx.session;
        // Отчёт разведки приходит на первом ходе сессии, когда у клиента ещё нет
        // её id (id приходит первым событием потока — PROJECTS/Karandash/README.md),
        // поэтому привязать карту не к чему: сервер заводит id здесь. Продолжение
        // сессии приходит уже с id и без привязки карту не нашло бы
        if (homework) require('./homework-hint.js').bindSession(ctx.session, homework);
        // Реестр узнаёт о ходе раньше, чем о нём узнала база, и узнаёт раньше
        // любой его записи: падение на старте (завести сессию, открыть поток)
        // оставляло сессию «идущей» без единого способа её остановить. Всё, что
        // дальше, — внутри try, и ход снимается уборкой в finally
        try {
            runs.beginTurn(run);
            // владельца сессии не перебиваем: её мог завести другой CLI, и продолжать
            // её должен уметь он же — target проставляется только при заведении строки
            // (upsertSession: ON CONFLICT обновляет одну updated_at). Кто выполнил
            // конкретный ход, видно в result_meta этого сообщения
            if (resume) {
                // Ход пережил сервер: CLI продолжает работать, а новый сервер
                // читает его вывод с того же места (DOCS/decisions/141). Вопрос в
                // базе уже есть — второй раз его не пишем, а ответ дописывается
                // в ту же строку хода.
                const last = getLastUserTurn.get(ctx.session);
                if (!last) throw new Error('The interrupted turn has no question to resume');
                request = last.text;
                ctx.userPosition = last.position;
                meta.model = last.model || meta.model;
                meta.effort = last.effort || meta.effort;
                meta.mode = last.mode || meta.mode;
                // ответ хода мог прийти до падения сервера, а учёт — нет: тогда
                // итог дописывается в ту же строку ответа
                const answered = getLastAssistant.get(ctx.session, ctx.userPosition);
                if (answered) {
                    ctx.answer = answered.text;
                    ctx.assistantPosition = answered.position;
                }
                // своя сессия CLI нужна для продолжения хода: она лежит в базе
                ctx.cliSessionId = getCliSession.get(ctx.session, target.id)?.id || null;
            } else {
                ctx.userPosition = startExchange(ctx.session, prompt, target.id, meta.model, meta.effort);
                setMessageMode.run(mode || null, ctx.session, ctx.userPosition);
            }
            runs.open(ctx.session);
            ctx.emit({ type: 'session', id: ctx.session });
            // без этого push сессия появлялась в списке только у вкладки, которая её
            // завела (там 'sessions-changed' шлёт сам app.js), — у остальных открытых
            // вкладок только через опрос раз в 5с. Тот же канал, что и у live reload
            if (live.clientCount()) {
                live.notifyClients('fragment:session-list');
            }
            if (ensureDesktop && target.desktop) {
                try {
                    const desktopSessionId = await ensureDesktop(ctx.session);
                    if (desktopSessionId) target.desktopSessionId = desktopSessionId;
                } catch (error) {
                    ctx.fail(`Desktop preparation failed: ${error.message}`);
                    throw error;
                }
            }
            await drive(ctx);
            if (finalizeDesktop && target.desktop && !ctx.errorText) {
                // request, а не prompt: у подхваченного хода вопроса в аргументах
                // нет, он взят из базы
                await finalizeDesktop(ctx.session, `OpenCode: ${request.slice(0, 120)}`).catch((error) => {
                    ctx.notice('desktop.git', `Git finalization failed: ${error.message}`);
                });
            }
            ctx.emit({ type: 'done', text: ctx.answer });
        } catch (err) {
            ctx.errorText = ctx.errorText || err.message;
            ctx.emit({ type: 'error', error: err.message });
        } finally {
            // Уборка хода. Правило блока одно: снять ход обязан любой итог, поэтому
            // запись в базу и письмо идут под общей защитой, а снятие хода — после
            // них и безусловно. Раньше шаги шли подряд, и падение любого уводило
            // остальные: ход оставался в реестре идущих навсегда, сессия в списке
            // тикала минутами, а перезапуск сервера висел (DOCS/decisions/085)
            try {
                // ход с ошибкой дописывается наравне с успешным: answer при ошибке пуст,
                // поэтому условие смотрит и на errorText (см. DOCS/decisions/012)
                if (ctx.session && (ctx.answer || ctx.errorText)) {
                    // Метаданные завершённого хода необязательны: ошибка анализа не
                    // должна менять результат самого хода.
                    const judgment = await turnJudgment.judgeTurn({
                        request,
                        answer: ctx.answer,
                        errorText: ctx.errorText,
                        stopReason: meta.stopReason,
                        // факт, который держит код: сделал ли ход хоть один шаг
                        // инструментом. Отчёт «проверено» без единого шага — жёсткое
                        // противоречие, и ловится оно здесь, а не моделью
                        toolSteps: countToolSteps.get(ctx.session, ctx.userPosition).n,
                    }).catch(() => null);
                    // решение о письме принимается до записи хода: оно само часть
                    // суждения и должно лежать в той же строке, а не теряться.
                    // Причину поломки разбираем здесь же: подхвата больше нет
                    // (DOCS/decisions/097), и письмо об ошибке всегда уходит
                    // именно тем, кто выбрал исполнителя
                    if (ctx.errorText) await turnJudgment.classifyFailure(ctx.errorText).catch(() => null);
                    // Пометка о следе хода: делал ли агент лишнее и не было ли
                    // разрушительного действия. Считается здесь, а не в разборе
                    // потока, потому что список шагов целиком есть только в базе,
                    // и ход к этому моменту уже отдан в ленту. Ничего не
                    // блокирует — ход неинтерактивен и спрашивать некому
                    // (DOCS/decisions/101, DOCS/decisions/112)
                    //
                    // Решение о метке принимается здесь, а не внутри judgeSteps:
                    // суждение отвечает на вопрос «лишнее?», а порог — политика,
                    // и политика должна быть видна в коде, который её применяет
                    const trace = await turnJudgment.judgeSteps({
                        request,
                        steps: listToolSteps.all(ctx.session, ctx.userPosition).map((row) => row.text),
                    }).catch(() => null);
                    if (trace) {
                        meta.resultMeta = { ...(meta.resultMeta || {}), trace };
                        // пороги берём у суждения, а не импортом judgment-config:
                        // этот модуль и так отдаёт их наружу, а лишний require
                        // в ядре хода — лишняя зависимость
                        const destructive = (trace.destructive ?? 0) >= turnJudgment.THRESHOLDS.stepDestructive;
                        const offTask = (trace.offTask ?? 0) >= turnJudgment.THRESHOLDS.stepOffTask;
                        if (destructive || offTask) {
                            // Пометка идёт строкой в ленту, а не остаётся в
                            // result_meta: в метаданных её не видно, а суждение,
                            // которого никто не видит, не отличается от его
                            // отсутствия. Разрушительное важнее лишнего, поэтому
                            // при обоих сразу читается оно одно. Имя с префиксом
                            // server. — по нему noticeOrigin относит пометку к
                            // серверу, а не к агенту, который её не выдавал
                            ctx.notice('server.trace', destructive
                                ? 'Ход содержал разрушительное действие — посмотрите шаги (только помечено, не остановлено)'
                                : 'Ход делал лишнее сверх запроса — посмотрите шаги (только помечено, не остановлено)');
                        }
                    }
                    await require('./skill-nudge.js').maybeNudge({ ctx, meta, prompt: request, judgment, agent: target.id, profile }); // «проверенное закрепляют» (072 п.4)
                    const notify = turnJudgment.shouldNotify(judgment, { errorText: ctx.errorText });
                    if (judgment) meta.resultMeta = { ...(meta.resultMeta || {}), judgment: { ...judgment, notified: notify } };
                    // что было подложено в запрос и с какими оценками. Это то, по
                    // чему пороги перемеряются на живых данных: без записи их
                    // пришлось бы угадывать по памяти, а замер на двадцати одном
                    // запросе однажды устареет (DOCS/decisions/089)
                    if (hints?.length || skill || homework) {
                        meta.resultMeta = {
                            ...meta.resultMeta,
                            suggestions: {
                                notes: (hints || []).map((h) => ({ title: h.title, noul: h.noul, confidence: h.confidence ?? null })),
                                skill: skill ? { title: skill.title, match: skill.match } : null,
                                homework: homework
                                    ? {
                                        kind: homework.kind,
                                        files: homework.files,
                                        chars: homework.chars,
                                        // sent — сколько символов ушло в запрос:
                                        // у карты это её длина, а не длина отчёта
                                        sent: homework.sent ?? homework.chars,
                                        work: homework.work,
                                        reused: Boolean(homework.reused),
                                    }
                                    : null,
                            },
                        };
                    }
                    // durationMs: только askClaude реально разбирает event.duration_ms
                    // от CLI (см. event.type === 'result' в коннекторе) — у остальных
                    // коннекторов meta.durationMs так и остаётся null, ничего не попадает
                    // в duration_ms, и SUM(duration_ms) молча пропускает этот ход: счётчик
                    // в панели честно тикал по настенному времени, а после завершения хода
                    // фиксировать было нечего — отсюда «0s» вместо накопленного значения.
                    // Запасной вариант — настенное время самого хода (run.startedAt поставлен
                    // в начале runTurn) — используем его, только если коннектор не прислал
                    // точную цифру сам
                    // Пометка об ошибке — в result_meta строки ответа. Раньше её
                    // негде было положить: в текст строки уходит ответ, и при
                    // непустом ответе текст ошибки пропадал целиком, а stop_reason
                    // оставался тем, что успел прислать CLI (у kilo на обрыве
                    // это tool-calls), — ход с упавшим процессом читался в трёх
                    // отображениях как доведённый, и причину приходилось искать
                    // по логу CLI. Теперь причина лежит рядом с ходом.
                    if (ctx.errorText) {
                        meta.resultMeta = { ...(meta.resultMeta || {}), error: ctx.errorText };
                    }
                    finishExchange(ctx.session, ctx.answer || ctx.errorText, {
                        ...meta,
                        origin: ctx.origin,
                        durationMs: meta.durationMs ?? (Date.now() - run.startedAt),
                        assistantPosition: ctx.assistantPosition,
                        // ошибка хода важнее того, что успел прислать CLI: ход,
                        // который упал, не доведён, и кнопка продолжения нужна
                        stopReason: ctx.errorText ? 'error' : meta.stopReason,
                    });
                    // в Telegram уходит законченный ход, а не каждый: человеку нужен
                    // сигнал «задание закончено» и сообщение, ответом на которое он
                    // продолжит сессию, — а не поток промежуточных реплик. Что считать
                    // законченным, решает правило в turn-judgment.js поверх суждения;
                    // ошибка и ход, остановившийся с вопросом к человеку, уходят всегда.
                    // Без await: почта не должна ни задерживать ход, ни ронять его
                    if (notify.send) {
                        mail = notifyTurnFinished({
                            sessionId: ctx.session,
                            title: getSessionTitle.get(ctx.session)?.title || '',
                            text: ctx.answer || '',
                            // сломавшийся ход уходит своим письмом: причина по-человечески
                            // и шаги, которые агент успел сделать до обрыва
                            errorText: ctx.errorText || null,
                            // уверенность анализа хода, что человек ждёт ответа: по ней мост
                            // решает, считать ли список в конце ответа вопросом
                            awaitsHuman: judgment?.awaitsHuman ?? null,
                            steps: ctx.errorText ? listToolSteps.all(ctx.session, ctx.userPosition).map((row) => row.text) : null,
                        }).catch(() => {});
                    }
                }
            } catch (err) {
                // ответ ходу уже в ленте, и письмо о нём может уйти или не уйти — а вот
                // снятие хода ниже обязано состояться. Запись в базу, которая не
                // получилась, доберёт следующий ход этой сессии
                console.error(`[turn] the closing record failed for ${ctx.session}: ${err.message}`);
            }
            // Ход закончён: поток сессии закрыт, подписи отпущены, занимать сервер
            // он больше не будет. Идемпотентно, поэтому Stop, снявший ход раньше, ему
            // не помешает. Занятость снята после записи в базу: иначе отложенный
            // перезапуск сервера мог бы оборвать нас между ответом и записью
            runs.finishTurn(run);
            // Ход, правивший серверный файл, заканчивается отложенным перезапуском —
            // и письмо о конце работы гибло вместе с процессом: работа сделана, а в
            // Telegram тишина. Поэтому занятость держим, пока письмо не ушло (с
            // потолком: зависшая почта не должна держать перезапуск вечно). Ход для
            // страниц и очереди уже закончен — ждёт только перезапуск
            if (mail) await Promise.race([mail, new Promise((resolve) => setTimeout(resolve, MAIL_WAIT_MS))]);
            runs.releaseTurn(run);
            // переписка живёт в .sessions.db, а этот файл слежение намеренно не видит:
            // без явного вызова память о только что прошедшей сессии не попала бы
            // ни в vault, ни в поиск до следующей правки любого файла
            map.scheduleMapUpdate();
        }
    };
}

module.exports = { create };
