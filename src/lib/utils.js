export const MONTHS_SHORT = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
export const MONTHS_FULL = [
  'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
];

export const DEFAULT_CATEGORIES = [
  { id: 'alimentacao', label: 'Alimentação', color: 'var(--chart-1)', system: false },
  { id: 'moradia', label: 'Moradia', color: 'var(--chart-2)', system: false },
  { id: 'transporte', label: 'Transporte', color: 'var(--chart-3)', system: false },
  { id: 'eletronicos', label: 'Eletrônicos', color: 'var(--chart-4)', system: false },
  { id: 'saude', label: 'Saúde', color: 'var(--chart-5)', system: false },
  { id: 'lazer', label: 'Lazer', color: 'var(--chart-6)', system: false },
  { id: 'consorcio', label: 'Consórcio', color: 'var(--chart-2)', system: true },
  { id: 'emprestimo', label: 'Empréstimo', color: 'var(--chart-5)', system: true },
  { id: 'educacao', label: 'Educação', color: 'var(--chart-3)', system: false },
  { id: 'receita', label: 'Receita', color: 'var(--success)', system: true },
  { id: 'outros', label: 'Outros', color: 'var(--muted-foreground)', system: true }
];

export const CATEGORY_COLORS = [
  { value: 'var(--chart-1)', label: 'Azul' },
  { value: 'var(--chart-2)', label: 'Verde-água' },
  { value: 'var(--chart-3)', label: 'Âmbar' },
  { value: 'var(--chart-4)', label: 'Violeta' },
  { value: 'var(--chart-5)', label: 'Vermelho' },
  { value: 'var(--chart-6)', label: 'Rosa' },
  { value: 'var(--success)', label: 'Verde' },
  { value: 'var(--muted-foreground)', label: 'Cinza' }
];

export const DEFAULT_HOUSEHOLD_PREFS = {
  cycleStartDay: 1,
  showCents: true,
  remindersEnabled: true,
  reminderDays: 3
};

export const INSTALLMENT_TYPES = {
  card: { label: 'Cartão de crédito', short: 'Cartão', color: 'var(--chart-4)', badge: 'bg-[var(--chart-4)]/15 text-[var(--chart-4)]' },
  consortium: { label: 'Consórcio', short: 'Consórcio', color: 'var(--chart-2)', badge: 'bg-[var(--chart-2)]/15 text-[var(--chart-2)]' },
  loan: { label: 'Empréstimo', short: 'Empréstimo', color: 'var(--chart-5)', badge: 'bg-[var(--chart-5)]/15 text-[var(--chart-5)]' },
  other: { label: 'Financiamento / Outro', short: 'Outro', color: 'var(--chart-3)', badge: 'bg-[var(--chart-3)]/15 text-[var(--chart-3)]' }
};

export const PAYMENT_METHODS = ['PIX', 'Débito', 'Dinheiro', 'Boleto', 'Transferência', 'Crédito à vista'];

export const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

export function fmtBRL(n, { privacyMode = false, showCents = true, ignorePrivacy = false } = {}) {
  if (!ignorePrivacy && privacyMode) return 'R$ ••••';
  const digits = showCents ? 2 : 0;
  return (Number(n) || 0).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, s => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[s]
  ));
}

export function getTodayDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function getNowTime() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function fmtDateBR(iso) {
  if (!iso) return '';
  const parts = String(iso).slice(0, 10).split('-');
  if (parts.length !== 3) return iso;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export function fmtDateDayHeader(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const today = getTodayDate();
  const yest = new Date();
  yest.setDate(yest.getDate() - 1);
  const yestIso = `${yest.getFullYear()}-${String(yest.getMonth() + 1).padStart(2, '0')}-${String(yest.getDate()).padStart(2, '0')}`;
  const clean = String(iso).slice(0, 10);
  const prefix = clean === today ? 'Hoje • ' : clean === yestIso ? 'Ontem • ' : '';
  return `${prefix}${String(d).padStart(2, '0')} de ${MONTHS_FULL[dt.getMonth()]} de ${y}`;
}

export function fmtFileSize(bytes) {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace('.', ',')} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}

export function monthDiff(y1, m1, y2, m2) {
  return (y2 - y1) * 12 + (m2 - m1);
}

export function addMonths(year, month, delta) {
  const total = year * 12 + month + delta;
  return { year: Math.floor(total / 12), month: ((total % 12) + 12) % 12 };
}

export function getFinancialCycle(year, month, cycleStartDay = 1) {
  const startDay = Math.min(28, Math.max(1, parseInt(cycleStartDay, 10) || 1));
  if (startDay === 1) {
    const lastDay = new Date(year, month + 1, 0).getDate();
    return {
      startIso: `${year}-${String(month + 1).padStart(2, '0')}-01`,
      endIso: `${year}-${String(month + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
      label: `01/${String(month + 1).padStart(2, '0')} a ${String(lastDay).padStart(2, '0')}/${String(month + 1).padStart(2, '0')}`
    };
  }
  const next = addMonths(year, month, 1);
  const endDay = startDay - 1;
  return {
    startIso: `${year}-${String(month + 1).padStart(2, '0')}-${String(startDay).padStart(2, '0')}`,
    endIso: `${next.year}-${String(next.month + 1).padStart(2, '0')}-${String(endDay).padStart(2, '0')}`,
    label: `${String(startDay).padStart(2, '0')}/${String(month + 1).padStart(2, '0')} a ${String(endDay).padStart(2, '0')}/${String(next.month + 1).padStart(2, '0')}`
  };
}

export function isTxInMonthCycle(tx, year, month, cycleStartDay = 1) {
  if (!tx || !tx.date) return false;
  const clean = String(tx.date).slice(0, 10);
  if ((parseInt(cycleStartDay, 10) || 1) === 1) {
    const [y, m] = clean.split('-').map(Number);
    return y === year && (m - 1) === month;
  }
  const cycle = getFinancialCycle(year, month, cycleStartDay);
  return clean >= cycle.startIso && clean <= cycle.endIso;
}

export function getDueBadgeHtml(dueIso, isPaid, prefs) {
  if (isPaid || !dueIso || !prefs?.remindersEnabled) return '';
  const todayStr = getTodayDate();
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const [dy, dm, dd] = String(dueIso).slice(0, 10).split('-').map(Number);
  const diffDays = Math.round((new Date(dy, dm - 1, dd) - new Date(ty, tm - 1, td)) / 86400000);
  const maxDays = Number(prefs.reminderDays ?? 3);
  if (diffDays < 0) {
    return `<span class="px-1.5 py-0.5 rounded text-xs font-medium bg-[var(--error)]/15 text-[var(--error)] shrink-0">Atrasado ${Math.abs(diffDays)}d</span>`;
  }
  if (diffDays === 0) {
    return `<span class="px-1.5 py-0.5 rounded text-xs font-medium bg-[var(--error)]/15 text-[var(--error)] shrink-0">Vence hoje</span>`;
  }
  if (diffDays <= maxDays) {
    return `<span class="px-1.5 py-0.5 rounded text-xs font-medium bg-[var(--warning)]/15 text-[var(--warning)] shrink-0">Vence em ${diffDays}d</span>`;
  }
  return '';
}

export function calcPricePMT(principal, monthlyRatePct, n) {
  const r = monthlyRatePct / 100;
  if (!n || n <= 0) return 0;
  if (r <= 0) return principal / n;
  return principal * (r * Math.pow(1 + r, n)) / (Math.pow(1 + r, n) - 1);
}

export function getLoanRemainingBalance(item) {
  const rem = Math.max(0, item.totalInstallments - item.paidIndices.length);
  const r = (item.monthlyRatePct || 0) / 100;
  if (rem === 0) return 0;
  if (r <= 0) return item.monthlyAmount * rem;
  return item.monthlyAmount * (1 - Math.pow(1 + r, -rem)) / r;
}

export function getItemRemainingValue(item) {
  const rem = Math.max(0, item.totalInstallments - item.paidIndices.length);
  return rem * item.monthlyAmount;
}

export function slugifyCategory(label) {
  return String(label || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function translateError(err, fallback = 'Ocorreu um erro inesperado.') {
  const msg = String(err?.message || err || '').trim();
  if (!msg) return fallback;
  const lower = msg.toLowerCase();
  if (lower.includes('invalid login credentials')) return 'E-mail ou senha incorretos.';
  if (lower.includes('email not confirmed')) return 'Confirme seu e-mail antes de entrar — ou no Supabase desative "Confirm email" em Authentication → Providers → Email.';
  if (lower.includes('user already registered')) return 'Já existe uma conta cadastrada com este e-mail. Use a aba "Entrar".';
  if (lower.includes('password should be at least')) return 'A senha precisa ter pelo menos 6 caracteres.';
  if (lower.includes('invalid api key') || lower.includes('no api key found')) return 'A chave pública do Supabase está incorreta. Confira em Project Settings → API Keys e copie a chave "publishable" (ou "anon").';
  if (lower.includes('could not find the table') || lower.includes('schema cache') || (lower.includes('relation') && lower.includes('does not exist'))) {
    return 'As tabelas do banco ainda não foram criadas. No Supabase, abra SQL Editor → New query, cole o arquivo supabase/schema.sql e clique em Run.';
  }
  if (lower.includes('could not find the function')) {
    return 'Faltam funções do banco de dados. No Supabase, cole e execute novamente o arquivo supabase/schema.sql no SQL Editor.';
  }
  if (lower.includes('permission denied for table')) {
    return 'Faltam permissões nas tabelas do banco. Abra o SQL Editor do Supabase, cole o supabase/schema.sql atualizado e clique em Run.';
  }
  if (lower.includes('failed to fetch') || lower.includes('networkerror')) return 'Não foi possível conectar ao Supabase. Confira sua internet e se a Project URL começa com https:// e termina com .supabase.co.';
  if (lower.includes('row-level security')) return 'Sem permissão para acessar este registro.';
  if (lower.includes('foreign key') || lower.includes('violates foreign key')) return 'Este registro está vinculado a outras despesas.';
  if (lower.includes('payload too large') || lower.includes('maximum allowed size')) return 'O arquivo excede o limite máximo de 5 MB.';
  return msg;
}

export function parseInviteCodeFromUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('convite');
    return code ? code.trim().toUpperCase() : '';
  } catch {
    return '';
  }
}

export function clearInviteParamFromUrl() {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has('convite')) {
      url.searchParams.delete('convite');
      window.history.replaceState({}, '', url.toString());
    }
  } catch {
    // noop
  }
}

export function formatInviteCode(raw) {
  const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  if (clean.length <= 4) return clean;
  if (clean.length <= 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return `${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8)}`;
}

export function getInviteLink(code) {
  const base = window.location.pathname.endsWith('/') ? window.location.pathname : `${window.location.pathname}/`;
  return `${window.location.origin}${base}?convite=${encodeURIComponent(code)}`;
}

export function safeUuid() {
  if (globalThis.crypto && globalThis.crypto.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export async function compressImageFile(file, maxDim = 1400, quality = 0.78) {
  if (!file || !file.type || !file.type.startsWith('image/')) {
    return file;
  }
  try {
    const bitmap = await new Promise((resolve, reject) => {
      const img = new Image();
      const objUrl = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(objUrl);
        resolve(img);
      };
      img.onerror = (e) => {
        URL.revokeObjectURL(objUrl);
        reject(e);
      };
      img.src = objUrl;
    });

    let { width, height } = bitmap;
    if (width > maxDim || height > maxDim) {
      if (width >= height) {
        height = Math.round((height / width) * maxDim);
        width = maxDim;
      } else {
        width = Math.round((width / height) * maxDim);
        height = maxDim;
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob || blob.size >= file.size) {
      return file;
    }
    const baseName = (file.name || 'comprovante').replace(/\.[^.]+$/, '');
    return new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

export function daysSince(iso) {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.floor((Date.now() - t) / 86400000);
}
