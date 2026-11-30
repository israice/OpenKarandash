// Контекст одного хода: состояние, которое наполняет обвязка, и все его методы
// (emit, think, fail, noteInput, notice, begin, planFeed). Живёт в отдельном
// модуле, чтобы run-turn-core не раздувался oltre порога.
//
// shell — то, что run-turn-core создаёт до drive: run, meta, session, target,
// send, origin, plus изменяемые поля (answer, errorText, cliSessionId,
// sentToModel, assistantPosition, userPosition, planBuffer, planDone).
function createCtx(deps, shell) {
    const {
        recordThinking, recordNotice, setMessageText, appendRaw, clip,
        setMessageInputSent, setCliSession, runs,
    } = deps;
    const { send } = shell;

    // мысль модели закрывается первым не-мысленным событием, иначе блок в
    // базе и блок на странице разойдутся (DOCS/decisions/121)
    const CLOSES_THOUGHT = new Set(['tool', 'notice', 'text', 'error']);
    const thought = { position: null, parts: [] };

    function closeThought() {
        thought.position = null;
        thought.parts = [];
    }

    // [PLAN …] в начале ответа — отдаём только начавшему ход (send), не в ленту.
    // Один раз за ход; кусок без строки плана длиннее 1500 — план не ждём.
    if (!shell.planDone) shell.planDone = !shell.plan; // план не нужен, если не передали
    shell.planBuffer = shell.planBuffer || '';
    function planFeed(chunk, flush = false) {
        if (shell.planDone) return;
        shell.planBuffer += chunk;
        const found = shell.planBuffer.match(
            flush ? /\[PLAN\][ \t]*([^\n]+)/ : /\[PLAN\][ \t]*([^\n]+)\n/
        );
        if (found) send({ type: 'plan', text: found[1].trim().slice(0, 500) });
        if (found || shell.planBuffer.length > 1500) shell.planDone = true;
    }

    shell.emit = function emit(event) {
        if (CLOSES_THOUGHT.has(event.type)) closeThought();
        if (event.type === 'text') planFeed(`${event.text}\n`);
        if (event.type === 'tool') { planFeed('', true); shell.planDone = true; }
        const stamped = shell.session ? runs.stampEventSeq(shell.session, event) : event;
        send(stamped);
        if (shell.session) runs.broadcast(shell.session, stamped);
    };

    shell.emitLive = function emitLive(event) {
        send(event);
        runs.emitLive(shell.session, event);
    };

    shell.think = function think(text, raw, signature) {
        const part = String(text || '').trim();
        if (!shell.session || !part) return;
        thought.parts.push(part);
        const block = clip(thought.parts.join('\n\n'));
        if (thought.position === null) {
            thought.position = recordThinking(shell.session, block, signature || null, raw, shell.origin);
        } else {
            setMessageText.run(block, shell.session, thought.position);
            if (raw) appendRaw(shell.session, thought.position, raw);
        }
        shell.emit({ type: 'thinking', text: block });
    };

    shell.fail = function fail(text) {
        shell.errorText = text;
        shell.emit({ type: 'error', error: text });
    };

    shell.noteInput = function noteInput(text) {
        if (!shell.session || !shell.userPosition) return;
        const chunk = String(text ?? '');
        shell.sentToModel = shell.sentToModel
            ? `${shell.sentToModel}\n\n--- continuation ---\n\n${chunk}`
            : chunk;
        setMessageInputSent.run(shell.sentToModel, shell.session, shell.userPosition);
        shell.emit({ type: 'input', text: chunk });
    };

    shell.notice = function notice(name, text) {
        if (!shell.session) return;
        recordNotice(shell.session, name, text, null, null, shell.origin);
        shell.emit({ type: 'notice', name, text });
    };

    shell.begin = function begin(cliSessionId) {
        if (!cliSessionId) return;
        shell.cliSessionId = cliSessionId;
        setCliSession.run(shell.session, shell.target.id, cliSessionId);
    };

    return shell;
}

module.exports = { createCtx };
