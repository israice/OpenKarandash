import { state } from './karandash-state.js';

const OWN_UI = '.hover-frame, .comment-popover';
const POPOVER_GAP = 10;
const VIEWPORT_EDGE_MARGIN = 8;
const SVG_NS = 'http://www.w3.org/2000/svg';

// документ кадра, если он наш; чужой origin бросает исключение
function frameDoc(frameEl) {
    try {
        return frameEl.contentDocument || null;
    } catch {
        return null;
    }
}

function frameAt(x, y) {
    for (const el of document.querySelectorAll('iframe')) {
        const r = el.getBoundingClientRect();
        if (x >= r.left && x < r.right && y >= r.top && y < r.bottom && frameDoc(el)) return el;
    }
    return null;
}

// кадр нашей страницы, внутри которого лежит этот документ
export function hostFrame(doc) {
    if (doc === document) return null;
    for (const frameEl of document.querySelectorAll('iframe')) {
        if (frameDoc(frameEl) === doc) return frameEl;
    }
    return null;
}

export function initUI() {
    const karandashButton = document.getElementById('karandashButton');
    state.karandashButton = karandashButton;

    const frame = document.createElement('div');
    frame.className = 'hover-frame';
    frame.id = 'hoverFrame';
    frame.hidden = true;
    document.body.appendChild(frame);
    state.frame = frame;

    const popover = document.createElement('div');
    popover.className = 'comment-popover';
    popover.id = 'commentPopover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-modal', 'false');
    popover.setAttribute('aria-label', 'Comment on element');
    popover.hidden = true;
    popover.innerHTML = `
        <div class="comment-popover__target" id="commentTarget"></div>
        <textarea class="comment-popover__field" id="commentField" placeholder="Comment on element..."></textarea>
        <div class="mode-switch" id="commentMode" role="radiogroup" aria-label="Send mode" data-active="Action">
            <span class="mode-switch__thumb" aria-hidden="true"></span>
            <button type="button" class="mode-switch__option" role="radio" aria-checked="false" data-mode="Chat" tabindex="-1">Chat</button>
            <button type="button" class="mode-switch__option" role="radio" aria-checked="true" data-mode="Action" tabindex="0">Action</button>
            <button type="button" class="mode-switch__option mode-switch__option--soon" role="radio" aria-checked="false" data-mode="Loop" tabindex="-1" disabled title="Coming Soon">Loop</button>
        </div>
        <div class="comment-popover__actions">
            <button type="button" class="comment-popover__button" id="commentCancel">Cancel</button>
            <button type="button" class="comment-popover__button comment-popover__button--primary" id="commentSave">Send</button>
        </div>
    `;
    document.body.appendChild(popover);
    state.popover = popover;

    state.popoverTarget = popover.querySelector('#commentTarget');
    state.field = popover.querySelector('#commentField');
    state.commentCancel = popover.querySelector('#commentCancel');
    state.commentSave = popover.querySelector('#commentSave');

    state.commentMode = popover.querySelector('#commentMode');
    state.commentModeOptions = [...state.commentMode.querySelectorAll('.mode-switch__option')].filter((o) => !o.disabled);

    refreshTitle();
    karandashButton.addEventListener('mouseenter', refreshTitle);
    karandashButton.addEventListener('focus', refreshTitle);
}

export function refreshTitle() {
    const app = window.App;
    if (!app) return;
    const providerId = app.getActiveProviderId?.();
    const model = app.getActiveModel?.();
    const text = [providerId, model].filter(Boolean).join(' / ') || 'Karandash';
    state.karandashButton.title = text;
}

export function setCommentMode(mode) {
    state.commentMode.dataset.active = mode;
    for (const option of state.commentModeOptions) {
        const active = option.dataset.mode === mode;
        option.setAttribute('aria-checked', String(active));
        option.tabIndex = active ? 0 : -1;
    }
}

export function resolve(el) {
    if (el && el.namespaceURI === SVG_NS) {
        return el.closest('button, a') || el;
    }
    return el;
}

export function isTargetable(el) {
    return el && el.nodeType === 1 && !el.closest(OWN_UI);
}

export function lift(el, depth) {
    let cur = el;
    for (let i = 0; i < depth; i++) {
        const parent = cur.parentElement;
        if (!parent || parent === cur.ownerDocument.body) break;
        cur = parent;
    }
    return cur;
}

export function elementAt(x, y) {
    const frameEl = frameAt(x, y);
    if (!frameEl) return document.elementFromPoint(x, y);
    const r = frameEl.getBoundingClientRect();
    return frameDoc(frameEl).elementFromPoint(x - r.left, y - r.top) || frameEl;
}

export function drawFrame(el) {
    const r = el.getBoundingClientRect();
    const off = hostFrame(el.ownerDocument);
    state.frame.style.top = (r.top + (off ? off.y : 0)) + 'px';
    state.frame.style.left = (r.left + (off ? off.x : 0)) + 'px';
    state.frame.style.width = r.width + 'px';
    state.frame.style.height = r.height + 'px';
    state.frame.hidden = false;
}

export function placePopover(el, target) {
    const raw = el.getBoundingClientRect();
    const off = hostFrame(el.ownerDocument);
    const r = {
        top: raw.top + (off ? off.y : 0), bottom: raw.bottom + (off ? off.y : 0),
        left: raw.left + (off ? off.x : 0), height: raw.height,
    };
    const box = target.getBoundingClientRect();

    let top = r.bottom + POPOVER_GAP;
    if (top + box.height > window.innerHeight - VIEWPORT_EDGE_MARGIN) {
        top = Math.max(VIEWPORT_EDGE_MARGIN, r.top - box.height - POPOVER_GAP);
    }

    let left = r.left;
    left = Math.min(left, window.innerWidth - box.width - VIEWPORT_EDGE_MARGIN);
    left = Math.max(VIEWPORT_EDGE_MARGIN, left);

    target.style.top = top + 'px';
    target.style.left = left + 'px';
}

export function openPopover(el) {
    state.picked = el;
    state.frame.classList.add('hover-frame--picked');
    drawFrame(el);
    state.popoverTarget.textContent = window.KarandashDesc.describe(el, hostFrame(el.ownerDocument));
    state.field.value = '';
    setCommentMode('Action');
    state.popover.hidden = false;
    placePopover(el, state.popover);
    state.field.focus();
}

export function closePopover() {
    state.popover.hidden = true;
    state.picked = null;
    state.hoverBase = null;
    state.hoverDepth = 0;
    state.frame.classList.remove('hover-frame--picked');
    state.frame.hidden = true;
}
