export const isPolzaConfig = config =>
  Number(config?.id) === 2 && /\bPolza Agency\b/i.test(config.lead_prompt || '');

export const polzaCriteria = config => `${config.lead_prompt}

УТОЧНЕНИЕ ДЛЯ POLZA AGENCY:
Прямой заказ Cold Email, включая субподряд для агентства, оценивай в 90–100, если заказчик явно ищет исполнителя холодной кампании и нет стоп-факторов.
«Ищем Cold Email Specialist для B2B-проектов, запуск кампаний, пришлите кейсы и условия сотрудничества» и «Ищу специалистов по настройке Cold Email и Telegram компаний, у меня агентство» — прямые заказы. Не снижай оценку за несколько направлений в одном сообщении, долгосрочное сотрудничество, отсутствие бюджета или опечатку в слове «кампания».
Не путай с трудоустройством в штат, поиском работы, рекламой своих услуг, сбором комментариев для статьи, советами или выбором софта. Обычная email-рассылка и подготовка базы без подтверждения холодного привлечения сами по себе недостаточны.`;

const EMAIL = /(?:cold[\s-]*e-?mails?|(?:e-?mail|[иеэ]м[еэа][ий]л)[\s-]*(?:outreach|аутрич)|(?:outreach|аутрич)[\s-]*(?:по\s+)?(?:e-?mail|[иеэ]м[еэа][ий]л|почте)|холодн[а-яё]*\s+(?:пис[ье]|e-?mail|[иеэ]м[еэа][ий]л))/iu;
const BUYER = /(?:^|[^\p{L}])(?:ищу|ищем|нуж(?:ен|ны|на)|требу(?:ется|ются)|посоветуйте|порекомендуйте|кто (?:сможет|занимается)|в поиске)(?!\p{L})/iu;
const EXCLUDED = /(?:в штат(?![а-яё])|оклад|полная занятость|трудовой договор|ищу (?:работу|проекты)|не ищ[уе]|для статьи|готовим статью)/iu;

// A text match only requests another verdict. It never grants a passing score.
export function isColdEmailRequest(message, now = Date.now()) {
  const age = now - Date.parse(message.message_time);
  const text = String(message.message || '').replace(/\s+/g, ' ');
  return age >= 0 && age <= 3600000 && EMAIL.test(text) && BUYER.test(text) && !EXCLUDED.test(text);
}

export async function reviewPolzaCandidates(messages, results, config, review, now = Date.now()) {
  const threshold = Number(config.telegram_min_confidence);
  if (!isPolzaConfig(config) || !(threshold > 0)) return { matches: results.matches, retryIds: [] };
  const analyzed = new Map(results.analyzed.map(r => [String(r.aiResponse.id ?? r.metadata.messageId), r]));
  const matches = new Map(results.matches.map(m => [String(m.message.id), m]));
  const retryIds = [];
  for (const message of messages) {
    const key = String(message.id);
    const first = analyzed.get(key);
    if (!first || (first.isMatch && first.aiResponse.confidence_score >= threshold) ||
        !isColdEmailRequest(message, now)) continue;
    const decision = await review(message, first.aiResponse);
    matches.delete(key);
    if (decision.retryable) {
      retryIds.push(message.id);
      continue;
    }
    if (!decision.verified || !Number.isInteger(decision.confidence) ||
        decision.confidence < 70 || decision.confidence > 100) continue;
    matches.set(key, {
      message, independentlyVerified: true,
      analysis: {
        ...first, isMatch: true,
        aiResponse: { ...first.aiResponse, is_match: true, confidence_score: decision.confidence,
          reasoning: '[AI ✓] ' + decision.reasoning, matched_criteria: ['заказ Cold Email'] }
      }
    });
  }
  return { matches: [...matches.values()], retryIds };
}

// Leave previously reviewed leads and the three-hour Telegram retry queue alone.
export function canAcceptPolzaRepeat(previous, message, score, config, now) {
  const threshold = Number(config.telegram_min_confidence);
  const sentAt = Date.parse(message.message_time);
  return isPolzaConfig(config) && threshold > 0 && Number.isFinite(score) && score >= threshold &&
    Boolean(message.username) && sentAt <= now && now - sentAt <= 3600000 &&
    previous.every(lead => lead.posted_to_telegram === false && lead.is_contacted === false &&
      lead.lead_status === 'lead' && !lead.notes && !lead.skip_reason &&
      lead.sender_id === message.username && Number(lead.message_id) < Number(message.id) &&
      Number.isFinite(lead.confidence_score) &&
      (lead.confidence_score < threshold || now - Date.parse(lead.detected_at) > 3 * 3600000));
}
