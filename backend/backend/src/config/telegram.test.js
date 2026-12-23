import test from 'node:test';
import assert from 'node:assert/strict';
import { createLeadKeyboard, formatLeadMessage, getMessageLink } from './telegram.js';

const analysis = { confidence_score: 78, reasoning: 'Проблема с ценой', matched_criteria: ['акции и цены'] };
const hidden = {
  id: 5760258,
  first_name: 'Alex',
  last_name: 'Vasilev',
  username: null,
  chat_name: 'WB Ozon | Чат селлеров',
  message_time: '2026-12-20T06:31:21+00:00',
  message: 'В акциях товар отсутствует',
  profile_link: 'Профиль скрыт. Сообщение в чате "WB Ozon | Чат селлеров": https://t.me/ozon_help/147029'
};

test('a lead without a username carries the message link in the text and the button', () => {
  assert.match(formatLeadMessage(hidden, analysis), /• \*Ссылка на сообщение:\* https:\/\/t\\\.me\/ozon\\_help\/147029\n/);
  assert.deepEqual(createLeadKeyboard(hidden).inline_keyboard, [[{
    text: '💬 Открыть сообщение',
    url: 'https://t.me/ozon_help/147029'
  }]]);
});

test('a lead with a username keeps the current card and button', () => {
  const lead = { ...hidden, username: 'alex_v', profile_link: 'https://t.me/alex_v' };
  const card = formatLeadMessage(lead, analysis);
  assert.ok(card.includes('@alex\\_v'));
  assert.ok(!card.includes('Ссылка на сообщение'));
  assert.equal(createLeadKeyboard(lead).inline_keyboard[0][0].url, 'https://t.me/alex_v');
});

test('a private chat or a link inside the chat title gives no message link', () => {
  const profile_link = 'Профиль скрыт. Сообщение в приватном чате "Чат https://t.me/other/1" (ID сообщения: 5)';
  assert.equal(getMessageLink({ profile_link }), null);
  assert.ok(!formatLeadMessage({ ...hidden, profile_link }, analysis).includes('Ссылка на сообщение'));
  assert.deepEqual(createLeadKeyboard({ ...hidden, profile_link }).inline_keyboard, []);
});
