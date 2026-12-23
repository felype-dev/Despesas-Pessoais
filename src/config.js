const STORAGE_KEY = 'despesas_supabase_cfg';

export function isEnvConfigured() {
  const url = String(import.meta.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();
  return Boolean(url && anonKey);
}

export function getSupabaseConfig() {
  const envUrl = String(import.meta.env.VITE_SUPABASE_URL || '').trim();
  const envKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();
  if (envUrl && envKey) {
    return { url: envUrl.replace(/\/+$/, ''), anonKey: envKey, source: 'env' };
  }

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const url = String(parsed?.url || '').trim().replace(/\/+$/, '');
    const anonKey = String(parsed?.anonKey || '').trim();
    if (url && anonKey) return { url, anonKey, source: 'local' };
  } catch {
    // Ignora JSON inválido
  }
  return null;
}

export function saveLocalSupabaseConfig(url, anonKey) {
  const cleanUrl = String(url || '').trim().replace(/\/+$/, '');
  const cleanKey = String(anonKey || '').trim();
  if (!cleanUrl || !cleanUrl.startsWith('https://')) {
    throw new Error('Informe uma URL válida começando com https://');
  }
  if (!cleanKey || cleanKey.length < 20) {
    throw new Error('Informe a chave pública (anon/publishable) válida do projeto Supabase.');
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ url: cleanUrl, anonKey: cleanKey }));
  return { url: cleanUrl, anonKey: cleanKey, source: 'local' };
}

export function clearLocalSupabaseConfig() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // noop
  }
}
