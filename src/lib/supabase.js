import { createClient } from '@supabase/supabase-js';
import { getSupabaseConfig } from '../config.js';

let cachedClient = null;
let cachedKey = '';

export function getSupabaseClient() {
  const cfg = getSupabaseConfig();
  if (!cfg) return null;
  const sig = `${cfg.url}|${cfg.anonKey}`;
  if (cachedClient && cachedKey === sig) return cachedClient;

  cachedClient = createClient(cfg.url, cfg.anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true
    }
  });
  cachedKey = sig;
  return cachedClient;
}

export function resetSupabaseClient() {
  cachedClient = null;
  cachedKey = '';
}
