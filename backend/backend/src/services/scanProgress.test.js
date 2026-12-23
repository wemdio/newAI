import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropInactiveScanState, processScanPage, takeScanHandoff } from './scanProgress.js';

test('deployment handoff is scoped to active accounts and consumed once; no stale replay', t => {
  const dir = mkdtempSync(join(tmpdir(), 'scan-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'positions.json');
  const users = [{ user_id: 'a' }, { user_id: 'b' }];
  const now = Date.now();
  const save = positions => writeFileSync(path, JSON.stringify({ positions, createdAt: now }));
  assert.equal(takeScanHandoff(users, path, now).size, 0);
  save({ a: 120, b: 0 });
  assert.throws(() => takeScanHandoff(users, path, now), /Incomplete/);
  save({ a: 120, b: 110, inactive: 70 });
  assert.deepEqual([...takeScanHandoff(users, path, now + 300000)], [['a', 120], ['b', 110]]);
  assert.equal(takeScanHandoff(users, path, now + 300001).size, 0);
  save({ a: 100, b: 90 });
  assert.equal(takeScanHandoff(users, path, now + 600001).size, 0);
});

test('partial failure retains cursor and retries only failed messages', async () => {
  const messages = [10, 20, 30].map(id => ({ id }));
  const done = new Set();
  const first = await processScanPage(messages, 0, done, async () => [20]);
  assert.equal(first.lastProcessedId, 10);
  assert.deepEqual([...done], ['30']);
  const second = await processScanPage(messages.slice(1), 10, done, async pending => {
    assert.deepEqual(pending.map(m => m.id), [20]);
    return [];
  });
  assert.equal(second.lastProcessedId, 30);
  assert.equal(done.size, 0);
});

test('all failures and thrown errors never advance progress', async () => {
  const messages = [{ id: 10 }, { id: 11 }];
  const done = new Set();
  assert.equal((await processScanPage(messages, 5, done, async () => [10, 11])).lastProcessedId, 5);
  await assert.rejects(processScanPage(messages, 5, done, async () => { throw Error('429'); }));
  assert.equal(done.size, 0);
});

test('later messages are processed once while an earlier failure remains', async () => {
  const done = new Set(['20']);
  const result = await processScanPage([10, 20, 30].map(id => ({ id })), 0, done, async pending => {
    assert.deepEqual(pending.map(m => m.id), [10, 30]);
    return [10];
  });
  assert.equal(result.lastProcessedId, 0);
  assert.deepEqual([...done], ['20', '30']);
});

test('unknown failure IDs cannot silently acknowledge a page', async () => {
  const done = new Set();
  await assert.rejects(processScanPage([{ id: 10 }], 0, done, async () => [99]));
  assert.equal(done.size, 0);
});

test('a paused account loses its position; active accounts keep theirs', () => {
  const positions = new Map([['on', 100], ['off', 90]]);
  const completed = new Map([['on', new Set(['101'])], ['off', new Set(['91'])]]);
  const retryAt = new Map([['off', 5]]);
  const sleeping = new Map([['on', false], ['off', true]]);
  const stores = [positions, completed, retryAt, sleeping];
  assert.deepEqual(dropInactiveScanState([{ user_id: 'on' }], stores), ['off']);
  assert.deepEqual([...positions], [['on', 100]]);
  assert.deepEqual([...completed.get('on')], ['101']);
  assert.ok(stores.every(store => !store.has('off')));
  // Reactivation: no position, so the scanner starts from the newest message.
  assert.deepEqual(dropInactiveScanState([{ user_id: 'on' }, { user_id: 'off' }], stores), []);
  assert.equal(positions.get('off'), undefined);
  assert.equal(positions.get('on'), 100);
});

test('switching off the last account clears its position too', () => {
  const positions = new Map([['only', 7]]);
  assert.deepEqual(dropInactiveScanState([], [positions]), ['only']);
  assert.equal(positions.size, 0);
});
