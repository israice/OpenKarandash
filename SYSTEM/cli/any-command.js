// Команды неизвестных CLI: имя из списка → бинарник на этой машине → вариант
// входа (пакетный шим или нативный бинарник). Вынесено из any.js: разбор
// «где лежит CLI» не зависит от коннектора и от депоза сервера.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// Из слова «Kilo Code» — короткое имя для переменной окружения, id цели и
// имени в сообщениях: без пробелов и в нижнем регистре. Идёмпотентно, и
// именно эта форма стоит в target сессии, поэтому менять её нельзя без
// смены всех уже записанных сессий
const slugOf = (name) => String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');

// Кандидаты в имени команды для слова из списка: «Kilo Code» — это kilo,
// «Claude Code» — claude, «Command Code» — command. Полное слово без
// пробелов («kilocode») тоже пробуем: у части CLI бинарник назван именно так.
// Порядок неслучаен — короткое слово проверяется вторым, и почти каждое имя
// из списка оказывается именно таким
function commandCandidates(name) {
    const words = String(name || '').trim().toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const candidates = [];
    for (const value of [words.join(''), words[0], ...words]) {
        if (value && !candidates.includes(value)) candidates.push(value);
    }
    return candidates;
}

// npm-шим Windows — .cmd/.bat, а он не исполняем: внутри лежит настоящий вход
// пакета, и его путь из шима вычитывается. Это единственный способ добраться до
// входа неизвестного CLI на Windows без shell, и он одинаков для pi, kilo и
// всего, что дальше поставят через npm. Входом пакета может быть и JS-файл
// (тогда его запускает node), и нативный бинарник .exe (тогда он запускается
// сам — см. resolveCommand)
function nodeEntryFromShim(shimPath) {
    let text;
    try {
        text = fs.readFileSync(shimPath, 'utf8');
    } catch {
        return null;
    }
    // путь внутри шима написан от его папки: «%dp0%\node_modules\…»
    const found = text.match(/"[^"]*node_modules[^"]*"/g) || [];
    const last = found[found.length - 1];
    if (!last) return null;
    const relative = last.replace(/^"|"$/g, '')
        .replace(/%~dp0[\\/]|%dp0%/gi, '')
        // шим пишет путь со своим разделителем и часто с ведущим слэшем        // («\node_modules\…»): resolve на Windows понял бы его как корень
        // диска и ушёл не в ту папку, поэтому слэши приводим к разделителю
        // системы, а ведущий убираем
        .replace(/^[\\/]+/, '')
        .replace(/[\\/]+/g, path.sep);
    const entry = path.resolve(path.dirname(shimPath), relative);
    return fs.existsSync(entry) ? entry : null;
}

// Команда на этой машине: сперва переменная окружения владельца
// (KILO_BIN, PI_BIN — имя слова заглавными), потом PATH. В Windows `where`
// печатает и .exe, и .cmd, и шим без расширения: берём .exe как есть, а .cmd
// раскрываем до входа пакета. Ничего не нашлось — цели нет в списке вовсе,
// а не «найдена и падает при первом запуске».
//
// Вход из шима бывает двух родов: JS-файл пакета (его запускает node) и
// нативный бинарник. У opencode это `opencode-ai/bin/opencode.exe`, и node,
// которому скормили exe, читает его как JavaScript и падает с `SyntaxError`
// вместо версии (решение 116) — исполняемый файл запускаем как есть
function resolveCommand(name) {
    const override = process.env[slugOf(name).toUpperCase() + '_BIN'];
    if (override && fs.existsSync(override)) {
        return { cmd: override, args: [] };
    }
    const isWindows = process.platform === 'win32';
    for (const candidate of commandCandidates(name)) {
        let found = [];
        try {
            found = execFileSync(isWindows ? 'where' : 'which', [candidate], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
                .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        } catch {
            continue; // этого имени в PATH нет — пробуем следующее
        }
        if (isWindows) {
            const exe = found.find((file) => file.toLowerCase().endsWith('.exe'));
            if (exe) return { cmd: exe, args: [] };
            for (const shim of found) {
                const entry = nodeEntryFromShim(shim);
                if (!entry) continue;
                return /\.(exe|com)$/i.test(entry)
                    ? { cmd: entry, args: [] }
                    : { cmd: process.execPath, args: [entry] };
            }
        }
        return { cmd: found[0], args: [] };
    }
    return null;
}

// у pi нет режима разрешений вроде --permission-mode: обсуждение получается
// строгим списком инструментов. У opencode-схемы флага allowlist нет вовсе,
// поэтому там режим Chat помечает только строку в базе
const PI_CHAT_TOOLS = 'read,grep,find,ls';

function parseVersion(stdout) {
    const match = String(stdout).match(/\d+\.\d+\.\d+/);
    return match ? match[0] : String(stdout).trim().split('\n')[0];
}

module.exports = { slugOf, resolveCommand, parseVersion, PI_CHAT_TOOLS };
