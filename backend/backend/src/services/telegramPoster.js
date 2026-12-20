import { getTelegramBot, getStandaloneBot, formatLeadMessage, createLeadKeyboard, sendMessage } from '../config/telegram.js';
import { getSupabase } from '../config/database.js';
import { indeepaAuthorId, recentIndeepaLeads } from './indeepaLeadPolicy.js';
import logger from '../utils/logger.js';
import { TelegramError, DatabaseError, retryWithBackoff } from '../utils/errorHandler.js';

/**
 * Service for posting leads to Telegram channels
 */

/**
 * Normalize message text for duplicate detection
 * Removes extra whitespace, converts to lowercase, removes punctuation
 * @param {string} text - Message text
 * @returns {string} Normalized text
 */
const normalizeMessageText = (text) => {
  if (!text) return '';
  return text
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ') // Remove punctuation
    .replace(/\s+/g, ' ') // Normalize whitespace
    .trim();
};

/**
 * Check if a similar lead was already posted recently
 * @param {object} lead - Lead data
 * @param {string} userId - User ID
 * @param {number} daysBack - Number of days to check (default: 7)
 * @returns {object} Duplicate check result
 */
export const checkDuplicateLead = async (lead, userId, daysBack = 7, config = null) => {
  const authorId = indeepaAuthorId(config, userId, lead);
  if (authorId) {
    const since = new Date(Date.now() - daysBack * 86400000).toISOString();
    const { data, error } = await recentIndeepaLeads(getSupabase(), userId, authorId, since)
      .eq('posted_to_telegram', true);
    // Defer on a failed author lookup instead of sending a potential duplicate.
    if (error) throw error;
    return { isDuplicate: data.length > 0, similarLeadsCount: data.length };
  }
  try {
    const supabase = getSupabase();
    
    // Normalize message text for comparison
    const normalizedText = normalizeMessageText(lead.message);
    
    // Calculate time threshold
    const timeThreshold = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);
    
    // Check for similar leads posted in the last N days
    // We check by normalized message text
    const { data: existingLeads, error } = await supabase
      .from('detected_leads')
      .select(`
        id,
        message_id,
        posted_to_telegram,
        detected_at,
        messages(message)
      `)
      .eq('user_id', userId)
      .eq('posted_to_telegram', true)
      .gte('detected_at', timeThreshold.toISOString());
    
    if (error) throw error;
    
    // Check if any existing lead has similar normalized text
    const isDuplicate = existingLeads?.some(existingLead => {
      const existingText = normalizeMessageText(existingLead.messages?.message || '');
      if (!existingText || !normalizedText) return false;
      
      // Exact match
      if (existingText === normalizedText) return true;
      
      // For longer messages, check if they share significant overlap
      if (existingText.length > 20 && normalizedText.length > 20) {
        const existingStart = existingText.substring(0, 30);
        const normalizedStart = normalizedText.substring(0, 30);
        return existingStart === normalizedStart || 
               existingText.includes(normalizedStart) ||
               normalizedText.includes(existingStart);
      }
      
      return false;
    });
    
    if (isDuplicate) {
      logger.info('Duplicate lead detected, skipping post', {
        leadId: lead.id,
        userId,
        normalizedText: normalizedText.substring(0, 50) + '...'
      });
    }
    
    return {
      isDuplicate: !!isDuplicate,
      similarLeadsCount: existingLeads?.length || 0
    };
  } catch (error) {
    logger.error('Failed to check for duplicate lead', {
      leadId: lead.id,
      userId,
      error: error.message
    });
    // On error, don't block posting (fail open)
    return { isDuplicate: false, error: error.message };
  }
};

/**
 * Копия лида в общий чат продаж Polza («Продажи Polza», подчат General) — туда
 * же, куда падают лиды автоаутрича и email-рассылок портала.
 *
 * Копируем только лиды из каналов SALES_COPY_SOURCE_CHANNELS (через запятую;
 * по умолчанию «LeadScan Наш лидген»): лиды клиентов сканера в наш чат не идут.
 * Отправляет бот SALES_COPY_BOT_TOKEN (бот портала, который уже пишет в этот
 * чат); не задан — копия выключена. Сбой копии не мешает основному посту.
 *
 * С 19.11.2026 лид сначала отдаём порталу (PORTAL_LEAD_URL + PORTAL_LEAD_SECRET):
 * портал сам пишет сообщение в этот чат, заводит сделку в AMO (Источник
 * «Лидскан») и дописывает ссылку на неё. Портал не ответил — копируем, как
 * раньше, напрямую, чтобы лид не потерялся (сделку тогда заведут руками).
 */
const SALES_COPY_DEFAULT_SOURCES = '-1002988109791';
const SALES_COPY_DEFAULT_CHAT = '-1001852890744';

export const salesCopyTarget = (channelId, env = process.env) => {
  const token = (env.SALES_COPY_BOT_TOKEN || '').trim();
  if (!token || !channelId) return null;
  const sources = (env.SALES_COPY_SOURCE_CHANNELS || SALES_COPY_DEFAULT_SOURCES)
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (!sources.includes(String(channelId).trim())) return null;
  const chatId = (env.SALES_COPY_CHAT_ID || SALES_COPY_DEFAULT_CHAT).trim();
  const threadId = Number((env.SALES_COPY_THREAD_ID || '').trim());
  return { token, chatId, threadId: Number.isFinite(threadId) && threadId > 0 ? threadId : null };
};

export const isSalesSource = (channelId, env = process.env) => {
  if (!channelId) return false;
  const sources = (env.SALES_COPY_SOURCE_CHANNELS || SALES_COPY_DEFAULT_SOURCES)
    .split(',').map((s) => s.trim()).filter(Boolean);
  return sources.includes(String(channelId).trim());
};

export const portalLeadTarget = (env = process.env) => {
  const url = (env.PORTAL_LEAD_URL || '').trim();
  const secret = (env.PORTAL_LEAD_SECRET || '').trim();
  return url && secret ? { url, secret } : null;
};

/** Поля лида для портала: то же, что видно в сообщении сканера. */
export const portalLeadPayload = (lead, analysis) => ({
  lead_id: String(lead.id),
  username: lead.username || null,
  first_name: lead.first_name || null,
  last_name: lead.last_name || null,
  bio: lead.bio || null,
  chat_name: lead.chat_name || null,
  message_time: lead.message_time || null,
  message: lead.message || '',
  confidence_score: analysis?.confidence_score ?? null,
  reasoning: analysis?.reasoning || null,
  matched_criteria: Array.isArray(analysis?.matched_criteria) ? analysis.matched_criteria : [],
});

/** true — портал принял лид (или он у него уже есть). */
const sendLeadToPortal = async (lead, analysis) => {
  const target = portalLeadTarget();
  if (!target) return false;
  try {
    const res = await retryWithBackoff(async () => {
      const r = await fetch(target.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${target.secret}` },
        body: JSON.stringify(portalLeadPayload(lead, analysis)),
        signal: AbortSignal.timeout(15000),
      });
      // 4xx — повтор не поможет (ключ, формат); 5xx и сеть — повторяем.
      if (r.status >= 500) throw new Error(`portal HTTP ${r.status}`);
      return r;
    }, 3, 2000);
    if (!res.ok) {
      logger.error('Portal rejected lead', { leadId: lead.id, status: res.status, body: (await res.text().catch(() => '')).slice(0, 300) });
      return false;
    }
    logger.info('Lead sent to portal', { leadId: lead.id });
    return true;
  } catch (error) {
    logger.error('Failed to send lead to portal', { leadId: lead.id, error: error.message });
    return false;
  }
};

const copyToSalesChat = async (channelId, message, keyboard, lead, analysis) => {
  if (!isSalesSource(channelId)) return;
  if (await sendLeadToPortal(lead, analysis)) return;
  const leadId = lead.id;
  const target = salesCopyTarget(channelId);
  if (!target) return;
  try {
    // Не sendMessage(..., token): он через initializeTelegramBot подменил бы
    // общий бот сканера, и следующие лиды ушли бы от бота портала.
    const options = { parse_mode: 'MarkdownV2', disable_web_page_preview: true, reply_markup: keyboard };
    if (target.threadId) options.message_thread_id = target.threadId;
    const result = await retryWithBackoff(
      () => getStandaloneBot(target.token).sendMessage(target.chatId, message, options), 3, 2000);
    logger.info('Lead copied to sales chat', { leadId, chatId: target.chatId, messageId: result.message_id });
  } catch (error) {
    logger.error('Failed to copy lead to sales chat', { leadId, chatId: target.chatId, error: error.message });
  }
};

/**
 * Post a single lead to Telegram channel
 * @param {object} lead - Lead data (from messages table)
 * @param {object} analysis - AI analysis results
 * @param {string} channelId - Target Telegram channel ID
 * @param {string} botToken - Optional bot token
 * @param {string} userId - User ID (for duplicate checking)
 * @param {string} messageSuggestion - Optional message suggestion for sales manager
 * @param {object} config - Scanner configuration for tenant-specific duplicate checks
 * @returns {object} Post result
 */
export const postLeadToChannel = async (lead, analysis, channelId, botToken = null, userId = null, messageSuggestion = null, config = null) => {
  try {
    // Check if channel ID is provided
    if (!channelId || !channelId.trim()) {
      logger.info('Skipping Telegram post - no channel configured', {
        leadId: lead.id,
        userId
      });
      return {
        success: true, // Treated as success to avoid error logs
        skipped: true,
        reason: 'no_channel_configured',
        leadId: lead.id
      };
    }

    logger.info('Posting lead to Telegram', {
      leadId: lead.id,
      channelId,
      confidence: analysis.confidence_score,
      hasSuggestion: !!messageSuggestion
    });
    
    // Check for duplicates if userId provided
    if (userId) {
      const duplicateCheck = await checkDuplicateLead(lead, userId, 7, config);
      if (duplicateCheck.isDuplicate) {
        logger.info('Skipping duplicate lead', {
          leadId: lead.id,
          userId
        });
        return {
          success: false,
          skipped: true,
          reason: 'duplicate',
          leadId: lead.id
        };
      }
    }
    
    // Format message with optional suggestion
    const message = formatLeadMessage(lead, analysis, messageSuggestion);
    
    // Create inline keyboard with action buttons
    const keyboard = createLeadKeyboard(lead);
    
    // Send with retry logic
    const result = await retryWithBackoff(async () => {
      return await sendMessage(channelId, message, { reply_markup: keyboard }, botToken);
    }, 3, 2000);
    
    logger.info('Lead posted successfully', {
      leadId: lead.id,
      messageId: result.message_id,
      channelId
    });

    await copyToSalesChat(channelId, message, keyboard, lead, analysis);

    return {
      success: true,
      messageId: result.message_id,
      channelId,
      leadId: lead.id
    };
  } catch (error) {
    logger.error('Failed to post lead to Telegram', {
      leadId: lead.id,
      channelId,
      error: error.message
    });
    
    throw new TelegramError('Failed to post lead', {
      leadId: lead.id,
      channelId,
      originalError: error.message
    });
  }
};

/**
 * Mark lead as posted in database
 * @param {number} detectedLeadId - ID from detected_leads table
 * @returns {object} Update result
 */
export const markLeadAsPosted = async (detectedLeadId) => {
  try {
    const supabase = getSupabase();
    
    const { data, error } = await supabase
      .from('detected_leads')
      .update({ posted_to_telegram: true })
      .eq('id', detectedLeadId)
      .select()
      .single();
    
    if (error) throw error;
    
    logger.debug('Lead marked as posted', { detectedLeadId });
    
    return data;
  } catch (error) {
    logger.error('Failed to mark lead as posted', {
      detectedLeadId,
      error: error.message
    });
    
    throw new DatabaseError('Failed to update lead status', {
      detectedLeadId,
      originalError: error.message
    });
  }
};

/**
 * Post multiple leads in batch
 * @param {array} leads - Array of {lead, analysis, detectedLeadId}
 * @param {string} channelId - Target channel
 * @param {string} botToken - Optional bot token
 * @param {string} userId - User ID (for duplicate checking)
 * @param {object} options - Batch options
 * @returns {object} Batch post results
 */
export const postLeadsBatch = async (leads, channelId, botToken = null, userId = null, options = {}) => {
  const {
    delayBetweenPosts = 1000, // Delay between posts in ms (rate limiting)
    stopOnError = false
  } = options;
  
  logger.info('Starting batch lead posting', {
    totalLeads: leads.length,
    channelId,
    delayBetweenPosts,
    duplicateCheckEnabled: !!userId
  });
  
  const results = {
    posted: [],
    skipped: [],
    failed: [],
    stats: {
      total: leads.length,
      posted: 0,
      skipped: 0,
      failed: 0
    }
  };
  
  for (const { lead, analysis, detectedLeadId } of leads) {
    try {
      // Post to Telegram (with duplicate check if userId provided)
      const postResult = await postLeadToChannel(lead, analysis, channelId, botToken, userId);
      
      // Handle result
      if (postResult.skipped) {
        // Duplicate - skip posting but don't mark as error
        results.skipped.push({
          leadId: lead.id,
          detectedLeadId,
          reason: 'duplicate'
        });
        results.stats.skipped++;
      } else if (postResult.success) {
        // Successfully posted
        await markLeadAsPosted(detectedLeadId);
        
        results.posted.push({
          leadId: lead.id,
          detectedLeadId,
          messageId: postResult.messageId
        });
        results.stats.posted++;
        
        // Delay before next post to avoid rate limits
        if (delayBetweenPosts > 0) {
          await new Promise(resolve => setTimeout(resolve, delayBetweenPosts));
        }
      } else {
        // Failed for other reason
        results.failed.push({
          leadId: lead.id,
          detectedLeadId,
          error: postResult.reason || 'Unknown error'
        });
        results.stats.failed++;
      }
    } catch (error) {
      results.failed.push({
        leadId: lead.id,
        detectedLeadId,
        error: error.message
      });
      results.stats.failed++;
      
      if (stopOnError) {
        break;
      }
    }
  }
  
  logger.info('Batch lead posting complete', {
    total: results.stats.total,
    posted: results.stats.posted,
    skipped: results.stats.skipped,
    failed: results.stats.failed
  });
  
  return results;
};

/**
 * Get unposted leads for a user
 * @param {string} userId - User ID
 * @param {number} limit - Maximum number of leads to retrieve
 * @returns {array} Unposted leads
 */
export const getUnpostedLeads = async (userId, limit = 100) => {
  try {
    const supabase = getSupabase();
    
    const { data, error } = await supabase
      .from('detected_leads')
      .select(`
        id,
        message_id,
        confidence_score,
        reasoning,
        matched_criteria,
        detected_at,
        messages (*)
      `)
      .eq('user_id', userId)
      .eq('posted_to_telegram', false)
      .order('detected_at', { ascending: true })
      .limit(limit);
    
    if (error) throw error;
    
    logger.debug('Retrieved unposted leads', {
      userId,
      count: data?.length || 0
    });
    
    return data || [];
  } catch (error) {
    logger.error('Failed to get unposted leads', {
      userId,
      error: error.message
    });
    
    throw new DatabaseError('Failed to retrieve unposted leads', {
      userId,
      originalError: error.message
    });
  }
};

/**
 * Send test message to channel
 * @param {string} channelId - Target channel ID
 * @param {string} botToken - Optional bot token
 * @returns {object} Test result
 */
export const sendTestMessage = async (channelId, botToken = null) => {
  const testLead = {
    id: 0,
    first_name: 'John',
    last_name: 'Doe',
    username: 'johndoe',
    bio: 'Test user bio',
    profile_link: 'https://t.me/johndoe',
    chat_name: 'Test Channel',
    message_time: new Date().toISOString(),
    message: 'This is a test message to verify Telegram integration is working correctly.'
  };
  
  const testAnalysis = {
    confidence_score: 95,
    matched_criteria: ['Test criterion'],
    reasoning: 'This is a test message for configuration verification.'
  };
  
  try {
    const result = await postLeadToChannel(testLead, testAnalysis, channelId, botToken);
    
    return {
      success: true,
      message: 'Test message sent successfully',
      result
    };
  } catch (error) {
    return {
      success: false,
      message: error.message,
      error
    };
  }
};

export default {
  postLeadToChannel,
  markLeadAsPosted,
  postLeadsBatch,
  getUnpostedLeads,
  sendTestMessage
};

