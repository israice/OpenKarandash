// Единое место настроек проверки размера (DOCS/decisions/142).
// Порог из правила 022; расширения — код, разметка и стили проекта.
const MAX_LINES = 400;
const EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html', '.css', '.eta']);

// Чужой код, сгенерированные данные и рабочие копии веток: их размер не наш.
// тот же список используют остальные обходы в SYSTEM/checks.js
const SKIP = new Set([
    'node_modules', 'DATA', '.git', '.venv', 'hf-cache', 'vendor', '.kilo',
    'json-render', 'json-renderer',
]);

module.exports = { MAX_LINES, EXTENSIONS, SKIP };
