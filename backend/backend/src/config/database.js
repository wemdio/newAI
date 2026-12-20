import { createClient } from '@supabase/supabase-js';
import logger from '../utils/logger.js';
import { DatabaseError } from '../utils/errorHandler.js';

/**
 * Supabase client configuration
 * Note: Credentials are available via MCP, but can also be set via env vars
 */

let supabaseClient = null;

/**
 * Initialize Supabase client
 */
export const initializeDatabase = () => {
  try {
    const supabaseUrl = process.env.SUPABASE_URL;
    // Use SERVICE_ROLE_KEY for backend (admin access)
    // Accept both legacy and current env var names.
    const supabaseKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_SERVICE_KEY ||
      process.env.SUPABASE_KEY ||
      process.env.SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseKey) {
      throw new DatabaseError(
        'Missing Supabase credentials. Ensure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SERVICE_KEY/SUPABASE_KEY) are set.'
      );
    }

    supabaseClient = createClient(supabaseUrl, supabaseKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      },
      db: {
        schema: 'public'
      },
      realtime: {
        params: {
          eventsPerSecond: 10
        }
      },
      global: {
        headers: {
          'x-application-name': 'telegram-lead-scanner'
        }
      }
    });

    logger.info('Supabase client initialized successfully');
    return supabaseClient;
  } catch (error) {
    logger.error('Failed to initialize Supabase client', { error: error.message });
    throw error;
  }
};

/**
 * Get Supabase client instance
 */
export const getSupabase = () => {
  if (!supabaseClient) {
    return initializeDatabase();
  }
  return supabaseClient;
};

/**
 * Test database connection
 */
export const testConnection = async (signal = AbortSignal.timeout(3000)) => {
  try {
    const supabase = getSupabase();
    
    // A count aggregates the entire history even with LIMIT 1. Probe the scanner's index instead.
    const { error } = await supabase
      .from('messages')
      .select('id')
      .order('id', { ascending: false })
      .limit(1)
      .abortSignal(signal);

    if (error) {
      throw new DatabaseError('Database connection test failed', { error });
    }

    logger.info('Database connection test successful');
    return true;
  } catch (error) {
    logger.error('Database connection test failed', { error: error.message });
    throw error;
  }
};

/**
 * Health check for database
 */
export const healthCheck = async (signal) => {
  try {
    await testConnection(signal);
    return {
      status: 'healthy',
      message: 'Database connection is working'
    };
  } catch {
    return {
      status: 'unhealthy',
      message: 'Database connection test failed'
    };
  }
};

export default {
  initializeDatabase,
  getSupabase,
  testConnection,
  healthCheck
};

