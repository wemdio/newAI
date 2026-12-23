import { readFileSync, unlinkSync } from 'node:fs';

// Optional deployment handoff, placed outside the web root before the first poll.
// Consume once: a later restart or a reactivated account must not replay this page.
export function takeScanHandoff(activeUsers, path = '.scan-resume.json', now = Date.now()) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  const { createdAt, positions } = JSON.parse(raw);
  const cursors = new Map();
  if (Number.isSafeInteger(createdAt) && createdAt <= now && now - createdAt <= 10 * 60000) {
    for (const { user_id } of activeUsers) {
      const id = positions?.[user_id];
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Incomplete scan handoff');
      cursors.set(user_id, id);
    }
  }
  unlinkSync(path);
  return cursors;
}

// Forget the read position (and retry/sleep state) of accounts that are switched off,
// so a reactivated account starts from new messages instead of replaying the pause.
// Call only with a successfully loaded list: an empty list means everyone is off.
export function dropInactiveScanState(activeUsers, stores) {
  const activeIds = new Set(activeUsers.map(user => user.user_id));
  const dropped = new Set();
  for (const store of stores) {
    for (const userId of store.keys()) {
      if (activeIds.has(userId)) continue;
      store.delete(userId);
      dropped.add(userId);
    }
  }
  return [...dropped];
}

// Keep the cursor before the first failure, while avoiding repeated paid analysis
// of later messages that have already completed in this polling page.
export const processScanPage = async (messages, previousId, completedIds, processMessages) => {
  const pending = messages.filter(message => !completedIds.has(String(message.id)));
  const failures = new Set((await processMessages(pending)).map(String));
  const pendingIds = new Set(pending.map(message => String(message.id)));
  for (const id of failures) {
    if (!pendingIds.has(id)) throw new Error('Failure ID does not belong to scan page');
  }
  for (const message of pending) {
    if (!failures.has(String(message.id))) completedIds.add(String(message.id));
  }
  let lastProcessedId = previousId;
  for (const message of messages) {
    if (!completedIds.has(String(message.id))) break;
    lastProcessedId = message.id;
    completedIds.delete(String(message.id));
  }
  return { lastProcessedId, failedIds: [...failures] };
};
