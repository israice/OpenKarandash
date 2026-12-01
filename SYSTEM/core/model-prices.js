// Цены моделей: какие из них бесплатные.
//
// Каталог моделей приходит от CLI целиком, и в нём есть платные. Показывать
// человеку платные нельзя: он выбирает модель одним касанием, а плата за
// чужой счёт не должна случаться. «Бесплатная» значит «цена входа и выхода
// ноль» по каталогу models.dev — тому же, которым пользуется сам OpenCode.
// Суффикс «-free» в имени для этого не годится: у nvidia бесплатны все
// тринадцать, и ни у одной нет суффикса, а opencode/big-pickle и
// openrouter/free — без суффикса вовсе.
//
// Путь модели у CLI — это ключ models.dev целиком: «провайдер/модель», где
// модель может содержать слэши (у openrouter это «anthropic/claude-sonnet-5»).
// Проверено на живых каталогах: opencode — 160 совпадений из 733 путей,
// pi — 324 из 395. Модели, которых в models.dev нет, в список не попадают:
// цены о них неизвестны, а неизвестная цена — не «бесплатно».
//
// Провайдеры, которых человек убрал (omniroute, apinex, freellmapi,
// ollama, lmstudio, localllm), не убираются с машины: они встроены в
// каталог OpenCode. В проекте их быть не должно, поэтому список запрещённых
// лежит здесь, и их модели не попадают в снимок.
//
// Источник: https://models.dev/api.json — 6.6 МБ на весь каталог. Качаем раз
// в сутки условным запросом (ETag): ответ 304 — тело не качаем, снимок в
// DATA/model-free.json остаётся прежним. В снимке лежат только бесплатные
// модели (486 id у 72 провайдеров) — это несколько килобайт.
const fs = require('node:fs');
const path = require('node:path');

const SOURCE_URL = 'https://models.dev/api.json';
const CACHE_FILE = 'model-free.json';
// как часто готовы сходить на models.dev: цены меняются раз в дни, а
// подключение CLI случается часто — с TTL в сутки сайт увидит не больше
// одного запроса, и почти все они закончатся 304-м без тела
const TTL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 30_000;

// Провайдеры, которых в проекте быть не должно
const BANNED = new Set(['omniroute', 'apinex', 'freellmapi', 'ollama', 'lmstudio', 'localllm']);

const ROOT = path.join(__dirname, '..', '..');
const CACHE_PATH = path.join(ROOT, process.env.DATA_DIR || 'DATA', CACHE_FILE);

// Снимок бесплатных: из полного каталога models.dev оставляем модели с
// нулевой ценой входа и выхода. Цены без output у моделей нет (у всех
// моделей цена задаётся обоими числами), поэтому нулевой цены входа
// при ненулевом выходе недостаточно — такая модель платная
function freeSnapshot(catalog) {
    const snapshot = {};
    for (const [provider, entry] of Object.entries(catalog || {})) {
        if (BANNED.has(provider)) continue;
        const ids = Object.entries(entry?.models || {})
            .filter(([, model]) => model?.cost?.input === 0 && model?.cost?.output === 0)
            .map(([id]) => id);
        if (ids.length) snapshot[provider] = ids;
    }
    return snapshot;
}

// Снимок → множество ключей «провайдер/модель». Пустой снимок — это «цен
// нет», а не «бесплатных нет»: различать надо, иначе пустой каталог тихо
// превратился бы в пустой список моделей
function keysOf(providers) {
    const keys = new Set();
    for (const [provider, ids] of Object.entries(providers || {})) {
        for (const id of ids || []) keys.add(`${provider}/${id}`);
    }
    return keys.size ? keys : null;
}

// Без цен фильтр идёт по суффиксу имени: это хуже, чем настоящая цена, но
// платные модели показывать нельзя. Суффиксы те же, что помечают бесплатные
// у OpenRouter: «:free», «-free», «/free» и ровно «free»
function bySuffix(model) {
    const name = (String(model || '').split('/').pop() || '').trim();
    return /(^|[:\-/])free$/i.test(name);
}

// Каталог CLI → только бесплатные модели
function freeOnly(models, keys) {
    const list = models || [];
    if (!keys) return list.filter(bySuffix);
    return list.filter((model) => keys.has(model));
}

function readCache() {
    try {
        const data = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
        return data && typeof data === 'object' ? data : {};
    } catch {
        return {}; // снимка ещё нет или он битый
    }
}

function writeCache(data) {
    try {
        fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
        fs.writeFileSync(CACHE_PATH, JSON.stringify(data), 'utf8');
    } catch { /* DATA может быть недоступна — цены живут только в памяти */ }
}

// Цены: снимок из DATA, а когда он протух — условный запрос models.dev.
//   снимок свежий → отдаём его и в сеть не идём
//   304            → тело не качаем, снимок прежний, меняется только дата проверки
//   сеть/разбор    → отдаём протухший снимок, какой есть; нет снимка — null,
//                    и тогда фильтр работает по суффиксу имени
async function loadFreeKeys() {
    const cache = readCache();
    if (cache.providers && Date.now() - (cache.checkedAt || 0) < TTL_MS) {
        return keysOf(cache.providers);
    }

    const headers = { 'user-agent': 'OpenKarandash/1.0 (+local)', accept: 'application/json' };
    if (cache.etag) headers['if-none-match'] = cache.etag;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        const response = await fetch(SOURCE_URL, { headers, signal: controller.signal });
        if (response.status === 304) {
            writeCache({ ...cache, checkedAt: Date.now() });
            return keysOf(cache.providers);
        }
        if (!response.ok) return keysOf(cache.providers);
        const providers = freeSnapshot(await response.json());
        writeCache({ checkedAt: Date.now(), etag: response.headers.get('etag') || '', providers });
        return keysOf(providers);
    } catch {
        return keysOf(cache.providers);
    } finally {
        clearTimeout(timer);
    }
}

module.exports = { freeSnapshot, keysOf, freeOnly, loadFreeKeys, BANNED, SOURCE_URL, CACHE_PATH };
