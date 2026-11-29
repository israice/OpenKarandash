// База долгов хранит число строк на момент введения: новый файл или рост
// существующего — нарушение, а неизмененный долг ждёт своей очереди на раздел.
function compare(measured, baseline) {
    const violations = [];
    for (const item of measured) {
        const recorded = baseline[item.file];
        if (recorded === undefined) violations.push({ ...item, reason: 'new' });
        else if (item.lines > recorded) violations.push({ ...item, reason: 'grown' });
    }
    const present = new Set(measured.map((item) => item.file));
    const resolved = Object.keys(baseline).filter((file) => !present.has(file));
    return { violations, resolved };
}

module.exports = { compare };
