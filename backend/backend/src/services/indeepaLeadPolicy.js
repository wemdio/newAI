export const isIndeepaConfig = config =>
  Number(config?.id) === 62 && /\bINDEEPA\b/i.test(config.lead_prompt || '');

export const indeepaCriteria = config => !isIndeepaConfig(config) ? config.lead_prompt : `${config.lead_prompt}

УТОЧНЕНИЕ INDEEPA ДЛЯ ОБОИХ ЭТАПОВ, ВКЛЮЧАЯ ВЕРИФИКАЦИЮ:
В контексте селлеров считай прямым запросом подбор способа, программы или обмен опытом использования целевого инструмента. Не требуй слова «купить», бюджета, указания площадки или дополнительного описания задачи:
- «Не подскажите программу, с помощью которой можно отследить СПП?» и «Как вообще смотрите сейчас СПП конкурентов? Что порекомендуете?» — запросы способа мониторинга скидок и цен, а не анализ чужих продаж. Сюда же относится подбор инструмента для контроля ДРР.
- «Кто пользуется репрайсером, напишите в личку, пожалуйста» — запрос опыта пользователей конкретного инструмента. Не путай с приглашением купить услугу у автора.
Одних букв СПП, ДРР или вопроса «У кого какая СПП?» недостаточно. Отвергай саморекламу, ответы с советами другим, поиск участников исследования или теста и обсуждение цифр без подбора решения или конкретной собственной проблемы.`;

// messages.user_id is the Telegram author; detected_leads.user_id is the tenant.
export function indeepaAuthorId(config, userId, message) {
  if (!isIndeepaConfig(config) || !userId || config.user_id !== userId) return null;
  const id = message?.user_id;
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return null;
  return /^[1-9]\d*$/.test(String(id)) ? String(id) : null;
}

// Join the original message so the first week also covers legacy username/hash rows.
export function recentIndeepaLeads(supabase, userId, authorId, since) {
  return supabase.from('detected_leads')
    .select('id, detected_at, messages!inner(user_id)')
    .eq('user_id', userId)
    .gte('detected_at', since)
    .eq('messages.user_id', authorId)
    .limit(1);
}
