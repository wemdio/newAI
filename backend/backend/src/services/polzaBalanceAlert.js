import { isPolzaConfig } from './polzaLeadPolicy.js';
import logger from '../utils/logger.js';

const NOTICE = 'Лидсканер · Polza: Requesty отклонил запрос (402). Проверьте баланс и пополните его: https://app.requesty.ai/settings/billing\nАнализ заявок прерывается. Сообщения из чатов продолжают собираться.';

// One running scanner, with several concurrent requests per analysis cycle.
export function createPolzaBalanceAlert(send, now = Date.now) {
  let nextAt = 0;
  return async config => {
    const target = config?.telegram_channel_id?.trim();
    if (!isPolzaConfig(config) || !target || now() < nextAt) return;
    nextAt = Infinity;
    try {
      await send(target, NOTICE, { parse_mode: 'HTML' });
      nextAt = now() + 6 * 3600000;
      logger.info('Polza Requesty balance alert delivered');
    } catch {
      nextAt = now() + 5 * 60000;
      logger.warn('Polza Requesty balance alert delivery failed');
    }
  };
}
