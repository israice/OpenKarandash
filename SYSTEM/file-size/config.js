// Единое место настроек проверки размера (DOCS/decisions/142).
// Порог из правила 022; считаются любые текстовые файлы проекта.
const MAX_LINES = 400;

// Чужой код, сгенерированные данные и рабочие копии веток: их размер не наш.
// package-lock.json — сгенерирован, его размер не имеет отношения к модулям.
// тот же список используют остальные обходы в SYSTEM/checks.js
const SKIP = new Set([
    'node_modules', 'DATA', '.git', '.venv', 'hf-cache', 'vendor', '.kilo',
    'json-render', 'json-renderer', 'package-lock.json',
    // отчёты агента обслуживания — рантайм-артефакт, не исходный код
    'orchestrator',
]);

module.exports = { MAX_LINES, SKIP };
