const test = require('node:test');
const assert = require('node:assert/strict');
const { anchorsOf } = require('./anchors.js');

const report = `UI element: div#topbar.topbar [div, выбрано «»]
Section: «тег модели над ответом: тоже один стиль на все три отображения», строки 62–167
Comment: сделай меньше ширину, сделай до ширины значка версии`;

test('тип задачи берётся из Comment, а не из Section', () => {
    assert.equal(anchorsOf(report).kind.id, 'styles');
});

test('имя раздела из Section не становится поисковым запросом', () => {
    assert.ok(!anchorsOf(report).phrases.some((p) => p.includes('тег модели')));
});

test('wiring по-прежнему опознаётся, когда он прямо в Comment', () => {
    assert.equal(anchorsOf('Comment: лента и ленты расходятся').kind.id, 'wiring');
});
