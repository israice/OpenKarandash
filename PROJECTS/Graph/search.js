// Поиск по проекту из терминала: код, заметки vault и прошлые сессии.
// Читает индекс, который собирает server.js — своего разбора здесь нет,
// поэтому команда работает и без запущенного сервера.
//
// Если саму базу открыть нельзя, спрашивает запущенный сервер (/api/search):
// DATA/.index.db живёт в режиме WAL, и при занятом файле SQLite отвечает
// «disk I/O error». Адрес сервера — OPENKARANDASH_URL, иначе localhost.
//
//   node PROJECTS/Graph/search.js "живая перезагрузка"
//   node PROJECTS/Graph/search.js --kind session "граф"

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const searchRank = require('../../SYSTEM/core/search-rank.js');

// та же папка данных, что у сервера и карты: свой DATA_DIR здесь означал бы
// поиск по чужой базе (PROJECTS/Graph/graph-vault-core.js)
const DATA_DIR = process.env.DATA_DIR || 'DATA';
const INDEX_FILE = path.join(__dirname, '..', '..', DATA_DIR, '.index.db'); // всё, что сервер собрал сам, — в DATA

// то же экранирование, что и на сервере: сырой ввод в MATCH роняет запрос
function ftsQuery(raw) {
    const terms = String(raw || '')
        .split(/\s+/)
        .filter(Boolean)
        .map((term) => `"${term.replace(/"/g, '""')}"`);
    if (!terms.length) return '';
    terms[terms.length - 1] += '*';
    return terms.join(' ');
}

const args = process.argv.slice(2);
let kind = '';
if (args[0] === '--kind') kind = args.splice(0, 2)[1];
const query = args.join(' ');

if (!query) {
    console.error('Usage: node PROJECTS/Graph/search.js [--kind code|note|session] "query"');
    process.exit(2);
}

// Индекса нет — значит сервер не запущен: он создаёт файл при старте. А индекс
// выводится из файлов проекта, а те лежат в git и переживают клон, — собрать
// его можно и без сервера (DOCS/decisions/145).
//
// Соединение с базой открываем лениво и только когда понадобилось: у модуля
// graph-search.js оно своё (на запись), и открывать его рядом с нашим (на
// чтение) нельзя — два соединения к одному WAL-файлу дерутся за блокировку.
function searchLocal() {
    if (!fs.existsSync(INDEX_FILE)) {
        console.error('Индекса нет — собираем его из файлов проекта (сервер не нужен).');
        const graph = require('./graph-search.js');
        if (!graph.ensureIndex()) {
            console.error('Индекс не собрался.');
            process.exit(1);
        }
        const found = graph.searchProject(query, 15, kind);
        if (!found.ok) throw new Error(found.error);
        return found.hits;
    }
    const db = new DatabaseSync(INDEX_FILE, { readOnly: true });
    const match = ftsQuery(query);
    return db.prepare(`
        SELECT kind, ref, title, snippet(docs, 3, '«', '»', '…', 12) AS snippet,
               snippet(docs, 3, '', '', '…', 48) AS excerpt
        FROM docs WHERE docs MATCH ?${kind ? ' AND kind = ?' : ''}
        ORDER BY bm25(docs, 0, 0, 10.0, 1.0) LIMIT 15
    `).all(...(kind ? [match, kind] : [match]));
}

async function searchServer() {
    const port = process.env.PORT || 3001;
    const bases = [process.env.OPENKARANDASH_URL, `http://127.0.0.1:${port}`].filter(Boolean);
    let lastError;
    for (const base of bases) {
        try {
            const res = await fetch(`${base}/api/search`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ q: query, limit: 15, kind }),
                signal: AbortSignal.timeout(5000),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            return data.hits;
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError;
}

async function main() {
    let rows;
    try {
        rows = searchLocal();
    } catch (localError) {
        try {
            rows = await searchServer();
        } catch (serverError) {
            console.error(`Index unreadable (${localError.message}) and server unreachable (${serverError.message}).`);
            process.exit(1);
        }
    }

    if (!rows.length) {
        console.log('Nothing found.');
        return;
    }

    // порядок задаёт не только совпадение слов: по каждому кандидату задаётся
    // вопрос, отвечает ли он на запрос (DOCS/decisions/053). Сервер делает то
    // же самое в /api/search, поэтому оба пути отвечают одинаково. Механизм
    // выключен или недоступен — порядок остаётся тем, что дал BM25
    rows = await searchRank.rankHits(query, rows, (row) => row.excerpt);

    for (const row of rows) {
        // «·» у кандидата, который по смыслу к запросу не относится: выбрасывать
        // его нельзя (суждение бывает неправо), но и молчать о нём нечестно
        const mark = row.relevance === undefined ? '' : (row.relevant ? '' : ' ·');
        console.log(`\n[${row.kind}]${mark} ${row.title}`);
        console.log(`  ${row.ref}`);
        console.log(`  ${row.snippet.replace(/\s+/g, ' ').trim()}`);
    }
}

main();
