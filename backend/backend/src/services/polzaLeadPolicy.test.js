import test from 'node:test';
import assert from 'node:assert/strict';
import { initializeDatabase } from '../config/database.js';
import { initializeOpenRouter } from '../config/openrouter.js';
import { analyzeBatch, doubleCheckLead } from './messageAnalyzer.js';
import { saveDetectedLead } from './leadDetector.js';
import { createPolzaBalanceAlert } from './polzaBalanceAlert.js';
import { isColdEmailRequest, isPolzaConfig, polzaCriteria, reviewPolzaCandidates, canAcceptPolzaRepeat } from './polzaLeadPolicy.js';

const config = { id: 2, user_id: 'internal', telegram_channel_id: '-123', telegram_min_confidence: 90,
  lead_prompt: 'Находить для Polza Agency только прямые заказы на выполнение аутрича.' };
const other = { ...config, id: 57 };
const now = Date.parse('2026-11-25T09:43:28Z');
const request = { id: 2, username: 'buyer', message_time: '2026-11-25T09:41:03Z',
  message: 'Ищу специалистов по настройке Cold Email компаний и Telegram компаний. У меня своё маркетинговое агентство' };
const old = { id: 100, message_id: 1, sender_id: 'buyer', confidence_score: 88, detected_at: '2026-11-24T13:14:39Z',
  is_contacted: false, posted_to_telegram: false, lead_status: 'lead' };

test('Polza only: route explicit campaign requests but not bare mailing lists, staff or PR', () => {
  assert.equal(isPolzaConfig(other), false);
  assert.equal(isPolzaConfig({ ...config, lead_prompt: 'Other project' }), false);
  assert.ok(polzaCriteria(config).startsWith(config.lead_prompt));
  for (const message of [request.message, 'Ищем специалистов по B2B-лидогенерации\nCold Email Specialist\nОпыт запуска холодных email-кампаний',
    'Ищем специалиста по емейл аутрич, прошу писать сразу с кейсами', 'Нужен подрядчик на холодные письма']) {
    assert.ok(isColdEmailRequest({ ...request, message }, now));
  }
  for (const message of ['Ищем специалиста по email-рассылкам. Нужно подготовить базу и отправить 2000 писем.',
    'Ищем Cold Email Specialist в штат', 'Ищу работу в cold email', 'Готовим статью про email-аутрич, нужны эксперты']) {
    assert.equal(isColdEmailRequest({ ...request, message }, now), false);
  }
});

test('batch and single results use independent scores, never a floor, and keep failed reviews for retry', async () => {
  for (const score of [0, 88]) {
    const first = { isMatch: score > 0, aiResponse: { ...(score && { id: '2' }), confidence_score: score },
      metadata: score ? {} : { messageId: 2 } };
    const results = { analyzed: [first], matches: score ? [{ message: request, analysis: first }] : [] };
    for (const [decision, scores, retry] of [
      [{ verified: true, confidence: 96 }, [96], []], [{ verified: true, confidence: 88 }, [88], []],
      [{ verified: false }, [], []], [{ verified: true, confidence: 101 }, [], []], [{ retryable: true }, [], [2]]
    ]) {
      const checked = await reviewPolzaCandidates([request], results, config, async () => decision, now);
      assert.deepEqual(checked.matches.map(m => m.analysis.aiResponse.confidence_score), scores);
      assert.deepEqual(checked.retryIds, retry);
    }
    for (const [cfg, clock] of [[other, now], [config, now + 3600000]]) {
      const checked = await reviewPolzaCandidates([request], results, cfg, assert.fail, clock);
      assert.deepEqual(checked.matches, results.matches);
    }
  }
});

test('only a new qualifying repeat can bypass unattended, undelivered previous leads', () => {
  const accepts = (previous, score = 90) => canAcceptPolzaRepeat(previous, request, score, config, now);
  assert.ok(accepts([old]));
  assert.ok(accepts([{ ...old, detected_at: new Date(now).toISOString() }]));
  assert.equal(accepts([old], 89), false);
  assert.equal(canAcceptPolzaRepeat([old], request, 96, other, now), false);
  for (const change of [{ posted_to_telegram: true }, { is_contacted: true }, { skip_reason: 'manual' },
    { notes: 'reviewed' }, { lead_status: 'not_lead' }, { sender_id: 'another' }, { message_id: 2 }, { message_id: 3 },
    { confidence_score: 95, detected_at: '2026-11-25T09:30:00Z' }]) {
    assert.equal(accepts([old, { ...old, ...change }]), false);
  }
});

test('save path preserves the earlier record and blocks exact repeats and other accounts', async t => {
  t.mock.method(Date, 'now', () => now);
  process.env.SUPABASE_URL = 'https://test.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-only';
  const inserted = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://test.invalid');
    const params = target.searchParams;
    let rows;
    if (options.method === 'POST') {
      rows = JSON.parse(options.body);
      inserted.push(rows);
    } else {
      assert.equal(options.method, 'GET');
      rows = params.has('message_id') ? inserted : [old];
    }
    return new Response(JSON.stringify(rows), { headers: { 'content-type': 'application/json' } });
  });
  initializeDatabase();
  const save = cfg => saveDetectedLead(cfg.user_id, request, { aiResponse: { confidence_score: 95 } }, cfg);
  assert.equal(await save(other), null);
  assert.equal((await save(config)).message_id, 2);
  assert.equal(await save(config), null);
  assert.equal(inserted.length, 1);
});

test('parallel billing errors send one plain internal notice, with shorter retry on delivery failure', async () => {
  let time = now;
  const calls = [];
  const notify = createPolzaBalanceAlert(async (...args) => {
    calls.push(args);
    if (calls.length === 1) throw new Error('offline');
  }, () => time);
  await notify(other);
  await Promise.all([notify(config), notify(config)]);
  await notify(config);
  assert.equal(calls.length, 1);
  time += 300000;
  await notify(config);
  await notify(config);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0], config.telegram_channel_id);
  assert.match(calls[1][1], /402.*requesty\.ai/);
  time += 6 * 3600000;
  await notify(config);
  assert.equal(calls.length, 3);
});

test('402 reaches the alert hook from batch, individual and verification, without consuming failures', async t => {
  const client = initializeOpenRouter('mock-key');
  let status = 402;
  const notify = t.mock.fn();
  const options = { onPaymentRequired: notify };
  t.mock.method(client.chat.completions, 'create', async () => { throw Object.assign(new Error('denied'), { status }); });
  t.mock.method(globalThis, 'setTimeout', fn => { queueMicrotask(fn); });
  for (const useBatchApi of [true, false]) {
    const result = await analyzeBatch([request], config.lead_prompt, null, { ...options, useBatchApi });
    assert.equal(result.failed[0].message.id, 2);
    assert.equal(result.stats.analyzed, 0);
  }
  const check = () => doubleCheckLead(request, { confidence_score: 88 }, config.lead_prompt, null, null, options);
  assert.equal((await check()).retryable, true);
  assert.equal(notify.mock.callCount(), 3);
  status = 429;
  await check();
  assert.equal(notify.mock.callCount(), 3);
});
