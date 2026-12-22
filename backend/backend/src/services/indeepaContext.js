import { hasSellerContext, indeepaAuthorId, isIndeepaConfig } from './indeepaLeadPolicy.js';
import { checkMessageQuality } from '../validators/messagePreFilter.js';

const WINDOW = 15 * 60 * 1000;
const ECONOMICS = /(?<![а-яё])цен(?:[аыуеойник]|(?![а-яё]))|прайс|марж|себестоим|убыто|в минус|акци[ияю]|скидк|юнитк|прибыл|затрат|отч[её]т|начислен|выплат|оцифров|репра[ий]/i;
const ADS = /реклам|бидд?ер|(?<![а-яё])ставк|бюджет|(?<![а-яё])(?:дрр|рк)(?![а-яё])/i;
const SHARED = /(?<![а-яё])спп(?![а-яё])|расход|соинвест/i;
const DETAIL = /слетаю|вылетаю|обнуля|сбрасыва|вручную|не успева|разброс|отклонен|автоматиз|синхрониз/i;

function topics(text) {
  if (SHARED.test(text)) return 3;
  return (ECONOMICS.test(text) ? 1 : 0) | (ADS.test(text) ? 2 : 0);
}

// Only live, already fetched pages participate. No history reads or extra scan IDs.
export function createIndeepaContext(now = Date.now) {
  const recent = new Map();
  const clear = () => recent.clear();

  function prepare(messages, config) {
    if (!isIndeepaConfig(config) || !config.user_id) return messages;
    const clock = now();
    for (const [key, entries] of recent) {
      const live = entries.filter(entry => clock - entry.seen <= WINDOW);
      if (live.length) recent.set(key, live);
      else recent.delete(key);
    }

    // Telegram time, not import order: a delayed page may contain out-of-order messages.
    const output = [...messages];
    const sorted = messages.map((row, i) => ({ row, i, time: Date.parse(row.message_time) }))
      .filter(item => Number.isFinite(item.time)).sort((a, b) => a.time - b.time);
    for (const { row, i, time } of sorted) {
      const author = indeepaAuthorId(config, config.user_id, row);
      if (!author || !row.chat_name?.trim() || !checkMessageQuality(row).isQuality) continue;
      const text = row.message.trim();
      const topic = topics(text);
      if (!topic && !DETAIL.test(text)) continue;
      // The shared messages table carries the exact chat name, not a Telegram chat ID.
      const key = JSON.stringify([config.user_id, row.chat_name, author]);
      const entries = recent.get(key) || [];
      const prior = entries.filter(entry => entry.time < time && time - entry.time <= WINDOW &&
        entry.id !== row.id && entry.text !== text && (!topic || (entry.topic & topic)));
      if (prior.length && (hasSellerContext(row.chat_name) || hasSellerContext(text) ||
          prior.some(entry => hasSellerContext(entry.text)))) {
        // Preserve the original problem even in a long exchange.
        const context = prior.length > 4 ? [prior[0], ...prior.slice(-3)] : prior;
        output[i] = { ...row, _indeepaContext: context.map(entry => entry.text) };
      }
      // Do not chain fragments through a generic follow-up, retry, or Telegram edit.
      if (!topic || text.length > 500 || entries.some(e => e.id === row.id || e.time === time || e.text === text)) continue;
      entries.push({ id: row.id, time, seen: clock, topic, text });
      entries.sort((a, b) => a.time - b.time);
      recent.set(key, entries.slice(-24));
    }
    return output;
  }
  return { prepare, clear };
}
