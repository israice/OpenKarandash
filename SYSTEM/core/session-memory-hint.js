// Память о прошлых сессиях подмешивается в запрос сама: агент о ней не знает,
// а грести DATA запрещено (DOCS/agents/карта-проекта.md). Источник — база
// сессий: заголовок сессии и есть первая просьба человека.
//
// Подбор по словам: у запроса и у заголовка прошлой сессии должны совпасть
// два и более слова. Одно совпадение — это случайность («сессия» есть в
// половине заголовков), а два слова уже говорят о предмете. Падежи сравниваются
// по общему началу: «сессия»/«сессию» — одна тема, а общая приставка «пере» —
// ещё нет. Для слова из четырёх букв достаточно совпадения целиком: файл/файла.
const LIMIT = 3; // сколько прошлых сессий называем
const MIN_MATCH = 2; // столько общих слов нужно, чтобы считать темой
const MIN_WORD = 4; // короче — служебное: «для», «это», «не» есть в каждой просьбе
const MIN_ROOT = 5; // общее начало длинного слова, которое переживает падеж

// служебные слова: по ним совпадает всё, поэтому в счёт они не идут
const STOP = new Set([
    'это', 'этот', 'эта', 'эти', 'все', 'всё', 'всю', 'всем', 'быть', 'был', 'была', 'есть',
    'если', 'или', 'еще', 'ещё', 'уже', 'его', 'нее', 'него', 'чем', 'что', 'чтобы', 'чтоб',
    'как', 'какой', 'какая', 'какие', 'когда', 'где', 'зачем', 'почему', 'потому', 'только',
    'также', 'очень', 'надо', 'нужно', 'может', 'лучше', 'больше', 'меньше', 'должен',
    'должна', 'должно', 'должны', 'после', 'перед', 'между', 'через', 'теперь', 'почти',
    'совсем', 'значит', 'итак', 'однако', 'вдруг', 'будто', 'вроде', 'здесь', 'там', 'тут',
    'тебя', 'себя', 'мне', 'нас', 'вам', 'вас', 'наш', 'ваш', 'свой', 'своя', 'свои',
    'каждый', 'каждая', 'каждое', 'другой', 'другая', 'другие', 'первый', 'второй', 'новый',
    'новая', 'новое', 'старый', 'весь', 'часть', 'части', 'раз', 'под', 'над', 'без',
    'про', 'при', 'для', 'из', 'от', 'до', 'по', 'за', 'на', 'нельзя', 'стоит', 'имеет',
    'the', 'this', 'that', 'with', 'from', 'have', 'been', 'will', 'would', 'there',
    'their', 'about', 'which', 'when', 'what', 'your', 'they', 'them', 'then', 'into',
]);

// слова запроса и заголовка: только длинные и не служебные
function wordsOf(text) {
    const out = new Set();
    for (const word of String(text || '').toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
        if (word.length < MIN_WORD || STOP.has(word)) continue;
        out.add(word);
    }
    return out;
}

function sameWord(a, b) {
    const shortest = Math.min(a.length, b.length);
    let shared = 0;
    while (shared < shortest && a[shared] === b[shared]) shared++;
    return shared >= MIN_ROOT || (shared === MIN_WORD
        && (shortest === MIN_WORD || (a.length === MIN_ROOT && b.length === MIN_ROOT)));
}

// память едет только в первый ход: дальше агент и так видит свою переписку,
// и повторять память в каждом запросе — лишние слова в контексте
function pickMemory({ request, sessionId, listSessions }) {
    const text = String(request || '').trim();
    if (text.length < 10) return null;
    const words = wordsOf(text);
    if (words.size < MIN_MATCH) return null;
    if (!listSessions || typeof listSessions.all !== 'function') return null;

    let sessions = [];
    try {
        sessions = listSessions.all();
    } catch {
        return null;
    }

    const current = sessionId ? sessions.find((session) => session.id === sessionId) : null;
    if (current && current.messageCount > 0) return null;

    const found = [];
    for (const session of sessions) {
        if (session.id === sessionId) continue;
        const title = String(session.title || '').toLowerCase();
        if (!title || title === 'new session') continue;
        const titleWords = wordsOf(title);
        const matched = new Set();
        const matchedTitles = new Set();
        let match = 0;
        for (const word of words) {
            const root = word.slice(0, MIN_ROOT);
            if (matched.has(root)) continue;
            for (const titleWord of titleWords) {
                if (matchedTitles.has(titleWord) || !sameWord(word, titleWord)) continue;
                matched.add(root);
                matchedTitles.add(titleWord);
                match++;
                break;
            }
        }
        if (match < MIN_MATCH) continue;
        found.push({ id: session.id, title: session.title, updatedAt: session.updatedAt, match });
    }
    if (!found.length) return null;

    // сначала те, что ближе по теме, потом — более свежие
    found.sort((a, b) => (b.match - a.match)
        || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const top = found.slice(0, LIMIT);
    return { sessions: top.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })), sent: top.length };
}

function memoryPreamble(memory) {
    if (!memory || !memory.sessions || !memory.sessions.length) return '';
    const list = memory.sessions
        .map((session) => `- ${String(session.updatedAt || '').slice(0, 10)} «${String(session.title || '').slice(0, 80)}» (id ${session.id})`)
        .join('\n');
    return '[OpenKarandash] Память о прошлых сессиях по этой теме — прежде чем искать заново, прочитай '
        + 'нужную одной командой `node TOOLS/sessions/read.mjs <id>`:\n\n'
        + `${list}\n\n`
        + 'Это память о былом: проверь, устарело ли — файлы могли измениться.\n\n';
}

module.exports = { pickMemory, memoryPreamble };
