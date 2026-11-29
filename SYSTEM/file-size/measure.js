const fs = require('node:fs');
const path = require('node:path');
const CONFIG = require('./config');

function measure(root, config = CONFIG) {
    const found = [];
    (function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (config.SKIP.has(entry.name)) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { walk(full); continue; }
            const buffer = fs.readFileSync(full);
            if (buffer.includes(0)) continue; // бинарник: строк в нём нет
            const lines = buffer.toString('utf8').split('\n').length;
            if (lines > config.MAX_LINES) {
                found.push({ file: path.relative(root, full).split(path.sep).join('/'), lines });
            }
        }
    }(root));
    return found.sort((a, b) => b.lines - a.lines);
}

module.exports = { measure };
