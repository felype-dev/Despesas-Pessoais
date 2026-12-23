const PREFS_KEY = 'despesas_device_prefs_v1';
const SNAPSHOT_PREFIX = 'despesas_offline_snapshot_v1_';

const DEFAULT_DEVICE_PREFS = {
  theme: 'auto',
  privacyMode: false,
  pinEnabled: false,
  pinSalt: '',
  pinHash: '',
  lastBackupAt: null
};

export function loadDevicePrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_DEVICE_PREFS };
    const parsed = JSON.parse(raw);
    return {
      theme: ['auto', 'light', 'dark'].includes(parsed.theme) ? parsed.theme : 'auto',
      privacyMode: !!parsed.privacyMode,
      pinEnabled: !!(parsed.pinEnabled && parsed.pinHash && parsed.pinSalt),
      pinSalt: String(parsed.pinSalt || ''),
      pinHash: String(parsed.pinHash || ''),
      lastBackupAt: parsed.lastBackupAt || null
    };
  } catch {
    return { ...DEFAULT_DEVICE_PREFS };
  }
}

export function saveDevicePrefs(patch) {
  const next = { ...loadDevicePrefs(), ...patch };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // Armazenamento cheio ou indisponível
  }
  return next;
}

function bytesToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(input) {
  if (globalThis.crypto && globalThis.crypto.subtle) {
    const enc = new TextEncoder().encode(input);
    const buf = await globalThis.crypto.subtle.digest('SHA-256', enc);
    return bytesToHex(new Uint8Array(buf));
  }
  // Fallback determinístico simples caso subtle não exista em contexto HTTP antigo
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export async function setDevicePin(pin4) {
  const clean = String(pin4 || '').replace(/\D/g, '');
  if (clean.length !== 4) {
    throw new Error('O PIN precisa ter exatamente 4 números.');
  }
  const saltBytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(saltBytes);
  const salt = bytesToHex(saltBytes);
  const hash = await sha256Hex(`${salt}:${clean}:despesas`);
  return saveDevicePrefs({ pinEnabled: true, pinSalt: salt, pinHash: hash });
}

export async function verifyDevicePin(pin4) {
  const prefs = loadDevicePrefs();
  if (!prefs.pinEnabled) return true;
  const clean = String(pin4 || '').replace(/\D/g, '');
  if (clean.length !== 4) return false;
  const candidate = await sha256Hex(`${prefs.pinSalt}:${clean}:despesas`);
  return candidate === prefs.pinHash;
}

export function clearDevicePin() {
  return saveDevicePrefs({ pinEnabled: false, pinSalt: '', pinHash: '' });
}

export function saveOfflineSnapshot(householdId, data) {
  if (!householdId || !data) return;
  try {
    const payload = {
      savedAt: new Date().toISOString(),
      household: data.household,
      members: data.members,
      cards: data.cards,
      categories: data.categories,
      installments: data.installments,
      transactions: data.transactions
    };
    localStorage.setItem(SNAPSHOT_PREFIX + householdId, JSON.stringify(payload));
  } catch {
    // Se exceder cota, ignora cache offline
  }
}

export function loadOfflineSnapshot(householdId) {
  if (!householdId) return null;
  try {
    const raw = localStorage.getItem(SNAPSHOT_PREFIX + householdId);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
