import { getSupabase } from '../config/database.js';
import { preFilterMessages } from '../validators/messagePreFilter.js';
import { analyzeBatch, doubleCheckLead } from './messageAnalyzer.js';
import { resolveAnalysisBatchSize } from './analysisBatchSize.js';
import { optimizeBatchSize, recordUsage } from './costOptimizer.js';
import logger from '../utils/logger.js';
import { DatabaseError } from '../utils/errorHandler.js';
import { canUpgradeJoynioDuplicate, isDirectJoynioCandidate, isJoynioConfig } from './joynioLeadPolicy.js';
import { canAcceptPolzaRepeat, isPolzaConfig } from './polzaLeadPolicy.js';
import { indeepaAuthorId, indeepaCriteria, isIndeepaConfig, recentIndeepaLeads } from './indeepaLeadPolicy.js';

/**
 * Gemini double-check cost optimization
 *
 * Default behavior is kept the same: ALWAYS double-check every detected lead.
 * To reduce spend without sacrificing quality in most cases, enable "smart" mode:
 *   DOUBLECHECK_MODE=smart
 *
 * Smart mode runs Gemini only for:
 * - low confidence leads
 * - suspicious/ambiguous messages (jobs/services/ads markers)
 * - empty/weak matched_criteria
 * - very short messages
 */
const DOUBLECHECK_MODE = (process.env.DOUBLECHECK_MODE || 'always').toLowerCase(); // always | smart | off
const DOUBLECHECK_MIN_CONFIDENCE = Number.parseInt(process.env.DOUBLECHECK_MIN_CONFIDENCE || '90', 10);

const DOUBLECHECK_RISK_PATTERNS = [
  // вакансии / работа
  /\bваканси[яи]\b/i,
  /\bрезюме\b/i,
  /\bищу\s+работ/i,
  /\bподработ/i,
  /\bоклад\b/i,
  /\bзарплат/i,
  /\bзп\b/i,
  /\bтребу(ется|ются)\b/i,
  /\bнанима(ем|ю|ют)\b/i,
  // предложение услуг / реклама
  /\bпредлага(ю|ем|ют)\b/i,
  /\bоказыва(ю|ем|ют)\s+услуг/i,
  /\bуслуг[аи]\b/i,
  /\bнастрою\b/i,
  /\bсделаю\b/i,
  /\bпомогу\b/i,
  /\bпродам\b/i,
  /\bреклам/i,
  /\bподписывай(тесь)?\b/i
];

const getRiskCheckText = (message) => {
  return [
    message?.message,
    message?.bio,
    message?.chat_name
  ].filter(Boolean).join(' ');
};

const matchedCriteriaCount = (matchedCriteria) => {
  if (!matchedCriteria) return 0;
  if (Array.isArray(matchedCriteria)) return matchedCriteria.length;
  if (typeof matchedCriteria === 'string') return matchedCriteria.trim().length > 0 ? 1 : 0;
  return 0;
};

const looksRiskyNonLead = (message) => {
  const text = getRiskCheckText(message);
  if (!text) return false;
  return DOUBLECHECK_RISK_PATTERNS.some((re) => re.test(text));
};

const isUniqueViolation = (error) => {
  const message = String(error?.message || '').toLowerCase();
  return error?.code === '23505' || message.includes('duplicate key');
};

const shouldRunGeminiDoubleCheck = (message, aiResponse) => {
  // Backward-compatible default
  if (DOUBLECHECK_MODE === 'always') return true;
  if (DOUBLECHECK_MODE === 'off') return false;
  // Smart mode
  const confidence = Number(aiResponse?.confidence_score ?? 0);
  const msgLen = (message?.message || '').length;
  const criteriaCnt = matchedCriteriaCount(aiResponse?.matched_criteria);

  if (!Number.isFinite(confidence)) return true;
  if (confidence < DOUBLECHECK_MIN_CONFIDENCE) return true;
  if (criteriaCnt === 0) return true;
  if (msgLen < 20) return true;
  if (looksRiskyNonLead(message)) return true;

  return false;
};

/**
 * Lead detection orchestrator
 * Coordinates the entire lead detection pipeline
 */

/**
 * Fetch messages from last hour (with pagination for large datasets)
 * @param {object} options - Query options
 * @returns {array} Messages from last hour
 */
export const fetchRecentMessages = async (options = {}) => {
  try {
    const supabase = getSupabase();
    
    const {
      hoursBack = 1,
      limit = null
    } = options;
    
    // Calculate time threshold
    const timeThreshold = new Date(Date.now() - hoursBack * 60 * 60 * 1000);
    
    logger.info('Fetching recent messages', {
      hoursBack,
      timeThreshold: timeThreshold.toISOString(),
      limit: limit || 'unlimited (paginated)'
    });
    
    // If limit is specified, use simple query
    if (limit) {
      const { data, error } = await supabase
        .from('messages')
        .select('*')
        .gte('message_time', timeThreshold.toISOString())
        .order('message_time', { ascending: false })
        .limit(limit);
      
      if (error) throw error;
      
      logger.info('Fetched recent messages (limited)', {
        count: data?.length || 0,
        hoursBack,
        limit
      });
      
      return data || [];
    }
    
    // No limit - use pagination to fetch ALL messages
    // Supabase default limit is 1000, so we need to paginate
    const PAGE_SIZE = 1000;
    let allMessages = [];
    let offset = 0;
    let hasMore = true;
    
    while (hasMore) {
      const { data, error } = await supabase
        .from('messages')
        .select('*')
        .gte('message_time', timeThreshold.toISOString())
        .order('message_time', { ascending: false })
        .range(offset, offset + PAGE_SIZE - 1);
      
      if (error) throw error;
      
      if (data && data.length > 0) {
        allMessages = allMessages.concat(data);
        offset += PAGE_SIZE;
        
        // If we got less than PAGE_SIZE, we've reached the end
        if (data.length < PAGE_SIZE) {
          hasMore = false;
        }
        
        logger.debug('Pagination progress', {
          fetched: data.length,
          total: allMessages.length,
          offset
        });
      } else {
        hasMore = false;
      }
      
      // Safety limit to prevent infinite loops (max 100k messages)
      if (allMessages.length >= 100000) {
        logger.warn('Reached safety limit of 100k messages');
        hasMore = false;
      }
    }
    
    logger.info('Fetched recent messages (paginated)', {
      count: allMessages.length,
      hoursBack,
      pages: Math.ceil(allMessages.length / PAGE_SIZE)
    });
    
    return allMessages;
  } catch (error) {
    logger.error('Failed to fetch recent messages', {
      error: error.message
    });
    
    throw new DatabaseError('Failed to fetch messages', {
      originalError: error.message
    });
  }
};

/**
 * Save detected lead to database
 * @param {string} userId - User ID
 * @param {object} message - Original message
 * @param {object} analysis - AI analysis result
 * @returns {object} Saved lead or null if duplicate
 */
export const saveDetectedLead = async (userId, message, analysis, config = null) => {
  try {
    const supabase = getSupabase();
    const crypto = await import('crypto');
    
    // Calculate message hash for deduplication
    const messageText = message.message || '';
    const messageHash = crypto.createHash('sha256').update(messageText).digest('hex');
    
    // Use username as sender identifier (this is the actual field in messages table)
    // Fallback to message_hash if no username
    const senderId = message.username || messageHash;
    const now = Date.now();
    const joynioUpgrade = isJoynioConfig(config) && config.user_id === userId &&
      Boolean(message.username) && isDirectJoynioCandidate(message, now);
    const leadData = {
      user_id: userId,
      message_id: message.id,
      confidence_score: analysis.aiResponse.confidence_score,
      reasoning: analysis.aiResponse.reasoning,
      matched_criteria: analysis.aiResponse.matched_criteria,
      posted_to_telegram: false,
      is_contacted: false,
      message_hash: messageHash,
      sender_id: String(senderId),
      from_rescue: !!message._fromRescue
    };

    // Exact duplicate guard: same user, same source message.
    // This protects against overlapping scanner cycles re-processing the same message.
    const { data: exactDuplicates, error: exactCheckError } = await supabase
      .from('detected_leads')
      .select('id, detected_at, posted_to_telegram')
      .eq('user_id', userId)
      .eq('message_id', message.id)
      .limit(1);

    const polza = isPolzaConfig(config) && config.user_id === userId;
    const authorId = indeepaAuthorId(config, userId, message);
    if (exactCheckError) {
      if (polza || authorId) throw exactCheckError;
      logger.warn('Failed to check exact lead duplicate, proceeding with save', {
        userId,
        messageId: message.id,
        error: exactCheckError.message
      });
    }

    if (exactDuplicates && exactDuplicates.length > 0) {
      logger.info('Exact duplicate lead detected - skipping save', {
        userId,
        messageId: message.id,
        existingLeadId: exactDuplicates[0].id,
        postedToTelegram: exactDuplicates[0].posted_to_telegram,
        lastDetected: exactDuplicates[0].detected_at
      });
      return null;
    }
    
    // Check for duplicates in the last 7 days
    const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
    
    const duplicateLimit = polza ? 10 : joynioUpgrade ? 2 : 1;
    const duplicateQuery = authorId
      ? recentIndeepaLeads(supabase, userId, authorId, sevenDaysAgo.toISOString())
      : supabase.from('detected_leads')
        .select(joynioUpgrade || polza
          ? 'id, detected_at, sender_id, message_id, confidence_score, posted_to_telegram, is_contacted, lead_status, skip_reason, notes'
          : 'id, detected_at, sender_id')
        .eq('user_id', userId)
        .gte('detected_at', sevenDaysAgo.toISOString())
        .eq(message.username ? 'sender_id' : 'message_hash', String(senderId))
        .limit(duplicateLimit);
    const { data: existingLeads, error: checkError } = await duplicateQuery;
    
    if (checkError) {
      if (joynioUpgrade || polza || authorId) throw checkError;
      logger.warn('Failed to check for duplicates, proceeding with save', {
        error: checkError.message
      });
    }
    
    // A new qualifying message is a separate record. Never overwrite the earlier lead.
    const acceptRepeat = polza && existingLeads?.length > 0 && existingLeads.length < duplicateLimit &&
      canAcceptPolzaRepeat(existingLeads, message, leadData.confidence_score, config, now);
    if (existingLeads && existingLeads.length > 0 && !acceptRepeat) {
      const existing = existingLeads[0];
      if (joynioUpgrade && existingLeads.length === 1 && existing.posted_to_telegram === false &&
          existing.confidence_score < Number(config.telegram_min_confidence) &&
          leadData.confidence_score >= Number(config.telegram_min_confidence)) {
        const { data: earlier, error: earlierError } = await supabase.from('messages')
          .select('id,user_id,chat_name,message_time,message').eq('id', existing.message_id).maybeSingle();
        if (earlierError) throw earlierError;
        if (canUpgradeJoynioDuplicate(existing, earlier, message, leadData.confidence_score, config, now)) {
          const { data: updated, error: updateError } = await supabase.from('detected_leads')
            .update({ ...leadData, detected_at: new Date(now).toISOString() })
            .eq('id', existing.id).eq('user_id', userId).eq('message_id', existing.message_id)
            .eq('confidence_score', existing.confidence_score).eq('posted_to_telegram', false)
            .eq('is_contacted', false).eq('lead_status', 'lead')
            .is('skip_reason', null).is('notes', null)
            .select().maybeSingle();
          if (updateError && !isUniqueViolation(updateError)) throw updateError;
          if (updated) {
            logger.info('Saved fuller Joynio lead in place of a fresh unsent duplicate', {
              userId, leadId: updated.id, previousMessageId: existing.message_id, messageId: message.id
            });
            return updated;
          }
        }
      }
      logger.info('Duplicate lead detected - skipping save', {
        userId,
        senderId: message.username ? senderId : 'no_username',
        messageId: message.id,
        existingLeadId: existingLeads[0].id,
        lastDetected: existingLeads[0].detected_at,
        checkType: authorId ? 'by_telegram_id' : message.username ? 'by_username' : 'by_message_hash'
      });
      return null; // Skip duplicate
    }
    
    const { data, error } = await supabase
      .from('detected_leads')
      .insert(leadData)
      .select()
      .single();
    
    if (error) {
      if (isUniqueViolation(error)) {
        logger.info('Detected lead insert raced with an existing exact duplicate, skipping save', {
          userId,
          messageId: message.id,
          senderId
        });
        return null;
      }
      throw error;
    }
    
    logger.info('Saved detected lead', {
      leadId: data.id,
      messageId: message.id,
      userId,
      senderId,
      confidence: analysis.aiResponse.confidence_score,
      reasoning: analysis.aiResponse.reasoning
    });
    
    return data;
  } catch (error) {
    logger.error('Failed to save detected lead', {
      userId,
      messageId: message.id,
      error: error.message
    });
    
    throw new DatabaseError('Failed to save lead', {
      userId,
      messageId: message.id,
      originalError: error.message
    });
  }
};

/**
 * Main lead detection pipeline
 * @param {string} userId - User ID
 * @param {object} userConfig - User configuration
 * @param {object} options - Pipeline options
 * @returns {object} Detection results
 */
export const detectLeads = async (userId, userConfig, options = {}) => {
  const startTime = Date.now();
  
  const {
    hoursBack = 1,
    maxMessages = null
  } = options;
  
  logger.info('Starting lead detection pipeline', {
    userId,
    hoursBack,
    maxMessages
  });
  
  const results = {
    messagesFetched: 0,
    messagesPreFiltered: 0,
    messagesAnalyzed: 0,
    leadsDetected: 0,
    totalCost: 0,
    errors: [],
    leads: [],
    duration: 0
  };
  
  try {
    // Step 1: Fetch recent messages
    const messages = await fetchRecentMessages({ hoursBack, limit: maxMessages });
    results.messagesFetched = messages.length;
    
    if (messages.length === 0) {
      logger.info('No messages to process');
      results.duration = Date.now() - startTime;
      return results;
    }
    
    // Step 2: Pre-filter messages (with optional embedding rescue)
    const criteria = indeepaCriteria(userConfig);
    const preFilterResult = await preFilterMessages(messages, criteria, {
      config: userConfig,
      userId,
      apiKey: userConfig.openrouter_api_key
    });
    const filteredMessages = preFilterResult.passed;
    results.messagesPreFiltered = filteredMessages.length;
    
    logger.info('Pre-filtering complete', {
      fetched: messages.length,
      passed: filteredMessages.length,
      filtered: messages.length - filteredMessages.length,
      filterRate: `${Math.round(((messages.length - filteredMessages.length) / messages.length) * 100)}%`
    });
    
    if (filteredMessages.length === 0) {
      logger.info('No messages passed pre-filter');
      results.duration = Date.now() - startTime;
      return results;
    }
    
    // Step 3: Check budget and optimize batch size
    const batchOptimization = await optimizeBatchSize(userId, filteredMessages.length);
    
    if (!batchOptimization.shouldProcess) {
      logger.warn('Budget limit reached, skipping AI analysis', {
        userId,
        reason: batchOptimization.reason
      });
      results.errors.push('Budget limit reached');
      results.duration = Date.now() - startTime;
      return results;
    }
    
    // Limit messages to what we can afford
    const messagesToAnalyze = filteredMessages.slice(0, batchOptimization.messagesProcessed);
    
    logger.info('Budget check complete', {
      canProcess: batchOptimization.messagesProcessed,
      willSkip: batchOptimization.messagesSkipped,
      estimatedCost: batchOptimization.estimatedCost.formatted.totalCost
    });
    
    // Step 4: Analyze with AI
    const analysisResult = await analyzeBatch(
      messagesToAnalyze,
      criteria,
      userConfig.openrouter_api_key,
      { 
        maxConcurrent: parseInt(process.env.AI_CONCURRENCY || '20', 10),
        batchSize: resolveAnalysisBatchSize(userConfig.id),
        configId: userConfig.id
      }
    );
    
    results.messagesAnalyzed = analysisResult.stats.analyzed;
    results.totalCost = analysisResult.stats.totalCost;
    
    // Step 5: Save detected leads
    for (const match of analysisResult.matches) {
      try {
        const shouldDoubleCheck = shouldRunGeminiDoubleCheck(match.message, match.analysis.aiResponse);
        let verification = null;

        if (shouldDoubleCheck) {
          // Double Check with Gemini 3 Pro
          verification = await doubleCheckLead(
            match.message,
            match.analysis.aiResponse,
            criteria,
            userConfig.openrouter_api_key
          );

          if (!verification.verified) {
            logger.info('Lead rejected by Gemini Double Check', {
              messageId: match.message.id,
              reason: verification.reasoning
            });
            continue; // Skip saving this lead
          }

          // PRESERVE original reasoning, just add verification prefix
          const originalReasoning = match.analysis.aiResponse.reasoning || '';
          match.analysis.aiResponse.reasoning = `[Gemini ✓] ${originalReasoning}`;
        } else {
          logger.info('Skipping Gemini Double Check (smart mode)', {
            messageId: match.message.id,
            confidence: match.analysis.aiResponse?.confidence_score,
            mode: DOUBLECHECK_MODE
          });
        }

        const savedLead = await saveDetectedLead(userId, match.message, match.analysis,
          isIndeepaConfig(userConfig) ? userConfig : null);
        
        // Skip if duplicate (savedLead will be null)
        if (!savedLead) {
          logger.info('Skipped duplicate lead', {
            messageId: match.message.id,
            userId
          });
          continue;
        }
        
        results.leads.push({
          detectedLeadId: savedLead.id,
          message: match.message,
          analysis: match.analysis.aiResponse
        });
        
        results.leadsDetected++;
        
        // Record usage for this detection
        await recordUsage(userId, {
          cost: match.analysis.metadata.cost,
          inputTokens: Math.round(match.analysis.metadata.tokens.input),
          outputTokens: Math.round(match.analysis.metadata.tokens.output),
          model: match.analysis.metadata.model
        });
      } catch (error) {
        logger.error('Failed to save lead', {
          messageId: match.message.id,
          error: error.message
        });
        results.errors.push(`Failed to save lead for message ${match.message.id}: ${error.message}`);
      }
    }
    
    // Add failed analysis errors
    if (analysisResult.failed.length > 0) {
      results.errors.push(...analysisResult.failed.map(f => 
        `Analysis failed for message ${f.message.id}: ${f.error}`
      ));
    }
    
    results.duration = Date.now() - startTime;
    
    logger.info('Lead detection pipeline complete', {
      userId,
      messagesFetched: results.messagesFetched,
      messagesPreFiltered: results.messagesPreFiltered,
      messagesAnalyzed: results.messagesAnalyzed,
      leadsDetected: results.leadsDetected,
      totalCost: results.totalCost.toFixed(6),
      duration: results.duration
    });
    
    return results;
    
  } catch (error) {
    results.duration = Date.now() - startTime;
    results.errors.push(`Pipeline error: ${error.message}`);
    
    logger.error('Lead detection pipeline failed', {
      userId,
      error: error.message,
      duration: results.duration
    });
    
    throw error;
  }
};

/**
 * Log processing results to database
 * @param {string} userId - User ID
 * @param {object} results - Processing results
 */
export const logProcessingResults = async (userId, results) => {
  try {
    const supabase = getSupabase();
    
    const logData = {
      user_id: userId,
      messages_fetched: results.messagesFetched,
      messages_analyzed: results.messagesAnalyzed,
      messages_skipped: results.messagesFetched - results.messagesAnalyzed,
      leads_found: results.leadsDetected,
      processing_duration_ms: results.duration,
      errors: results.errors.length > 0 ? results.errors : null
    };
    
    const { error } = await supabase
      .from('processing_logs')
      .insert(logData);
    
    if (error) throw error;
    
    logger.debug('Logged processing results', { userId });
  } catch (error) {
    logger.error('Failed to log processing results', {
      userId,
      error: error.message
    });
    // Don't throw - this is just logging
  }
};

/**
 * Get processing history for user
 * @param {string} userId - User ID
 * @param {number} limit - Number of records to fetch
 * @returns {array} Processing history
 */
export const getProcessingHistory = async (userId, limit = 50) => {
  try {
    const supabase = getSupabase();
    
    const { data, error } = await supabase
      .from('processing_logs')
      .select('*')
      .eq('user_id', userId)
      .order('timestamp', { ascending: false })
      .limit(limit);
    
    if (error) throw error;
    
    return data || [];
  } catch (error) {
    logger.error('Failed to get processing history', {
      userId,
      error: error.message
    });
    
    throw new DatabaseError('Failed to get processing history', {
      userId,
      originalError: error.message
    });
  }
};

export default {
  fetchRecentMessages,
  saveDetectedLead,
  detectLeads,
  logProcessingResults,
  getProcessingHistory
};

