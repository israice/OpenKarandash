// Общая обвязка хода: одна на все CLI.
//
// Разбита на три модуля (DOCS/decisions/022, ≤400 строк на файл):
//   run-turn-ctx.js  — контекст хода и его события (emit/think/fail/notice…)
//   run-turn-close.js — finally-блок: суждение, запись в базу, письмо, уборка
//   run-turn-core.js  — этот файл: собственно runTurn (сборка run/meta/ctx, drive)
//
// ctx, который получает drive(): begin, emit, emitLive, think, fail,
// noteInput, notice, session, origin, meta, run, answer, errorText, planFeed.
function create(deps) {
    const {
        startExchange, setMessageMode, setCliSession, getCliSession, finishExchange, originOfTarget,
        countToolSteps, listToolSteps, getSessionTitle, getLastUserTurn, getLastAssistant,
        recordThinking, recordNotice, setMessageText, appendRaw, clip, setMessageInputSent,
        turnJudgment, notifyTurnFinished, runs, map, live, ensureDesktop, finalizeDesktop,
    } = deps;

    // сколько отложенный перезапуск сервера ждёт письмо о конце хода (см. finally)
    const MAIL_WAIT_MS = 30000;

    const { createCtx } = require('./run-turn-ctx.js');
    const { runClose } = require('./run-turn-close.js');
    const { knownFailure } = require('./failure-judgment.js');

    return async function runTurn({ target, prompt, sessionId, model, effort, mode, plan, hints, skill, homework, profile, resume }, send, drive) {
        const run = { sessionId: sessionId || null, child: null, target, startedAt: Date.now() };
        let mail = null;
        let request = prompt;

        const meta = {
            model: model || null, effort: effort || null, mode: mode || null,
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
            costUsd: null, durationMs: null, stopReason: null,
            thinkingTokensPeak: null, resultMeta: null, lastRequestTokens: null,
            resultRaws: [],
        };

        const shell = {
            run, target, meta, send,
            session: null,
            answer: '',
            errorText: null,
            origin: originOfTarget(target.id),
            cliSessionId: null,
            sentToModel: '',
            assistantPosition: null,
            planBuffer: '',
            planDone: !plan,
            userPosition: null,
        };
        const ctx = createCtx(deps, shell);

        // сессию заводим ДО очереди: пока ход ждёт, он уже виден в списке сессий
        ctx.session = sessionId || `${target.id}-${Date.now().toString(36)}`;
        run.sessionId = ctx.session;
        // отчёт разведки приходит на первом ходе, когда id сессии ещё нет —
        // сервер заводит id здесь (DOCS/decisions/092)
        if (homework) require('./homework-hint.js').bindSession(ctx.session, homework);
        // Реестр узнаёт о ходе раньше любой записи: падение на старте не
        // оставит сессию «идущей» без способа её остановить (DOCS/decisions/085)
        try {
            runs.beginTurn(run);
            if (resume) {
                const last = getLastUserTurn.get(ctx.session);
                if (!last) throw new Error('The interrupted turn has no question to resume');
                request = last.text;
                ctx.userPosition = last.position;
                meta.model = last.model || meta.model;
                meta.effort = last.effort || meta.effort;
                meta.mode = last.mode || meta.mode;
                const answered = getLastAssistant.get(ctx.session, ctx.userPosition);
                if (answered) {
                    ctx.answer = answered.text;
                    ctx.assistantPosition = answered.position;
                }
                ctx.cliSessionId = getCliSession.get(ctx.session, target.id)?.id || null;
            } else {
                ctx.userPosition = startExchange(ctx.session, prompt, target.id, meta.model, meta.effort);
                setMessageMode.run(mode || null, ctx.session, ctx.userPosition);
            }
            runs.open(ctx.session);
            ctx.emit({ type: 'session', id: ctx.session });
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
                await finalizeDesktop(ctx.session, `OpenCode: ${request.slice(0, 120)}`).catch((error) => {
                    ctx.notice('desktop.git', `Git finalization failed: ${error.message}`);
                });
            }
            ctx.emit({ type: 'done', text: ctx.answer });
        } catch (err) {
            const known = knownFailure(err.message);
            const errorText = known ? known.reason : err.message;
            ctx.errorText = ctx.errorText || errorText;
            ctx.emit({ type: 'error', error: errorText });
        } finally {
            // запись в базу и письмо — под общей защитой, снятие хода — после
            // них и безусловно (DOCS/decisions/085)
            mail = await runClose({
                ctx, meta, run, deps, request, hints, skill, homework, profile,
            });
            runs.finishTurn(run);
            // занятость держим, пока письмо не ушло (с потолком), иначе отложенный
            // перезапуск сервера оборвёт нас между ответом и записью
            if (mail) await Promise.race([mail, new Promise((resolve) => setTimeout(resolve, MAIL_WAIT_MS))]);
            runs.releaseTurn(run);
            map.scheduleMapUpdate();
        }
    };
}

module.exports = { create };
