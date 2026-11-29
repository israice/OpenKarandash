// Вход проверки размера: `node SYSTEM/file-size/check.js --root <папка>`.
// Код выхода 1 — новый или выросший длинный файл; тем самым валит npm run check.
const fs = require('node:fs');
const path = require('node:path');
const { MAX_LINES } = require('./config');
const { measure } = require('./measure');
const { compare } = require('./compare');
const { format } = require('./report');

function option(name) {
    const at = process.argv.indexOf(name);
    return at > 0 ? process.argv[at + 1] : null;
}

function check(root, baseline) {
    const measured = measure(root);
    const { violations, resolved } = compare(measured, baseline);
    return { violations, resolved, measured, maxLines: MAX_LINES };
}

if (require.main === module) {
    try {
        const root = path.resolve(option('--root') || process.cwd());
        const baselineFile = path.resolve(option('--baseline') || path.join(__dirname, 'baseline.json'));
        const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
        const result = check(root, baseline);
        console.log(format(result));
        process.exitCode = result.violations.length ? 1 : 0;
    } catch (error) {
        console.error(`проверка размера не отработала: ${error && error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { check };
