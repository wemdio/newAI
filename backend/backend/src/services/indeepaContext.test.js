import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIndeepaContext } from './indeepaContext.js';
import { indeepaCriteria } from './indeepaLeadPolicy.js';
import { preFilterMessages } from '../validators/messagePreFilter.js';
import {
  buildBatchAnalysisPrompts, buildUserPromptForMessage, buildVerificationPrompts
} from '../prompts/promptBuilder.js';

const config = {
  id: 62, user_id: 'tenant',
  lead_prompt: 'INDEEPA. КЛЮЧЕВЫЕ СЛОВА: цена, цену, акции, реклам, прайс. НЕ СЧИТАТЬ ЛИДОМ: реклама'
};
const other = { ...config, id: 63 };
const criteria = indeepaCriteria(config);
const message = (id, minute, text, overrides = {}) => ({
  id, chat_name: 'ЧАТ OZON | Клуб партнёров', user_id: 1234,
  message_time: new Date(Date.UTC(2026, 11, 21, 10, minute)).toISOString(),
  message: text, ...overrides
});
const filter = async (rows, cfg = config) =>
  (await preFilterMessages(rows, indeepaCriteria(cfg), { config: cfg })).passed;

test('linked price and promotion arrive together at all AI stages without rewriting the source', async () => {
  const first = message(1, 0, 'Как безопасно поднять цену на товар?', { chat_name: 'Рыжий М. — Чат' });
  const next = message(2, 2, 'И еще проблема что сразу слетаю с акции', { chat_name: first.chat_name });
  const source = [next, first];
  const ready = await filter(createIndeepaContext().prepare(source, config));
  assert.deepEqual(ready.map(row => row.id), [2, 1]);
  assert.equal(ready[1]._indeepaContext, undefined);
  assert.equal(next._indeepaContext, undefined);
  assert.deepEqual(ready[0]._indeepaContext, [first.message]);
  assert.equal(ready[0].message, next.message);
  for (const prompt of [
    buildBatchAnalysisPrompts([ready[0]], criteria).userPrompt,
    buildUserPromptForMessage(ready[0], criteria),
    buildVerificationPrompts(ready[0], {}, criteria).userPrompt
  ]) {
    assert.ok(prompt.includes('"previous_by_author":' + JSON.stringify([first.message])));
    assert.ok(prompt.includes('"id":"2"'));
    assert.ok(!prompt.includes('"id":"1"'));
    assert.ok(!prompt.includes('1234'));
  }
});

test('price reset across cycles: only new fragments qualify, retries retain the same evidence', async () => {
  const store = createIndeepaContext();
  const first = message(1, 0, 'У меня Озон постоянно срезает цену');
  const reset = message(2, 4, 'Через 30 дней обнуляются настройки цены');
  const loss = message(3, 8, 'А если посчитать затраты, оказывается минусе продажи');
  const repeat = message(4, 12, 'Теперь каждый 30 дней надо грузить постоянно цену');
  store.prepare([first], config);
  store.prepare([reset], config);
  assert.deepEqual(await filter([loss]), []);
  const result = await filter(store.prepare([loss, repeat], config));
  assert.deepEqual(result.map(r => r.id), [3, 4]);
  assert.deepEqual(result[0]._indeepaContext, [first.message, reset.message]);
  assert.deepEqual(store.prepare([loss], config), [result[0]]);
  assert.deepEqual(await filter(store.prepare([loss], other), other), []);
  store.clear();
  assert.deepEqual(await filter(store.prepare([loss], config)), []);
});

test('no pooling across clients, authors, chats, topics, bad data, edits, or expired intervals', () => {
  let clock = 0;
  const store = createIndeepaContext(() => clock);
  const first = message(1, 0, 'Как безопасно поднять цену?');
  store.prepare([first], config);
  const next = message(2, 15, 'Сразу вылетаю из акции');
  assert.deepEqual(store.prepare([next], config)[0]._indeepaContext, [first.message]);
  for (const change of [
    { user_id: 1235 }, { user_id: null }, { user_id: -1234 }, { chat_name: '' },
    { chat_name: 'Другой чат OZON' }, { message_time: 'invalid' },
    { message_time: first.message_time }, { message: 'Спасибо!' }, { message: 'Запущена реклама' },
    { message: 'Уже в минус!!!!!!!!!!!!' }, { message: first.message }
  ]) {
    const candidate = { ...next, ...change };
    assert.equal(store.prepare([candidate], config)[0]._indeepaContext, undefined);
  }
  for (const cfg of [other, { ...config, user_id: 'different' }, { ...config, lead_prompt: 'other' }]) {
    assert.equal(store.prepare([next], cfg)[0]._indeepaContext, undefined);
  }
  assert.equal(store.prepare([message(3, 31, 'Снова слетаю с акции')], config)[0]._indeepaContext, undefined);
  clock += 15 * 60000 + 1;
  assert.equal(store.prepare([next], config)[0]._indeepaContext, undefined);
});

test('a long thread retains the opening problem without linking unrelated conversation', () => {
  const rows = Array.from({ length: 9 }, (_, i) => message(i, i, 'Цена на товар упала на ' + i));
  const result = createIndeepaContext().prepare(rows, config);
  assert.deepEqual(result.at(-1)._indeepaContext, [0, 5, 6, 7].map(i => rows[i].message));
  const unrelated = rows.map(row => ({ ...row, chat_name: 'Форум разработчиков' }));
  assert.deepEqual(createIndeepaContext().prepare(unrelated, config), unrelated);
});

test('Indeepa alone admits manual seller payout calculations, not generic reports or spam', async () => {
  const rows = ['отчёты', 'о четы', 'о тчеты'].map((word, i) =>
    message(i, i, 'Сбрасываю ' + word + '. Посчитай сколько мне в среднем перечисляет Озон'));
  rows.push(message(4, 4, 'Сбрасываю отчёты на проверку'),
    message(5, 5, 'Сверяю отчёты по выплатам', { chat_name: 'Работа' }),
    message(6, 6, 'Сверяю отчёты по выплатам!!!!!!!!!!!!'));
  assert.deepEqual((await filter(rows)).map(r => r.id), [0, 1, 2]);
  assert.deepEqual(await filter(rows, other), []);
});
