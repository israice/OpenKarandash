// Чтение вывода CLI из файла.
//
// Вывод процесса лежит в файле, а не в трубе: труба умирает вместе с сервером,
// а файл переживает перезапуск. Поэтому читать его можно и после того, как
// сервер упал и поднялся новый, — с того же места, где остановились.
//
// Курсор (lineEnd) — это номер байта, где кончилась последняя целая строка.
// По нему новое чтение продолжается без повторов и без потерь: недобранная
// строка лежит в файле дальше и будет прочитана целиком.
const fs = require('fs');

// конец последнего целого символа UTF-8 в буфере: многобайтовый символ,
// разрезанный границей чтения, ждёт следующего куска
function utf8End(buf) {
    for (let i = buf.length - 1, tail = 0; i >= 0 && tail < 4; i--, tail++) {
        const byte = buf[i];
        if ((byte & 0xc0) === 0x80) continue; // продолжение символа
        const need = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
        return buf.length - i < need ? i : buf.length;
    }
    return buf.length;
}

// create({ outFile, errFile, startAt, onLine, collect }): читатель вывода
// процесса. onLine(line, lineEnd) — целая строка stdout и курсор после неё.
// collect — копить весь вывод: он нужен семейству plain, у которого потока
// событий нет и ответом считается весь вывод процесса.
function create({ outFile, errFile, startAt = 0, onLine, collect = false }) {
    let readAt = startAt;   // сколько байт файла прочитано
    let lineEnd = startAt;  // где кончилась последняя целая строка
    let carry = Buffer.alloc(0); // недобранный символ UTF-8
    let text = '';          // недобранная строка (без перевода строки)
    let stdout = '';        // весь прочитанный вывод — им ответом считает plain
    let stderr = '';
    let errAt = 0;

    let fd = null;

    function slice(from, to) {
        const buf = Buffer.alloc(to - from);
        fs.readSync(fd, buf, 0, buf.length, from);
        return buf;
    }

    // читать, сколько есть, и отдавать строки; true — появились новые байты
    function poll() {
        let grew = false;
        let size = 0;
        try { size = fs.statSync(outFile).size; } catch { size = 0; }
        // файл мог появиться позже читателя (или исчезнуть) — открываем его
        // здесь, а не на создании читателя: иначе подхват после перезапуска
        // не увидел бы вывод, начатый уже после его старта
        if (fd === null && size > 0) {
            try { fd = fs.openSync(outFile, 'r'); } catch { /* файла нет — вывода нет */ }
        }
        if (fd !== null && size > readAt) {
            grew = true;
            const chunk = slice(readAt, size);
            readAt = size;
            const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
            const end = utf8End(buf);
            carry = buf.slice(end);
            const piece = buf.slice(0, end).toString('utf8');
            if (collect) stdout += piece;
            text += piece;
            const lines = text.split('\n');
            text = lines.pop();
            for (const line of lines) {
                // байты строки и её перевод строки — курсор идёт по ним
                lineEnd += Buffer.byteLength(line) + 1;
                if (line.trim()) onLine?.(line, lineEnd);
            }
        }
        // stderr нужен twofold: его рост — признак жизни процесса, а его текст —
        // причина ошибки хода
        try {
            const errSize = fs.statSync(errFile).size;
            if (errSize > errAt) {
                grew = true;
                const errFd = fs.openSync(errFile, 'r');
                try {
                    const buf = Buffer.alloc(errSize - errAt);
                    fs.readSync(errFd, buf, 0, buf.length, errAt);
                    stderr += buf.toString('utf8');
                } finally {
                    fs.closeSync(errFd);
                }
                errAt = errSize;
            }
        } catch { /* файла нет — пусто */ }
        return grew;
    }

    // последняя строка без перевода строки: она пришла целиком, просто без
    // знака конца строки. Отдаём её, когда процесс уже ушёл, — иначе последнее
    // событие потока (часто это ответ хода) терялось бы
    function flush() {
        if (!text) return;
        const line = text;
        text = '';
        lineEnd += Buffer.byteLength(line);
        if (line.trim()) onLine?.(line, lineEnd);
    }

    function close() {
        flush();
        if (fd === null) return;
        fs.closeSync(fd);
        fd = null;
    }

    return { poll, flush, close, lineEnd: () => lineEnd, stdout: () => stdout, stderr: () => stderr };
}

module.exports = { create, utf8End };
