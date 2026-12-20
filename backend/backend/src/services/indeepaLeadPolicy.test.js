import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initializeDatabase } from '../config/database.js';
import { buildBatchAnalysisPrompts, buildVerificationPrompts } from '../prompts/promptBuilder.js';
import { extractKeywords, preFilterMessages } from '../validators/messagePreFilter.js';
import { indeepaAuthorId, indeepaCriteria, isIndeepaConfig } from './indeepaLeadPolicy.js';
import { saveDetectedLead } from './leadDetector.js';
import { checkDuplicateLead } from './telegramPoster.js';

const config = {
  id: 62, user_id: 'tenant', telegram_min_confidence: 0,
  lead_prompt: '[LEAD_MODE: REQUEST]\nINDEEPA. КЛЮЧЕВЫЕ СЛОВА: СПП, ДРР, репрайс, конкурент.\nНЕ СЧИТАТЬ ЛИДОМ: самореклама'
};
const other = { ...config, id: 63 };
const cases = [
  'Не подскажите программу, с помощью которой можно отследить спп?',
  'Как вообще смотрите сейчас СПП конкурентов? Что порекомендуете?',
  'Кто пользуется репрайсером, напишите в личку, пожалуйста.',
  'Что посоветуете для контроля ДрР?',
  'Ищу дРр_отчёт, спп2, хспп и сППшку',
  'СПП!!!!!!!!!!!!'
].map((message, id) => ({ message, id, chat_name: 'Рыжий М. — Чат' }));

test('only Indeepa admits standalone positive metric tokens; quality checks remain in force', async () => {
  const filter = async cfg => (await preFilterMessages(cases, indeepaCriteria(cfg), { config: cfg }))
    .passed.map(m => m.id);
  assert.deepEqual(await filter(config), [0, 1, 2, 3]);
  assert.deepEqual(await filter(other), [1, 2]);
  assert.equal(isIndeepaConfig({ ...config, lead_prompt: 'Другой клиент: СПП, ДРР' }), false);
  assert.deepEqual(extractKeywords(config.lead_prompt, other), extractKeywords(config.lead_prompt));
  const onlyExcluded = extractKeywords('INDEEPA. цены\nНЕ СЧИТАТЬ ЛИДОМ: СПП ДРР', config);
  assert.ok(!onlyExcluded.includes('спп') && !onlyExcluded.includes('дрр'));
});

test('the same recommendation guidance reaches batch and verification, without changing other prompts', () => {
  const criteria = indeepaCriteria(config);
  assert.equal(indeepaCriteria(other), other.lead_prompt);
  for (const { systemPrompt } of [
    buildBatchAnalysisPrompts(cases, criteria),
    buildVerificationPrompts(cases[0], { confidence_score: 76 }, criteria)
  ]) {
    assert.ok(systemPrompt.includes(criteria));
    assert.match(systemPrompt, /СПП конкурентов/);
    assert.match(systemPrompt, /Кто пользуется репрайсером/);
    assert.match(systemPrompt, /саморекламу/);
  }
});

test('only positive, unambiguous Telegram author IDs for the matching tenant are used', () => {
  const author = { user_id: 12345678901 };
  assert.equal(indeepaAuthorId(config, 'tenant', author), '12345678901');
  assert.equal(indeepaAuthorId(config, 'tenant', { user_id: '12345678901' }), '12345678901');
  assert.equal(indeepaAuthorId(config, 'other', author), null);
  assert.equal(indeepaAuthorId(other, 'tenant', author), null);
  for (const user_id of [null, undefined, 0, -1, '', '0', 1.2, 'unknown', 2 ** 54, [7123]]) {
    assert.equal(indeepaAuthorId(config, 'tenant', { user_id }), null);
  }
});

test('seven-day author lookup covers legacy rows, changed text, renamed users and delivery retries', async t => {
  const saved = { id: 1, user_id: 7123, message: 'Конкуренты дешевле, покупатель уходит к конкурентов' };
  const edited = { ...saved, id: 2, message: 'Конкуренты дешевле, покупатель уходит к конкурентам' };
  const now = Date.parse('2026-12-19T20:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const env = { ...process.env };
  process.env.SUPABASE_URL = 'https://test.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-key';
  t.after(() => {
    for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
  });
  const queries = [];
  let lookupFails = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://test.invalid');
    assert.equal(target.pathname, '/rest/v1/detected_leads');
    assert.equal(options.method, 'GET');
    const q = target.searchParams;
    queries.push(q);
    const author = q.get('messages.user_id');
    if (author && lookupFails) return new Response('{"message":"lookup failed"}', { status: 400 });
    return new Response(JSON.stringify(author === 'eq.7123' ? [{ id: 10 }] : []),
      { headers: { 'content-type': 'application/json' } });
  });
  initializeDatabase();
  const analysis = { aiResponse: { confidence_score: 80, matched_criteria: [], reasoning: 'test' } };
  assert.equal(await saveDetectedLead('tenant', edited, analysis, config), null);
  assert.equal(await saveDetectedLead('tenant', { ...edited, username: 'new_handle' }, analysis, config), null);
  assert.ok((await checkDuplicateLead(edited, 'tenant', 7, config)).isDuplicate);
  assert.ok(!(await checkDuplicateLead({ ...edited, user_id: 7124 }, 'tenant', 7, config)).isDuplicate);
  assert.equal(queries.length, 6);
  for (const i of [1, 3, 4, 5]) {
    assert.match(queries[i].get('select'), /messages!inner\(user_id\)/);
    assert.equal(queries[i].get('user_id'), 'eq.tenant');
    assert.equal(queries[i].get('detected_at'), 'gte.2026-12-12T20:00:00.000Z');
    assert.equal(queries[i].get('posted_to_telegram'), i >= 4 ? 'eq.true' : null);
    assert.equal(queries[i].get('messages.user_id'), i === 5 ? 'eq.7124' : 'eq.7123');
  }
  await checkDuplicateLead(edited, 'tenant', 7, other);
  assert.equal(queries.at(-1).has('messages.user_id'), false);
  lookupFails = true;
  await assert.rejects(saveDetectedLead('tenant', edited, analysis, config));
  await assert.rejects(checkDuplicateLead(edited, 'tenant', 7, config));
});
