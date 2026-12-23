const STORAGE_KEY = 'despesas_supabase_cfg';

function isValidSupabaseUrl(url) {
  return /^https:\/\/[a-z0-9-]+\.[a-z0-9.-]+/i.test(String(url || '').trim());
}

export function isEnvConfigured() {
  const url = String(import.meta.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();
  return Boolean(isValidSupabaseUrl(url) && anonKey);
}

export function getSupabaseConfig() {
  const envUrl = String(import.meta.env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const envKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();
  if (isValidSupabaseUrl(envUrl) && envKey) {
    return { url: envUrl, anonKey: envKey, source: 'env' };
  }

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const url = String(parsed?.url || '').trim().replace(/\/+$/, '');
    const anonKey = String(parsed?.anonKey || '').trim();
    if (isValidSupabaseUrl(url) && anonKey) return { url, anonKey, source: 'local' };
  } catch {
    // Ignora JSON inválido
  }
  return null;
}

export function saveLocalSupabaseConfig(url, anonKey) {
  const rawUrl = String(url || '').trim().replace(/\/+$/, '');
  const cleanKey = String(anonKey || '').trim();
  if (rawUrl.toLowerCase().includes('supabase link')) {
    throw new Error('Cole apenas a URL (ex.: https://xxxx.supabase.co), não o comando "supabase link...".');
  }
  if (!isValidSupabaseUrl(rawUrl)) {
    throw new Error('Informe uma Project URL válida começando com https:// (ex.: https://xxxx.supabase.co).');
  }
  if (!cleanKey || cleanKey.length < 20) {
    throw new Error('Informe a chave pública (publishable ou anon) válida do projeto Supabase.');
  }
  if (cleanKey.startsWith('sb_secret_')) {
    throw new Error('Essa é a chave SECRETA (sb_secret_...). Use a chave PÚBLICA (sb_publishable_... ou anon).');
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ url: rawUrl, anonKey: cleanKey }));
  return { url: rawUrl, anonKey: cleanKey, source: 'local' };
}

export function clearLocalSupabaseConfig() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // noop
  }
}
