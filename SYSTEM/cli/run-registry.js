// Реестр живых ходов CLI: что сейчас запущено и где лежит его вывод.
//
// Ход CLI живёт вне процесса сервера (DOCS/decisions/141): сервер упал — ход
// продолжается, а новый сервер подхватывает его по этой записи и читает вывод
// с того же места. Записи лежат в DATA/runs/: папка данных сервера не видна ни
// сторожу, ни карте проекта и в git не попадает.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const RUNS_DIR = path.join(ROOT, process.env.DATA_DIR || 'DATA', 'runs');

// имя записи по сессии: id сессии приходит от клиента, в имя файла он не годится
function keyOf(sessionId) {
    return crypto.createHash('sha1').update(String(sessionId)).digest('hex').slice(0, 16);
}

function entryPath(sessionId) {
    return path.join(RUNS_DIR, `${keyOf(sessionId)}.json`);
}

// пара файлов под один запуск CLI: его stdout и stderr
function newOutput() {
    fs.mkdirSync(RUNS_DIR, { recursive: true });
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const out = path.join(RUNS_DIR, `${id}.out`);
    const err = path.join(RUNS_DIR, `${id}.err`);
    fs.writeFileSync(out, '');
    fs.writeFileSync(err, '');
    return { out, err };
}

function save(entry) {
    fs.mkdirSync(RUNS_DIR, { recursive: true });
    fs.writeFileSync(entryPath(entry.sessionId), JSON.stringify(entry));
}

function read(sessionId) {
    try {
        return JSON.parse(fs.readFileSync(entryPath(sessionId), 'utf8'));
    } catch {
        return null;
    }
}

function list() {
    let names;
    try { names = fs.readdirSync(RUNS_DIR); } catch { return []; }
    const entries = [];
    for (const name of names) {
        if (!name.endsWith('.json')) continue;
        try {
            entries.push(JSON.parse(fs.readFileSync(path.join(RUNS_DIR, name), 'utf8')));
        } catch { /* битая запись — пропускаем */ }
    }
    return entries;
}

function removeFiles(entry) {
    if (!entry) return;
    for (const file of [entry.outFile, entry.errFile]) {
        if (file) fs.rmSync(file, { force: true });
    }
}

function remove(sessionId) {
    const entry = read(sessionId);
    fs.rmSync(entryPath(sessionId), { force: true });
    removeFiles(entry);
    return entry;
}

// файлы, о которых не осталось записи: запуск, чью запись сервер не успел
// сохранить. Они не нужны никому — убираем, чтобы папка не росла
function sweep(entries) {
    const known = new Set(entries.flatMap((entry) => [entry.outFile, entry.errFile]).filter(Boolean));
    let names;
    try { names = fs.readdirSync(RUNS_DIR); } catch { return; }
    for (const name of names) {
        if (!name.endsWith('.out') && !name.endsWith('.err')) continue;
        const full = path.join(RUNS_DIR, name);
        if (!known.has(full)) fs.rmSync(full, { force: true });
    }
}

module.exports = { RUNS_DIR, newOutput, save, read, list, remove, removeFiles, sweep };
