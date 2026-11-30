// Локальная таблица известных причин ошибки. Внешний сервис суждений удалён;
// неизвестные ошибки обрабатываются штатным fallback вызывающего кода.
const failureCache = new Map();

// Известные ошибки внешних CLI, которые не dépendят от кода проекта.
// Ключ — подстрока из текста ошибки CLI, значение — понятное сообщение
// для человека и причина, под которой пара (CLI, модель) кладётся в кулдаун.
const KNOWN_FAILURES = new Map([
    ['column index out of range', {
        reason: 'CLI вернул ошибку разбора вывода («column index out of range»). ' +
            'Проверьте версию CLI `pilocal` и переменные окружения; ошибка не из кода OpenKarandash.',
        category: 'cli-parse',
    }],
]);

async function classifyFailure() {
    return null;
}

function knownFailure(errorText) {
    const text = String(errorText || '').trim();
    const cached = failureCache.get(text);
    if (cached) return cached;
    for (const [pattern, info] of KNOWN_FAILURES) {
        if (text.includes(pattern)) {
            failureCache.set(text, info);
            return info;
        }
    }
    return null;
}

module.exports = { classifyFailure, knownFailure };
