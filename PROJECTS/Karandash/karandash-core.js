import { state } from './karandash-state.js';
import { elementAt, drawFrame, placePopover, openPopover, closePopover, isTargetable, resolve, lift, refreshTitle, setCommentMode, hostFrame } from './karandash-ui.js';

export function enterKarandash() {
    state.karandashMode = true;
    document.body.classList.add('karandash-mode');
    syncKarandashItem();
    if (state.rafId === null) track();
}

export function exitKarandash() {
    state.karandashMode = false;
    document.body.classList.remove('karandash-mode');
    closePopover();
    syncKarandashItem();
    if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
    }
}

function syncKarandashItem() {
    state.karandashButton.setAttribute('aria-pressed', String(state.karandashMode));
}

function track() {
    state.rafId = requestAnimationFrame(track);
    if (!state.karandashMode) return;

    if (state.picked) {
        drawFrame(state.picked);
        placePopover(state.picked, state.popover);
        return;
    }

    if (state.cursorX < 0) return;

    const base = resolve(elementAt(state.cursorX, state.cursorY));
    if (!isTargetable(base)) {
        state.frame.hidden = true;
        state.hovered = null;
        return;
    }

    if (base !== state.hoverBase) {
        state.hoverBase = base;
        state.hoverDepth = 0;
    }

    state.hovered = lift(base, state.hoverDepth);
    drawFrame(state.hovered);
}

export function init() {
    document.addEventListener('pointermove', (e) => {
        state.cursorX = e.clientX;
        state.cursorY = e.clientY;
    }, { capture: true });

    document.addEventListener('wheel', (e) => {
        if (!state.karandashMode || state.picked) return;
        e.preventDefault();
        state.hoverDepth = Math.max(0, state.hoverDepth + (e.deltaY < 0 ? 1 : -1));
    }, { capture: true, passive: false });

    let clickSeen = false;
    document.addEventListener('click', (e) => {
        clickSeen = true;
        if (!state.karandashMode) return;
        if (!isTargetable(resolve(e.target))) return;
        const el = state.hovered || resolve(e.target);
        e.preventDefault();
        e.stopPropagation();
        openPopover(el);
    }, { capture: true });

    document.addEventListener('pointerup', (e) => {
        if (!state.karandashMode || e.button !== 0) return;
        if (!isTargetable(resolve(e.target))) return;
        const el = state.hovered || resolve(e.target);
        e.preventDefault();
        e.stopPropagation();
        clickSeen = false;
        setTimeout(() => {
            if (!clickSeen) openPopover(el);
        }, 0);
    }, { capture: true });

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !state.karandashMode) return;
        exitKarandash();
    });

    state.field.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            state.commentSave.click();
        }
    });

    state.commentCancel.addEventListener('click', exitKarandash);

    async function captureThumb() {
        try {
            const res = await fetch('/api/screenshot', { method: 'POST' });
            const data = await res.json();
            return data.ok ? data.thumb : null;
        } catch {
            return null;
        }
    }

    state.commentSave.addEventListener('click', async () => {
        const comment = state.field.value.trim();
        if (!comment || !state.picked || state.commentSave.disabled) return;
        state.commentSave.disabled = true;
        const mode = state.commentMode.dataset.active;
        state.popover.hidden = true;
        const [place, thumb] = await Promise.all([
            window.KarandashCode.locate(state.picked),
            captureThumb(),
        ]);
        const prompt = window.KarandashPrompt.build(state.picked, comment, place, hostFrame(state.picked.ownerDocument));
        state.commentSave.disabled = false;
        exitKarandash();
        App.startCommentSession(prompt, thumb, mode);
    });

    state.karandashButton.addEventListener('click', () => {
        state.karandashMode ? exitKarandash() : enterKarandash();
    });
}
