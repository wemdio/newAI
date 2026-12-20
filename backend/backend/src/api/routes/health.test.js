import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { initializeDatabase } from '../../config/database.js';
import { healthHandler } from './health.js';

test('GET /health checks scanner readiness without scanning history or reading secrets', async t => {
  const env = process.env;
  process.env = {
    ...env,
    SUPABASE_URL: 'https://health.invalid',
    SUPABASE_SERVICE_ROLE_KEY: 'private-db-key',
    TELEGRAM_BOT_TOKEN: 'private-telegram-token',
    OPENROUTER_API_KEY: ''
  };
  t.after(() => { process.env = env; });

  const server = express().get('/health', healthHandler).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/health';
  const httpFetch = globalThis.fetch;
  const probes = [];
  let scenario;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const { origin, pathname, searchParams: query } = new URL(input);
    assert.equal(origin, 'https://health.invalid');
    assert.equal(options.method, 'GET');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(query.get('select'), 'id');
    assert.equal(query.get('limit'), '1');
    const messages = pathname === '/rest/v1/messages';
    const missing = query.has('or');
    if (messages) {
      assert.equal(query.get('order'), 'id.desc');
    } else {
      assert.equal(pathname, '/rest/v1/user_config');
      assert.equal(query.get('is_active'), 'eq.true');
      if (missing) assert.equal(query.get('or'), '(openrouter_api_key.is.null,openrouter_api_key.match.^[[:space:]]*$)');
    }
    probes.push(messages ? 'messages' : missing ? 'missing' : 'active');
    if ((messages && scenario === 'db failure') || (missing && scenario === 'config failure')) {
      return Response.json({ code: '57014', message: 'private-error-detail' }, { status: 500 });
    }
    const found = messages ? scenario !== 'empty history'
      : missing ? scenario === 'missing key' : scenario !== 'no clients';
    return Response.json(found ? [{ id: 123456789 }] : []);
  });
  initializeDatabase();

  async function check(name, status, component, expected) {
    scenario = name;
    probes.length = 0;
    const response = await httpFetch(url);
    const body = await response.json();
    assert.equal(response.status, status, name);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(body.status, status === 200 ? 'healthy' : 'degraded');
    assert.equal(body.checks[component].status, expected);
    assert.doesNotMatch(JSON.stringify(body), /private-|123456789/);
    assert.deepEqual(probes.sort(), process.env.OPENROUTER_API_KEY.trim()
      ? ['active', 'messages'] : ['active', 'messages', 'missing']);
  }

  await check('per-client keys', 200, 'openrouter', 'configured');
  await check('empty history', 200, 'database', 'healthy');
  await check('missing key', 503, 'openrouter', 'not_configured');
  await check('no clients', 503, 'openrouter', 'not_configured');
  await check('db failure', 503, 'database', 'unhealthy');
  await check('config failure', 503, 'openrouter', 'unhealthy');
  process.env.OPENROUTER_API_KEY = 'private-global-key';
  await check('missing key', 200, 'openrouter', 'configured');
  process.env.TELEGRAM_BOT_TOKEN = ' ';
  await check('no token', 503, 'telegram', 'not_configured');
});
