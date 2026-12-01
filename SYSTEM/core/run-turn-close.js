// finally-блок хода: суждение, запись в базу, письмо о конце работы, уборка
// из реестра и отложенная пересборка карты. Выделен отдельно, чтобы обвязка
// хода не превышала 400 строк (DOCS/decisions/022).
//
// params:
//   ctx      — контекст хода (session, answer, errorText, origin, target,
//              notice, assistantPosition, userPosition)
//   meta     — накопленная мета (usage, cost, stopReason, durationMs, …)
//   run      — запись хода в реестре (run.startedAt для запасного durationMs)
//   deps     — turnJudgment, countToolSteps, listToolSteps, getSessionTitle,
//              finishExchange, notifyTurnFinished, runs, map
//   request  — вопрос хода (для суждения и result_meta)
//   hints/skill/homework/memory/profile — для suggestions в result_meta
// Возвращает promise письма (mail) или null; ошибки внутри не роняют ход.

async function runClose({ ctx, meta, run, deps, request, hints, skill, homework, memory, profile }) {
    const {
        turnJudgment, countToolSteps, listToolSteps, getSessionTitle,
        finishExchange, notifyTurnFinished, runs, map,
    } = deps;

    if (!(ctx.session && (ctx.answer || ctx.errorText))) return null;

    // Метаданные завершённого хода необязательны: ошибка анализа не должна
    // менять результат самого хода.
    const judgment = await turnJudgment.judgeTurn({
        request,
        answer: ctx.answer,
        errorText: ctx.errorText,
        stopReason: meta.stopReason,
        // факт, что ход сделал хоть один шаг инструментом (сверка с суждением
        // «проверено» без шагов — жёсткое противоречие)
        toolSteps: countToolSteps.get(ctx.session, ctx.userPosition).n,
    }).catch(() => null);

    // Решение о письме — часть суждения, лежит в той же строке.
    if (ctx.errorText) await turnJudgment.classifyFailure(ctx.errorText).catch(() => null);

    // Пометка о следе хода: делал ли агент лишнее и не было ли разрушительного.
    const trace = await turnJudgment.judgeSteps({
        request,
        steps: listToolSteps.all(ctx.session, ctx.userPosition).map((row) => row.text),
    }).catch(() => null);
    if (trace) {
        meta.resultMeta = { ...(meta.resultMeta || {}), trace };
        const destructive = (trace.destructive ?? 0) >= turnJudgment.THRESHOLDS.stepDestructive;
        const offTask = (trace.offTask ?? 0) >= turnJudgment.THRESHOLDS.stepOffTask;
        if (destructive || offTask) {
            ctx.notice('server.trace', destructive
                ? 'Ход содержал разрушительное действие — посмотрите шаги (только помечено, не остановлено)'
                : 'Ход делал лишнее сверх запроса — посмотрите шаги (только помечено, не остановлено)');
        }
    }

    // «проверенное закрепляют» (072 п.4)
    await require('./skill-nudge.js').maybeNudge({ ctx, meta, prompt: request, judgment, agent: ctx.target.id, profile });

    const notify = turnJudgment.shouldNotify(judgment, { errorText: ctx.errorText });
    if (judgment) meta.resultMeta = { ...(meta.resultMeta || {}), judgment: { ...judgment, notified: notify } };

    if (hints?.length || skill || homework || memory) {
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
                        sent: homework.sent ?? homework.chars,
                        work: homework.work,
                        reused: Boolean(homework.reused),
                    }
                    : null,
                memory: memory
                    ? { sessions: memory.sessions.length, titles: memory.sessions.map((s) => s.title) }
                    : null,
            },
        };
    }

    if (ctx.errorText) {
        meta.resultMeta = { ...(meta.resultMeta || {}), error: ctx.errorText };
    }

    await finishExchange(ctx.session, ctx.answer || ctx.errorText, {
        ...meta,
        origin: ctx.origin,
        durationMs: meta.durationMs ?? (Date.now() - run.startedAt),
        assistantPosition: ctx.assistantPosition,
        stopReason: ctx.errorText ? 'error' : meta.stopReason,
    });

    // без await: почта не должна ни задерживать ход, ни ронять его
    let mail = null;
    const notifySend = turnJudgment.shouldNotify(judgment, { errorText: ctx.errorText });
    if (notifySend.send) {
        mail = notifyTurnFinished({
            sessionId: ctx.session,
            title: getSessionTitle.get(ctx.session)?.title || '',
            text: ctx.answer || '',
            errorText: ctx.errorText || null,
            awaitsHuman: judgment?.awaitsHuman ?? null,
            steps: ctx.errorText ? listToolSteps.all(ctx.session, ctx.userPosition).map((row) => row.text) : null,
        }).catch(() => {});
    }

    return mail;
}

module.exports = { runClose };
