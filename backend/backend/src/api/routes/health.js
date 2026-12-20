import { getSupabase, healthCheck as dbHealthCheck } from '../../config/database.js';
import logger from '../../utils/logger.js';

async function checkAIConfiguration(signal) {
  try {
    const db = getSupabase();
    const globalKey = Boolean(process.env.OPENROUTER_API_KEY?.trim());
    // Check access to the scanner's configuration without fetching keys or client details.
    const active = () => db.from('user_config').select('id')
      .eq('is_active', true).limit(1).abortSignal(signal);
    const [any, missing] = await Promise.all([
      active(),
      globalKey ? null : active().or('openrouter_api_key.is.null,openrouter_api_key.match.^[[:space:]]*$')
    ]);
    if (any.error || missing?.error) throw any.error || missing.error;
    if (!globalKey && (!any.data.length || missing.data.length)) {
      return { status: 'not_configured', message: 'Missing API key configuration' };
    }
    return { status: 'configured', message: 'API key configuration present' };
  } catch (error) {
    logger.warn('Scanner configuration probe failed', { code: error.code });
    return { status: 'unhealthy', message: 'Cannot verify API key configuration' };
  }
}

export async function healthHandler(req, res) {
  const signal = AbortSignal.timeout(3000);
  const [database, openrouter] = await Promise.all([dbHealthCheck(signal), checkAIConfiguration(signal)]);
  const telegram = process.env.TELEGRAM_BOT_TOKEN?.trim()
    ? { status: 'configured', message: 'Bot token present' }
    : { status: 'not_configured', message: 'No bot token configured' };
  const healthy = database.status === 'healthy' &&
    openrouter.status === 'configured' && telegram.status === 'configured';
  res.set('Cache-Control', 'no-store').status(healthy ? 200 : 503).json({
    status: healthy ? 'healthy' : 'degraded',
    timestamp: new Date().toISOString(),
    checks: { server: 'healthy', database, openrouter, telegram }
  });
}
