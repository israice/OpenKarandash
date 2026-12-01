// Тесты цен моделей: что считается бесплатным, какие провайдеры в список не
// попадают и что делает фильтр, когда цен нет вообще.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// папка данных теста — своя, чтобы не трогать снимок рабочего сервера
process.env.DATA_DIR = path.join('DATA', `.test-model-prices-${Date.now().toString(36)}`);
const prices = require('./model-prices.js');

const ROOT = path.join(__dirname, '..', '..');
const CACHE_FILE = path.join(ROOT, process.env.DATA_DIR, 'model-free.json');

test('бесплатна модель с нулевой ценой входа и выхода', () => {
    const snapshot = prices.freeSnapshot({
        opencode: {
            models: {
                'beam-free': { cost: { input: 0, output: 0 } },
                'paid-model': { cost: { input: 1, output: 2 } },
                'output-paid': { cost: { input: 0, output: 3 } },
                'no-cost': {},
            },
        },
    });
    assert.deepEqual(snapshot, { opencode: ['beam-free'] });
});

test('модель без цены бесплатной не считается', () => {
    const snapshot = prices.freeSnapshot({ opencode: { models: { 'no-cost': {} } } });
    assert.deepEqual(snapshot, {});
});

test('запрещённые провайдеры в снимок не попадают', () => {
    const snapshot = prices.freeSnapshot({
        omniroute: { models: { 'some-model': { cost: { input: 0, output: 0 } } } },
        apinex: { models: { 'other-model': { cost: { input: 0, output: 0 } } } },
        opencode: { models: { 'beam-free': { cost: { input: 0, output: 0 } } } },
    });
    assert.deepEqual(snapshot, { opencode: ['beam-free'] });
});

test('в каталоге остаются только бесплатные', () => {
    const keys = prices.keysOf({ opencode: ['beam-free'], nvidia: ['nemotron-3.5-lightning'] });
    const kept = prices.freeOnly([
        'opencode/beam-free',
        'opencode/paid-model',
        'nvidia/nemotron-3.5-lightning',
        'unknown-provider/some-model',
    ], keys);
    assert.deepEqual(kept, ['opencode/beam-free', 'nvidia/nemotron-3.5-lightning']);
});

test('без цен каталог режется по суффиксу имени', () => {
    const kept = prices.freeOnly([
        'openrouter/baidu/ernie:free',
        'openrouter/paid/model',
        'openrouter/openrouter/free',
        'aihubmix/ling-3.0-flash-free',
    ], null);
    assert.deepEqual(kept, [
        'openrouter/baidu/ernie:free',
        'openrouter/openrouter/free',
        'aihubmix/ling-3.0-flash-free',
    ]);
});

test('свежий снимок читается без сети', async () => {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({
        checkedAt: Date.now(),
        etag: 'W/"test"',
        providers: { opencode: ['beam-free'] },
    }), 'utf8');
    const keys = await prices.loadFreeKeys();
    assert.ok(keys instanceof Set);
    assert.ok(keys.has('opencode/beam-free'));
    assert.equal(keys.size, 1);
});

test('после теста папка данных сносится', () => {
    fs.rmSync(path.join(ROOT, process.env.DATA_DIR), { recursive: true, force: true });
});
