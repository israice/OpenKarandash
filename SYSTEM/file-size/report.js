// Вывод для `npm run check`: история долгов видна сразу, без отдельного скрипта.
function format({ violations, measured, resolved, maxLines }) {
    const out = violations.length
        ? [`новые и выросшие файлы длиннее ${maxLines} строк (DOCS/decisions/142):`,
            ...violations.map((item) => `  ${item.lines}\t${item.file}\t${item.reason === 'new' ? 'новый' : 'вырос'}`)]
        : [`чисто: новых и выросших файлов длиннее ${maxLines} строк нет`];
    if (measured.length) {
        out.push(`все длинные файлы (${measured.length}):`);
        for (const item of measured) out.push(`  ${item.lines}\t${item.file}`);
    }
    if (resolved.length) out.push(`закрытые долги — убрать из базы: ${resolved.join(', ')}`);
    return out.join('\n');
}

module.exports = { format };
