import './styles.css';
import { registerSW } from 'virtual:pwa-register';
import { getSupabaseConfig, saveLocalSupabaseConfig } from './config.js';
import { resetSupabaseClient } from './lib/supabase.js';
import {
  clearDevicePin,
  loadDevicePrefs,
  loadOfflineSnapshot,
  saveDevicePrefs,
  setDevicePin,
  verifyDevicePin
} from './lib/devicePrefs.js';
import { BackendAPI } from './lib/api.js';
import {
  CATEGORY_COLORS,
  DEFAULT_CATEGORIES,
  DEFAULT_HOUSEHOLD_PREFS,
  INSTALLMENT_TYPES,
  MAX_FILE_BYTES,
  MONTHS_FULL,
  MONTHS_SHORT,
  PAYMENT_METHODS,
  addMonths,
  calcPricePMT,
  clearInviteParamFromUrl,
  daysSince,
  escapeHtml,
  fmtBRL,
  fmtDateBR,
  fmtDateDayHeader,
  fmtFileSize,
  formatInviteCode,
  getDueBadgeHtml,
  getFinancialCycle,
  getInviteLink,
  getItemRemainingValue,
  getLoanRemainingBalance,
  getNowTime,
  getTodayDate,
  isTxInMonthCycle,
  monthDiff,
  parseInviteCodeFromUrl
} from './lib/utils.js';

// Registrar Service Worker para funcionamento PWA / offline
try {
  registerSW({ immediate: true });
} catch {
  // Em testes sem SW ignora silenciosamente
}

const now = new Date();
const pad2 = n => String(n).padStart(2, '0');
const monthKey = (y, m) => `${y}-${pad2(m + 1)}`;

const initialInvite = parseInviteCodeFromUrl();

const state = {
  screen: 'loading', // 'loading' | 'setup' | 'auth' | 'onboarding' | 'app'
  authTab: initialInvite ? 'signup' : 'login',
  authError: '',
  authInfo: '',
  setupError: '',
  pendingInviteCode: initialInvite,
  session: null,
  membership: null,
  hasAnyHousehold: false,
  household: null,
  members: [],
  activeInvite: null,
  devicePrefs: loadDevicePrefs(),
  pinUnlocked: false,
  pinBuffer: '',
  pinError: '',
  offlineMode: !navigator.onLine,
  lastSyncAt: null,
  realtimeUnsub: null,

  // Estado da interface principal
  view: 'overview', // 'overview' | 'extrato'
  extratoFilter: 'todos',
  instScope: 'mes',
  showProjection: false,
  selectedYear: now.getFullYear(),
  selectedMonth: now.getMonth(),
  ledgerSearch: '',
  ledgerStatusFilter: 'todos',
  ledgerSort: 'recentes',
  cards: [],
  categories: DEFAULT_CATEGORIES.map(c => ({ ...c })),
  installments: [],
  transactions: [],
  busy: false,
  uploadingAtt: false,
  settingsPanel: 'menu',
  editingCardId: null,
  editingCatId: null,
  pinSetupStep: null // null | 'enter' | 'confirm'
};

let formDraft = null;
let historyDraft = null;
let activeCameraStream = null;
let searchTimer = null;
let returnToExpenseAfterCard = false;

// =============================================================================
// HELPERS DE ESTADO E TEMA
// =============================================================================
function getHouseholdPrefs() {
  if (!state.household) return { ...DEFAULT_HOUSEHOLD_PREFS };
  return {
    cycleStartDay: Number(state.household.cycleStartDay) || 1,
    showCents: state.household.showCents !== false,
    remindersEnabled: state.household.remindersEnabled !== false,
    reminderDays: Number(state.household.reminderDays ?? 3)
  };
}

function money(n, options = {}) {
  const hp = getHouseholdPrefs();
  return fmtBRL(n, {
    privacyMode: state.devicePrefs.privacyMode,
    showCents: hp.showCents,
    ignorePrivacy: !!options.ignorePrivacy
  });
}

function dueBadge(dueIso, isPaid) {
  return getDueBadgeHtml(dueIso, isPaid, getHouseholdPrefs());
}

function getCategoryMeta(id) {
  const list = state.categories && state.categories.length ? state.categories : DEFAULT_CATEGORIES;
  return list.find(c => c.id === id) || { id: id || 'outros', label: id || 'Outros', color: 'var(--muted-foreground)' };
}

function getCtx() {
  return {
    householdId: state.membership?.householdId || state.household?.id,
    userId: state.session?.user?.id || state.membership?.userId,
    displayName: state.membership?.displayName || state.session?.user?.user_metadata?.display_name || state.session?.user?.email?.split('@')[0] || 'Você'
  };
}

function applyTheme(mode) {
  const root = document.documentElement;
  const target = mode || state.devicePrefs.theme || 'auto';
  if (target === 'light' || target === 'dark') {
    root.setAttribute('data-theme', target);
  } else {
    root.removeAttribute('data-theme');
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    const isDark = target === 'dark' || (target === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    metaTheme.setAttribute('content', isDark ? '#0d0e11' : '#2563eb');
  }
}

// =============================================================================
// CÁLCULOS FINANCEIROS
// =============================================================================
function getInstallmentsForMonth(year, month, typeFilter = 'todos') {
  const list = [];
  state.installments.forEach(it => {
    if (typeFilter !== 'todos' && it.sourceType !== typeFilter) return;
    const idx = monthDiff(it.startYear, it.startMonth, year, month);
    if (idx >= 0 && idx < it.totalInstallments) {
      const dueDay = Math.min(it.dueDay || 10, new Date(year, month + 1, 0).getDate());
      list.push({
        item: it,
        idx,
        installmentNumber: idx + 1,
        amount: it.monthlyAmount,
        dueDate: `${year}-${pad2(month + 1)}-${pad2(dueDay)}`,
        isPaid: (it.paidIndices || []).includes(idx)
      });
    }
  });
  return list.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}

function getMonthlySummary(year, month) {
  const hp = getHouseholdPrefs();
  const txs = state.transactions.filter(t => isTxInMonthCycle(t, year, month, hp.cycleStartDay));
  const income = txs.filter(t => t.kind === 'income').reduce((s, t) => s + t.amount, 0);
  const avistaExp = txs.filter(t => t.kind === 'expense');
  const avistaTotal = avistaExp.reduce((s, t) => s + t.amount, 0);
  const avistaPaid = avistaExp.filter(t => t.status === 'pago').reduce((s, t) => s + t.amount, 0);
  const instItems = getInstallmentsForMonth(year, month, 'todos');
  const instTotal = instItems.reduce((s, x) => s + x.amount, 0);
  const instPaid = instItems.filter(x => x.isPaid).reduce((s, x) => s + x.amount, 0);
  const totalOut = avistaTotal + instTotal;
  const paidOut = avistaPaid + instPaid;
  return { txs, income, avistaTotal, instItems, instTotal, totalOut, paidOut, pendingOut: totalOut - paidOut };
}

// =============================================================================
// TOAST, MODAL E PIN OVERLAY
// =============================================================================
function showToast(message, type = 'info', actionLabel = null, onAction = null) {
  const root = document.getElementById('toastRoot');
  if (!root) return;
  const accent = type === 'success' ? 'var(--success)' : type === 'warning' ? 'var(--warning)' : type === 'error' ? 'var(--error)' : 'var(--primary)';
  const icon = type === 'success'
    ? `<svg class="w-4 h-4 shrink-0" style="color:${accent}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"/></svg>`
    : type === 'warning' || type === 'error'
    ? `<svg class="w-4 h-4 shrink-0" style="color:${accent}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`
    : `<svg class="w-4 h-4 shrink-0" style="color:${accent}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>`;
  const el = document.createElement('div');
  el.className = 'pointer-events-auto anim-sheet flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-[var(--card)] border border-[var(--border)] shadow-lg text-sm text-[var(--foreground)]';
  el.innerHTML = `${icon}<span class="flex-1 min-w-0 leading-snug">${escapeHtml(message)}</span>`;
  if (actionLabel && onAction) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'text-xs font-semibold text-[var(--link)] hover:underline whitespace-nowrap cursor-pointer';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => { onAction(); el.remove(); });
    el.appendChild(btn);
  }
  root.appendChild(el);
  setTimeout(() => { if (el.parentNode) el.remove(); }, actionLabel ? 5500 : 3400);
}

function showModal(innerHtml, maxWidthClass = 'max-w-lg') {
  const root = document.getElementById('modalRoot');
  if (!root) return;
  root.innerHTML = `<div class="fluxo-modal-card anim-sheet ${maxWidthClass}" role="dialog" aria-modal="true">${innerHtml}</div>`;
  root.classList.add('is-open');
  root.scrollTop = 0;
}

function closeModal() {
  stopCameraStream();
  historyDraft = null;
  state.pinSetupStep = null;
  const root = document.getElementById('modalRoot');
  if (root) {
    root.classList.remove('is-open');
    root.innerHTML = '';
  }
}

function renderPinOverlay() {
  const root = document.getElementById('pinOverlayRoot');
  if (!root) return;
  const shouldLock = state.screen === 'app' && state.devicePrefs.pinEnabled && !state.pinUnlocked;
  if (!shouldLock) {
    root.classList.remove('is-open');
    root.innerHTML = '';
    return;
  }
  const dots = [0, 1, 2, 3].map(i => `
    <span class="w-3.5 h-3.5 rounded-full border-2 transition ${
      i < state.pinBuffer.length
        ? 'bg-[var(--primary)] border-[var(--primary)]'
        : 'border-[var(--muted-foreground)]/50'
    }"></span>`).join('');

  root.innerHTML = `
    <div class="w-full max-w-xs text-center space-y-6 py-6">
      <div class="flex flex-col items-center gap-3">
        <div class="w-12 h-12 rounded-2xl bg-[var(--primary)] text-[var(--primary-foreground)] flex items-center justify-center shadow-md">
          <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
        </div>
        <div>
          <h1 class="text-lg font-semibold">Despesas Pessoais</h1>
          <p class="text-xs text-[var(--muted-foreground)] mt-0.5">Digite seu PIN de 4 dígitos</p>
        </div>
      </div>

      <div class="space-y-2">
        <div class="flex items-center justify-center gap-4">${dots}</div>
        <div class="h-4 text-xs text-[var(--error)] font-medium">${escapeHtml(state.pinError)}</div>
      </div>

      <div class="grid grid-cols-3 gap-3 max-w-[260px] mx-auto">
        ${['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(n => `
          <button type="button" data-action="pin-digit" data-value="${n}"
            class="h-14 rounded-2xl bg-[var(--card)] border border-[var(--border)] text-xl font-semibold tabular-nums hover:bg-[var(--secondary)] active:scale-95 transition cursor-pointer">${n}</button>`).join('')}
        <button type="button" data-action="pin-logout" class="h-14 rounded-2xl text-xs font-medium text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer">Sair</button>
        <button type="button" data-action="pin-digit" data-value="0"
          class="h-14 rounded-2xl bg-[var(--card)] border border-[var(--border)] text-xl font-semibold tabular-nums hover:bg-[var(--secondary)] active:scale-95 transition cursor-pointer">0</button>
        <button type="button" data-action="pin-backspace" aria-label="Apagar"
          class="h-14 rounded-2xl bg-[var(--secondary)]/60 border border-[var(--border)] flex items-center justify-center hover:bg-[var(--secondary)] active:scale-95 transition cursor-pointer">
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 4H8l-7 8 7 8h13a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z"/><line x1="18" y1="9" x2="12" y2="15"/><line x1="12" y1="9" x2="18" y2="15"/></svg>
        </button>
      </div>
    </div>`;
  root.classList.add('is-open');
}

// =============================================================================
// INICIALIZAÇÃO E SINCRONIZAÇÃO COM SUPABASE
// =============================================================================
function stopRealtime() {
  if (state.realtimeUnsub) {
    state.realtimeUnsub();
    state.realtimeUnsub = null;
  }
}

function applyBootstrapData(data) {
  state.household = data.household;
  state.members = data.members || [];
  state.cards = data.cards || [];
  state.categories = data.categories && data.categories.length ? data.categories : DEFAULT_CATEGORIES.map(c => ({ ...c }));
  state.installments = data.installments || [];
  state.transactions = data.transactions || [];
}

async function syncHouseholdData({ silent = false } = {}) {
  const hid = state.membership?.householdId;
  if (!hid) return;
  const res = await BackendAPI.getBootstrap(hid);
  if (res.ok) {
    applyBootstrapData(res.data);
    state.offlineMode = false;
    state.lastSyncAt = new Date().toISOString();
    renderScreen();
  } else {
    const snap = loadOfflineSnapshot(hid);
    if (snap && !silent) {
      applyBootstrapData(snap);
      state.offlineMode = true;
      renderScreen();
      showToast('Mostrando cópia salva offline neste aparelho.', 'info');
    } else if (!silent) {
      showToast(res.error || 'Não foi possível atualizar os dados.', 'warning');
    }
  }
}

async function resolveSessionAndBoot() {
  stopRealtime();
  const cfg = getSupabaseConfig();
  if (!cfg) {
    state.screen = 'setup';
    renderScreen();
    return;
  }

  const sRes = await BackendAPI.getSession();
  if (!sRes.ok || !sRes.data) {
    state.session = null;
    state.membership = null;
    state.screen = 'auth';
    state.authTab = state.pendingInviteCode ? 'signup' : 'login';
    renderScreen();
    return;
  }

  state.session = sRes.data;
  const mRes = await BackendAPI.getMembership(sRes.data.user?.id || null);
  if (!mRes.ok) {
    state.authError = mRes.error || 'Não foi possível verificar sua família no Supabase.';
    state.screen = 'auth';
    renderScreen();
    showToast(state.authError, 'warning');
    return;
  }

  state.authError = '';
  state.authInfo = '';

  if (!mRes.data) {
    const anyRes = await BackendAPI.hasAnyHousehold();
    state.hasAnyHousehold = anyRes.ok ? !!anyRes.data : false;
    state.membership = null;
    state.screen = 'onboarding';
    renderScreen();
    return;
  }

  state.membership = mRes.data;
  clearInviteParamFromUrl();
  state.pendingInviteCode = '';
  state.screen = 'app';
  if (!state.devicePrefs.pinEnabled) state.pinUnlocked = true;

  // Render imediato com snapshot offline se existir, depois busca dados frescos
  const snap = loadOfflineSnapshot(state.membership.householdId);
  if (snap) {
    applyBootstrapData(snap);
    renderScreen();
  }
  await syncHouseholdData({ silent: !!snap });

  const invRes = await BackendAPI.getActiveInvite(state.membership.householdId);
  if (invRes.ok) state.activeInvite = invRes.data;

  state.realtimeUnsub = BackendAPI.subscribeRealtime(state.membership.householdId, () => {
    syncHouseholdData({ silent: true });
  });
}

// =============================================================================
// TELAS DE CONFIGURAÇÃO, LOGIN E ONBOARDING
// =============================================================================
function brandLogoSvg(sizeClass = 'w-6 h-6') {
  return `<svg class="${sizeClass}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>`;
}

function renderLoadingScreen() {
  return `
    <div class="min-h-screen flex flex-col items-center justify-center p-6 gap-4 text-center">
      <div class="w-12 h-12 rounded-2xl bg-[var(--primary)] text-[var(--primary-foreground)] flex items-center justify-center shadow-md">
        ${brandLogoSvg('w-6 h-6')}
      </div>
      <div class="space-y-1">
        <div class="text-base font-semibold">Despesas Pessoais</div>
        <div class="text-xs text-[var(--muted-foreground)]">Carregando seu espaço...</div>
      </div>
    </div>`;
}

function renderSetupScreen() {
  const existing = getSupabaseConfig();
  return `
    <div class="min-h-screen flex items-center justify-center p-4 sm:p-6">
      <div class="w-full max-w-md bg-[var(--card)] border border-[var(--border)] rounded-3xl p-6 sm:p-7 space-y-5 shadow-sm">
        <div class="flex items-center gap-3">
          <div class="w-11 h-11 rounded-2xl bg-[var(--primary)] text-[var(--primary-foreground)] flex items-center justify-center shrink-0">
            ${brandLogoSvg('w-5 h-5')}
          </div>
          <div>
            <h1 class="text-lg font-semibold leading-tight">Despesas Pessoais</h1>
            <p class="text-xs text-[var(--muted-foreground)]">Conectar seu banco gratuito (Supabase)</p>
          </div>
        </div>

        <div class="rounded-2xl bg-[var(--secondary)]/60 border border-[var(--border)] p-4 space-y-2.5 text-xs leading-relaxed">
          <div class="font-semibold text-[var(--foreground)]">Como ligar em 3 passos (1 única vez):</div>
          <ol class="list-decimal list-inside space-y-1.5 text-[var(--muted-foreground)]">
            <li>Crie uma conta gratuita em <strong>supabase.com</strong> (sem cartão) e abra seu projeto.</li>
            <li>Em <strong>SQL Editor</strong>, cole o arquivo <code class="px-1 py-0.5 rounded bg-[var(--card)]">supabase/schema.sql</code> do repositório e clique em <strong>Run</strong>.</li>
            <li>Clique em <strong>Connect</strong> (ou <strong>Settings → API Keys</strong>) e copie a <strong>Project URL</strong> (<code class="px-1 py-0.5 rounded bg-[var(--card)]">https://….supabase.co</code>) e a chave pública <strong>publishable</strong> (<code class="px-1 py-0.5 rounded bg-[var(--card)]">sb_publishable_…</code> ou <code class="px-1 py-0.5 rounded bg-[var(--card)]">anon</code>).</li>
          </ol>
        </div>

        ${state.setupError ? `
          <div class="rounded-xl bg-[var(--error)]/10 border border-[var(--error)]/30 p-3 text-xs text-[var(--error)] leading-relaxed">${escapeHtml(state.setupError)}</div>` : ''}

        <form data-submit="supabase-setup-form" class="space-y-3">
          <div>
            <label for="setupUrlInput" class="text-xs font-medium text-[var(--muted-foreground)]">Project URL do Supabase</label>
            <input required id="setupUrlInput" type="url" value="${escapeHtml(existing?.url || '')}" placeholder="https://xxxxxxxx.supabase.co"
              class="mt-1 w-full h-11 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm focus:outline-none focus:ring-2 focus:ring-[var(--primary)]/40" />
          </div>
          <div>
            <label for="setupKeyInput" class="text-xs font-medium text-[var(--muted-foreground)]">Chave pública (publishable / anon)</label>
            <input required id="setupKeyInput" type="text" value="${escapeHtml(existing?.anonKey || '')}" placeholder="sb_publishable_... ou eyJhbGciOi..."
              class="mt-1 w-full h-11 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm font-mono focus:outline-none focus:ring-2 focus:ring-[var(--primary)]/40" />
          </div>
          <button type="submit" class="w-full h-11 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-sm font-semibold hover:opacity-90 cursor-pointer">
            Conectar e continuar
          </button>
        </form>

        <p class="text-xs text-[var(--muted-foreground)] text-center leading-relaxed">
          Esta chave pública fica protegida pelas travas de segurança (RLS) do banco — só quem tiver login da família acessa seus dados.
        </p>
      </div>
    </div>`;
}

function renderAuthScreen() {
  const isSignup = state.authTab === 'signup';
  const cfg = getSupabaseConfig();
  const host = cfg ? cfg.url.replace(/^https?:\/\//i, '') : '';
  return `
    <div class="min-h-screen flex items-center justify-center p-4 sm:p-6">
      <div class="w-full max-w-sm bg-[var(--card)] border border-[var(--border)] rounded-3xl p-6 sm:p-7 space-y-5 shadow-sm">
        <div class="flex flex-col items-center text-center gap-2.5">
          <div class="w-12 h-12 rounded-2xl bg-[var(--primary)] text-[var(--primary-foreground)] flex items-center justify-center shadow-sm">
            ${brandLogoSvg('w-6 h-6')}
          </div>
          <div>
            <h1 class="text-xl font-semibold tracking-tight">Despesas Pessoais</h1>
            <p class="text-xs text-[var(--muted-foreground)] mt-0.5">Sincronizado para celular e computador</p>
          </div>
        </div>

        ${state.pendingInviteCode ? `
          <div class="rounded-xl bg-[var(--success)]/12 border border-[var(--success)]/30 p-3 text-xs text-[var(--foreground)] text-center">
            Você recebeu um convite da família!<br/>
            <strong class="font-mono tracking-wider">${escapeHtml(state.pendingInviteCode)}</strong>
          </div>` : ''}

        <div class="grid grid-cols-2 rounded-xl bg-[var(--secondary)] p-1 text-xs font-medium">
          <button type="button" data-action="set-auth-tab" data-value="login"
            class="h-9 rounded-lg cursor-pointer transition ${!isSignup ? 'bg-[var(--card)] text-[var(--foreground)] shadow-sm font-semibold' : 'text-[var(--muted-foreground)]'}">Entrar</button>
          <button type="button" data-action="set-auth-tab" data-value="signup"
            class="h-9 rounded-lg cursor-pointer transition ${isSignup ? 'bg-[var(--card)] text-[var(--foreground)] shadow-sm font-semibold' : 'text-[var(--muted-foreground)]'}">Criar conta</button>
        </div>

        ${state.authError ? `
          <div id="authErrorBox" class="rounded-xl bg-[var(--error)]/10 border border-[var(--error)]/30 p-3 text-xs text-[var(--error)] leading-relaxed">${escapeHtml(state.authError)}</div>` : ''}
        ${state.authInfo ? `
          <div id="authInfoBox" class="rounded-xl bg-[var(--success)]/12 border border-[var(--success)]/30 p-3 text-xs text-[var(--foreground)] leading-relaxed">${escapeHtml(state.authInfo)}</div>` : ''}

        <form data-submit="auth-form" class="space-y-3">
          ${isSignup ? `
            <div>
              <label for="authNameInput" class="text-xs font-medium text-[var(--muted-foreground)]">Seu nome</label>
              <input required id="authNameInput" type="text" autocomplete="name" placeholder="Ex.: Felipe"
                class="mt-1 w-full h-11 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm focus:outline-none focus:ring-2 focus:ring-[var(--primary)]/40" />
            </div>` : ''}
          <div>
            <label for="authEmailInput" class="text-xs font-medium text-[var(--muted-foreground)]">E-mail</label>
            <input required id="authEmailInput" type="email" autocomplete="email" placeholder="voce@exemplo.com"
              class="mt-1 w-full h-11 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm focus:outline-none focus:ring-2 focus:ring-[var(--primary)]/40" />
          </div>
          <div>
            <label for="authPasswordInput" class="text-xs font-medium text-[var(--muted-foreground)]">Senha</label>
            <input required id="authPasswordInput" type="password" minlength="6" autocomplete="${isSignup ? 'new-password' : 'current-password'}" placeholder="${isSignup ? 'Mínimo 6 caracteres' : 'Sua senha'}"
              class="mt-1 w-full h-11 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm focus:outline-none focus:ring-2 focus:ring-[var(--primary)]/40" />
          </div>
          <button type="submit" id="authSubmitBtn"
            class="w-full h-11 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-sm font-semibold hover:opacity-90 cursor-pointer disabled:opacity-60">
            ${isSignup ? 'Criar minha conta' : 'Entrar'}
          </button>
        </form>

        <div class="pt-1 flex flex-col items-center gap-1 text-center">
          ${host ? `<span class="text-xs text-[var(--muted-foreground)] truncate max-w-full">Banco: <code class="font-mono">${escapeHtml(host)}</code></span>` : ''}
          <button type="button" data-action="open-setup-override" class="text-xs text-[var(--link)] hover:underline cursor-pointer">
            Configurar conexão do banco
          </button>
        </div>
      </div>
    </div>`;
}

function renderOnboardingScreen() {
  const userName = state.session?.user?.user_metadata?.display_name || state.session?.user?.email?.split('@')[0] || '';
  const locked = state.hasAnyHousehold;

  return `
    <div class="min-h-screen flex items-center justify-center p-4 sm:p-6">
      <div class="w-full max-w-sm bg-[var(--card)] border border-[var(--border)] rounded-3xl p-6 sm:p-7 space-y-5 shadow-sm">
        <div class="flex flex-col items-center text-center gap-2">
          <div class="w-12 h-12 rounded-2xl bg-[var(--primary)] text-[var(--primary-foreground)] flex items-center justify-center">
            ${brandLogoSvg('w-6 h-6')}
          </div>
          <h1 class="text-lg font-semibold">${locked ? 'Entrar na família' : 'Criar espaço da família'}</h1>
          <p class="text-xs text-[var(--muted-foreground)] leading-relaxed">
            ${locked
              ? 'Este app já tem uma família configurada. Digite o código de convite enviado pelo administrador.'
              : 'Você é a primeira pessoa a acessar! Crie o espaço compartilhado para começar do zero e depois convide a família.'}
          </p>
        </div>

        ${locked ? `
          <form data-submit="join-family-form" class="space-y-3">
            <div>
              <label for="joinCodeInput" class="text-xs font-medium text-[var(--muted-foreground)]">Código de convite</label>
              <input required id="joinCodeInput" type="text" data-input="format-invite" value="${escapeHtml(state.pendingInviteCode)}" placeholder="XXXX-XXXX-XXXX"
                class="mt-1 w-full h-11 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm font-mono uppercase tracking-wider text-center focus:outline-none focus:ring-2 focus:ring-[var(--primary)]/40" />
            </div>
            <div>
              <label for="joinNameInput" class="text-xs font-medium text-[var(--muted-foreground)]">Como seu nome aparece nos gastos</label>
              <input required id="joinNameInput" type="text" value="${escapeHtml(userName)}" placeholder="Ex.: Ana"
                class="mt-1 w-full h-11 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm" />
            </div>
            <button type="submit" id="joinFamilyBtn" class="w-full h-11 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-sm font-semibold hover:opacity-90 cursor-pointer">
              Entrar no espaço
            </button>
          </form>` : `
          <form data-submit="create-family-form" class="space-y-3">
            <div>
              <label for="familyNameInput" class="text-xs font-medium text-[var(--muted-foreground)]">Nome do espaço</label>
              <input required id="familyNameInput" type="text" value="Nossa Casa" placeholder="Ex.: Nossa Casa"
                class="mt-1 w-full h-11 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm" />
            </div>
            <div>
              <label for="ownerNameInput" class="text-xs font-medium text-[var(--muted-foreground)]">Como seu nome aparece nos gastos</label>
              <input required id="ownerNameInput" type="text" value="${escapeHtml(userName)}" placeholder="Ex.: Felipe"
                class="mt-1 w-full h-11 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm" />
            </div>
            <button type="submit" id="createFamilyBtn" class="w-full h-11 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-sm font-semibold hover:opacity-90 cursor-pointer">
              Começar agora
            </button>
          </form>`}

        <div class="text-center">
          <button type="button" data-action="sign-out" class="text-xs text-[var(--muted-foreground)] hover:text-[var(--error)] cursor-pointer">Sair desta conta</button>
        </div>
      </div>
    </div>`;
}

// =============================================================================
// SHELL PRINCIPAL DO APP (Sidebar Desktop + Header + Bottom Nav Mobile)
// =============================================================================
function renderAppShell() {
  const hp = getHouseholdPrefs();
  const cycle = getFinancialCycle(state.selectedYear, state.selectedMonth, hp.cycleStartDay);
  const titleText = state.view === 'overview' ? 'Início' : 'Extrato';
  const baseSub = state.view === 'overview'
    ? 'Resumo do mês, projeção e próximos vencimentos'
    : 'Despesas à vista, receitas e todos os parcelados unificados';
  const subtitleText = hp.cycleStartDay !== 1 ? `${baseSub} • Ciclo ${cycle.label}` : baseSub;
  const navItems = [
    { id: 'overview', label: 'Início', icon: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/>' },
    { id: 'extrato', label: 'Extrato', icon: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>' }
  ];

  const householdLabel = state.household?.name || 'Nossa Casa';
  const backupAge = daysSince(state.devicePrefs.lastBackupAt);
  const showBackupTip = backupAge !== null ? backupAge > 30 : (state.transactions.length + state.installments.length >= 10);

  return `
    <div class="flex min-h-screen w-full">
      <!-- Sidebar Desktop -->
      <aside class="hidden lg:flex lg:w-64 lg:flex-col lg:fixed lg:inset-y-0 bg-[var(--sidebar)] border-r border-[var(--border)] z-20">
        <div class="px-5 py-5 flex items-center gap-3 border-b border-[var(--border)]">
          <div class="w-9 h-9 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] flex items-center justify-center shrink-0">
            ${brandLogoSvg('w-5 h-5')}
          </div>
          <div class="min-w-0">
            <div class="text-base font-semibold tracking-tight leading-tight">Despesas</div>
            <div class="text-xs text-[var(--muted-foreground)] truncate">${escapeHtml(householdLabel)}</div>
          </div>
        </div>

        <div class="p-4">
          <button type="button" data-action="open-new-expense" id="desktopFabBtn"
            class="w-full h-11 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] font-medium text-sm flex items-center justify-center gap-2 hover:opacity-90 active:scale-[0.99] transition cursor-pointer">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
            <span>Nova despesa</span>
          </button>
        </div>

        <nav class="flex-1 px-3 space-y-1 overflow-y-auto" aria-label="Navegação principal">
          ${navItems.map(it => {
            const active = state.view === it.id;
            return `
              <button type="button" data-action="navigate" data-view="${it.id}"
                class="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm transition cursor-pointer ${active ? 'bg-[var(--card)] text-[var(--foreground)] font-semibold border border-[var(--border)]' : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[var(--card)]/50 border border-transparent'}">
                <svg class="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${it.icon}</svg>
                <span class="truncate">${it.label}</span>
              </button>`;
          }).join('')}
        </nav>

        <div class="p-4 border-t border-[var(--border)]">
          <div class="rounded-xl bg-[var(--card)] border border-[var(--border)] p-3 text-xs space-y-1.5">
            <div class="font-medium text-[var(--foreground)] flex items-center justify-between gap-2">
              <span class="flex items-center gap-1.5 truncate">
                <span class="w-2 h-2 rounded-full shrink-0 ${state.offlineMode ? 'bg-[var(--warning)]' : 'bg-[var(--success)]'}"></span>
                <span class="truncate">${state.offlineMode ? 'Modo offline' : 'Sincronizado'}</span>
              </span>
              <span class="text-[var(--muted-foreground)] tabular-nums shrink-0">${state.members.length} ${state.members.length === 1 ? 'pessoa' : 'pessoas'}</span>
            </div>
            <div class="text-[var(--muted-foreground)] truncate">${escapeHtml(getCtx().displayName)}</div>
            ${showBackupTip ? `
              <button type="button" data-action="open-settings-panel-direct" data-panel="data" class="text-xs font-medium text-[var(--link)] hover:underline cursor-pointer pt-0.5 block">
                Fazer backup JSON
              </button>` : ''}
          </div>
        </div>
      </aside>

      <!-- Main Column -->
      <div class="flex-1 flex flex-col min-w-0 lg:pl-64">
        <header class="sticky top-0 z-10 bg-[var(--background)]/95 backdrop-blur border-b border-[var(--border)] safe-pt">
          <div class="max-w-6xl mx-auto px-4 sm:px-6 h-14 sm:h-16 flex items-center justify-between gap-3">
            <div class="flex items-center gap-2.5 min-w-0">
              <div class="lg:hidden w-8 h-8 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] flex items-center justify-center shrink-0">
                ${brandLogoSvg('w-4 h-4')}
              </div>
              <div class="min-w-0">
                <h1 id="pageTitle" class="text-base sm:text-lg font-semibold tracking-tight truncate leading-tight">${escapeHtml(titleText)}</h1>
                <div class="text-xs text-[var(--muted-foreground)] truncate hidden sm:block" id="pageSubtitle">${escapeHtml(subtitleText)}</div>
              </div>
            </div>

            <div class="flex items-center gap-2 shrink-0">
              <div class="flex items-center bg-[var(--card)] border border-[var(--border)] rounded-xl h-9 px-1">
                <button type="button" data-action="shift-month" data-delta="-1" title="Mês anterior" aria-label="Mês anterior"
                  class="w-7 h-7 rounded-lg flex items-center justify-center text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[var(--secondary)] transition cursor-pointer">
                  <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
                </button>
                <span id="monthLabel" class="text-xs sm:text-sm font-medium px-2 tabular-nums whitespace-nowrap min-w-[78px] sm:min-w-[116px] text-center">${MONTHS_SHORT[state.selectedMonth]} ${state.selectedYear}</span>
                <button type="button" data-action="shift-month" data-delta="1" title="Próximo mês" aria-label="Próximo mês"
                  class="w-7 h-7 rounded-lg flex items-center justify-center text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[var(--secondary)] transition cursor-pointer">
                  <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
                </button>
              </div>

              <button type="button" id="settingsBtn" data-action="open-settings" title="Configurações" aria-label="Configurações"
                class="w-9 h-9 rounded-xl bg-[var(--card)] border border-[var(--border)] flex items-center justify-center text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[var(--secondary)] transition cursor-pointer">
                <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <line x1="21" y1="4" x2="14" y2="4"/><line x1="10" y1="4" x2="3" y2="4"/>
                  <line x1="21" y1="12" x2="12" y2="12"/><line x1="8" y1="12" x2="3" y2="12"/>
                  <line x1="21" y1="20" x2="16" y2="20"/><line x1="12" y1="20" x2="3" y2="20"/>
                  <line x1="14" y1="2" x2="14" y2="6"/><line x1="8" y1="10" x2="8" y2="14"/><line x1="16" y1="18" x2="16" y2="22"/>
                </svg>
              </button>
            </div>
          </div>
        </header>

        ${state.offlineMode ? `
          <div class="px-4 sm:px-6 pt-2.5 max-w-6xl w-full mx-auto">
            <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--warning)]/12 border border-[var(--warning)]/30 text-xs text-[var(--foreground)]">
              <span>Você está offline — exibindo os últimos dados salvos neste aparelho.</span>
              <button type="button" data-action="retry-sync" class="font-semibold text-[var(--link)] whitespace-nowrap cursor-pointer">Tentar sincronizar</button>
            </div>
          </div>` : ''}

        <main id="mainContent" class="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-4 sm:py-6 pb-28 lg:pb-10 space-y-5 min-w-0">
          ${state.view === 'overview' ? renderOverview() : renderExtrato()}
        </main>
      </div>
    </div>

    <!-- Mobile Bottom Navigation: Extrato (esq.), Início (centro), + (dir.) -->
    <nav class="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-[var(--card)]/95 backdrop-blur border-t border-[var(--border)] safe-pb" aria-label="Navegação mobile">
      <div class="grid grid-cols-3 items-center h-16 px-4 sm:px-6 w-full">
        <button type="button" data-action="navigate" data-view="extrato" data-mobtab="extrato"
          class="mob-tab justify-self-start flex flex-col items-center justify-center gap-1 h-full min-w-[64px] text-xs cursor-pointer ${state.view === 'extrato' ? 'text-[var(--primary)] font-semibold' : 'text-[var(--muted-foreground)]'}">
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
          <span>Extrato</span>
        </button>

        <button type="button" data-action="navigate" data-view="overview" data-mobtab="overview"
          class="mob-tab justify-self-center flex flex-col items-center justify-center gap-1 h-full min-w-[64px] text-xs cursor-pointer ${state.view === 'overview' ? 'text-[var(--primary)] font-semibold' : 'text-[var(--muted-foreground)]'}">
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/></svg>
          <span>Início</span>
        </button>

        <div class="justify-self-end flex items-center justify-end h-full">
          <button type="button" data-action="open-new-expense" id="mobileFabBtn" aria-label="Adicionar nova despesa"
            class="w-12 h-12 rounded-2xl bg-[var(--primary)] text-[var(--primary-foreground)] flex items-center justify-center shadow-lg active:scale-95 transition cursor-pointer">
            <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
          </button>
        </div>
      </div>
    </nav>`;
}

// =============================================================================
// VIEW 1: INÍCIO
// =============================================================================
function renderOverview() {
  const sum = getMonthlySummary(state.selectedYear, state.selectedMonth);
  const totalFuture = state.installments.reduce((s, it) => s + getItemRemainingValue(it), 0);

  const catTotals = {};
  sum.txs.filter(t => t.kind === 'expense').forEach(t => { catTotals[t.category] = (catTotals[t.category] || 0) + t.amount; });
  sum.instItems.forEach(x => { catTotals[x.item.category] = (catTotals[x.item.category] || 0) + x.amount; });
  const catList = Object.entries(catTotals)
    .map(([id, amount]) => ({ ...getCategoryMeta(id), amount }))
    .sort((a, b) => b.amount - a.amount);
  const catMax = catList.reduce((s, c) => s + c.amount, 0) || 1;

  const proj = [];
  for (let i = 0; i < 6; i++) {
    const { year, month } = addMonths(state.selectedYear, state.selectedMonth, i);
    const s = getMonthlySummary(year, month);
    proj.push({ label: MONTHS_SHORT[month], year, month, avista: s.avistaTotal, inst: s.instTotal, total: s.totalOut });
  }
  const maxProj = Math.max(...proj.map(p => p.total), 1000);

  const pending = [];
  sum.txs.filter(t => t.kind === 'expense' && t.status === 'pendente').forEach(t => {
    pending.push({ kind: 'tx', id: t.id, title: t.title, date: t.date, amount: t.amount, tag: 'À vista' });
  });
  sum.instItems.filter(x => !x.isPaid).forEach(x => {
    pending.push({
      kind: 'inst', id: x.item.id, idx: x.idx,
      title: `${x.item.title} (${x.installmentNumber}/${x.item.totalInstallments})`,
      date: x.dueDate, amount: x.amount,
      tag: INSTALLMENT_TYPES[x.item.sourceType]?.short || 'Parcelado'
    });
  });
  pending.sort((a, b) => (a.date || '').localeCompare(b.date || ''));

  const recentTxs = [...sum.txs]
    .sort((a, b) => `${b.date}T${b.time || '00:00'}`.localeCompare(`${a.date}T${a.time || '00:00'}`))
    .slice(0, 5);

  const isBrandNew = state.transactions.length === 0 && state.installments.length === 0;

  return `
    ${isBrandNew ? `
      <section class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div class="space-y-1">
          <h2 class="text-sm sm:text-base font-semibold">Bem-vindo ao ${escapeHtml(state.household?.name || 'Despesas Pessoais')}!</h2>
          <p class="text-xs text-[var(--muted-foreground)] leading-relaxed">
            Seu espaço começa zerado. Cadastre seu primeiro cartão, convide a família em Configurações ou toque em <strong>+</strong> para lançar a primeira despesa.
          </p>
        </div>
        <div class="flex flex-wrap gap-2 shrink-0">
          <button type="button" data-action="open-settings-panel-direct" data-panel="cards"
            class="h-9 px-3.5 rounded-xl bg-[var(--secondary)] text-xs font-medium cursor-pointer hover:opacity-85">Cadastrar cartão</button>
          <button type="button" data-action="open-new-expense"
            class="h-9 px-3.5 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer hover:opacity-90">+ Primeira despesa</button>
        </div>
      </section>` : ''}

    <section class="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
      <div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-4 space-y-1.5 min-w-0">
        <div class="text-xs font-medium text-[var(--muted-foreground)]">Total no mês</div>
        <div class="text-base sm:text-2xl font-semibold tracking-tight tabular-nums truncate">${money(sum.totalOut)}</div>
        <div class="text-xs text-[var(--muted-foreground)] tabular-nums">${money(sum.paidOut)} pago • ${money(sum.pendingOut)} pend.</div>
      </div>
      <button type="button" data-action="navigate" data-view="extrato" data-filter="expense" class="text-left bg-[var(--card)] border border-[var(--border)] rounded-2xl p-4 space-y-1.5 hover:bg-[var(--secondary)]/30 transition cursor-pointer min-w-0">
        <div class="flex items-center justify-between gap-2"><span class="text-xs font-medium text-[var(--muted-foreground)] truncate">À vista no mês</span><span class="w-2 h-2 rounded-full bg-[var(--chart-1)] shrink-0"></span></div>
        <div class="text-base sm:text-2xl font-semibold tracking-tight tabular-nums truncate">${money(sum.avistaTotal)}</div>
        <div class="text-xs text-[var(--muted-foreground)] tabular-nums">${sum.txs.filter(t => t.kind === 'expense').length} lançamento(s)</div>
      </button>
      <button type="button" data-action="navigate" data-view="extrato" data-filter="parcelados" class="text-left bg-[var(--card)] border border-[var(--border)] rounded-2xl p-4 space-y-1.5 hover:bg-[var(--secondary)]/30 transition cursor-pointer min-w-0">
        <div class="flex items-center justify-between gap-2"><span class="text-xs font-medium text-[var(--muted-foreground)] truncate">Parcelados no mês</span><span class="w-2 h-2 rounded-full bg-[var(--chart-4)] shrink-0"></span></div>
        <div class="text-base sm:text-2xl font-semibold tracking-tight tabular-nums truncate">${money(sum.instTotal)}</div>
        <div class="text-xs text-[var(--muted-foreground)] tabular-nums">${sum.instItems.length} parcela(s) ativa(s)</div>
      </button>
      <button type="button" data-action="navigate" data-view="extrato" data-filter="parcelados" class="text-left bg-[var(--card)] border border-[var(--border)] rounded-2xl p-4 space-y-1.5 hover:bg-[var(--secondary)]/30 transition cursor-pointer min-w-0">
        <div class="text-xs font-medium text-[var(--muted-foreground)] truncate">Saldo futuro parcelado</div>
        <div class="text-base sm:text-2xl font-semibold tracking-tight tabular-nums truncate">${money(totalFuture)}</div>
        <div class="text-xs text-[var(--muted-foreground)] tabular-nums">${state.installments.length} contrato(s)</div>
      </button>
    </section>

    <section class="grid grid-cols-1 lg:grid-cols-3 gap-4">
      <div class="lg:col-span-2 bg-[var(--card)] border border-[var(--border)] rounded-2xl p-4 sm:p-5 space-y-4">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 class="text-sm sm:text-base font-semibold">Projeção dos próximos 6 meses</h2>
            <p class="text-xs text-[var(--muted-foreground)]">À vista vs todos os parcelamentos unificados</p>
          </div>
          <div class="flex items-center gap-3 text-xs text-[var(--muted-foreground)]">
            <span class="flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-sm bg-[var(--chart-1)]"></span>À vista</span>
            <span class="flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-sm bg-[var(--chart-4)]"></span>Parcelados</span>
          </div>
        </div>
        <div class="grid grid-cols-6 gap-2 sm:gap-3 pt-2 items-end h-48">
          ${proj.map((m, idx) => {
            const h = m.total > 0 ? Math.max(8, Math.round((m.total / maxProj) * 100)) : 0;
            const aPct = m.total > 0 ? (m.avista / m.total) * 100 : 0;
            const iPct = m.total > 0 ? (m.inst / m.total) * 100 : 0;
            const valLabel = state.devicePrefs.privacyMode
              ? '•••'
              : (m.total >= 1000 ? `${(m.total / 1000).toFixed(1).replace('.', ',')}k` : Math.round(m.total));
            return `
              <button type="button" data-action="select-month" data-year="${m.year}" data-month="${m.month}" class="flex flex-col items-center justify-end h-full gap-1.5 group cursor-pointer min-w-0">
                <span class="text-xs font-medium tabular-nums text-[var(--muted-foreground)] group-hover:text-[var(--foreground)]">${valLabel}</span>
                <div class="w-full max-w-[44px] flex-1 flex items-end">
                  ${m.total > 0
                    ? `<div class="w-full rounded-t-lg overflow-hidden flex flex-col-reverse transition-all duration-300 ${idx === 0 ? 'ring-2 ring-[var(--primary)] ring-offset-2 ring-offset-[var(--card)]' : 'opacity-85 group-hover:opacity-100'}" style="height:${h}%">
                         <div style="height:${aPct}%; background:var(--chart-1)"></div>
                         <div style="height:${iPct}%; background:var(--chart-4)"></div>
                       </div>`
                    : `<div class="w-full h-1 rounded-full ${idx === 0 ? 'bg-[var(--primary)]/50' : 'bg-[var(--secondary)]'}"></div>`}
                </div>
                <span class="text-xs ${idx === 0 ? 'font-semibold text-[var(--foreground)]' : 'text-[var(--muted-foreground)]'}">${m.label}</span>
              </button>`;
          }).join('')}
        </div>
        ${sum.income > 0 ? `
          <div class="pt-3 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-2 text-xs">
            <span class="text-[var(--muted-foreground)]">Receitas do mês: <strong class="text-[var(--success)] tabular-nums">${money(sum.income)}</strong></span>
            <span class="text-[var(--muted-foreground)]">Saldo previsto: <strong class="tabular-nums ${sum.income - sum.totalOut >= 0 ? 'text-[var(--success)]' : 'text-[var(--error)]'}">${money(sum.income - sum.totalOut)}</strong></span>
          </div>` : ''}
      </div>

      <div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-4 sm:p-5 space-y-4">
        <h2 class="text-sm sm:text-base font-semibold">Gastos por categoria</h2>
        ${catList.length === 0 ? `<div class="py-10 text-center text-xs text-[var(--muted-foreground)]">Nenhum gasto neste mês.</div>` : `
          <div class="space-y-3">
            ${catList.slice(0, 6).map(c => {
              const pct = Math.round((c.amount / catMax) * 100);
              return `
                <div class="space-y-1">
                  <div class="flex items-center justify-between gap-2 text-xs">
                    <span class="font-medium truncate">${escapeHtml(c.label)}</span>
                    <span class="tabular-nums text-[var(--muted-foreground)] whitespace-nowrap">${money(c.amount)} • ${pct}%</span>
                  </div>
                  <div class="h-1.5 w-full rounded-full bg-[var(--secondary)] overflow-hidden">
                    <div class="h-full rounded-full" style="width:${pct}%; background:${c.color}"></div>
                  </div>
                </div>`;
            }).join('')}
          </div>`}
      </div>
    </section>

    <section class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl overflow-hidden">
        <div class="px-4 sm:px-5 py-3.5 border-b border-[var(--border)] flex items-center justify-between gap-2">
          <h2 class="text-sm sm:text-base font-semibold">Próximos vencimentos</h2>
          <span class="text-xs text-[var(--muted-foreground)] tabular-nums">${pending.length} pendente${pending.length === 1 ? '' : 's'}</span>
        </div>
        ${pending.length === 0 ? `<div class="p-6 text-center text-xs text-[var(--muted-foreground)]">Tudo quitado neste mês.</div>` : `
          <div class="divide-y divide-[var(--border)]">
            ${pending.slice(0, 6).map(p => `
              <div class="px-4 sm:px-5 py-3 flex items-center gap-3">
                <div class="flex-1 min-w-0">
                  <div class="flex items-center gap-2 min-w-0">
                    <span class="text-sm font-medium truncate">${escapeHtml(p.title)}</span>
                    ${dueBadge(p.date, false)}
                  </div>
                  <div class="text-xs text-[var(--muted-foreground)] tabular-nums">Venc. ${fmtDateBR(p.date)} • ${escapeHtml(p.tag)}</div>
                </div>
                <div class="text-right shrink-0">
                  <div class="text-sm font-semibold tabular-nums">${money(p.amount)}</div>
                  <button type="button" data-action="${p.kind === 'tx' ? 'toggle-tx-status' : 'toggle-inst-paid'}" data-id="${p.id}" data-idx="${p.idx ?? ''}"
                    class="text-xs font-medium text-[var(--link)] hover:underline cursor-pointer">Marcar pago</button>
                </div>
              </div>`).join('')}
          </div>`}
      </div>

      <div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl overflow-hidden">
        <div class="px-4 sm:px-5 py-3.5 border-b border-[var(--border)] flex items-center justify-between gap-2">
          <h2 class="text-sm sm:text-base font-semibold">Últimos lançamentos</h2>
          <button type="button" data-action="navigate" data-view="extrato" data-filter="todos" class="text-xs font-medium text-[var(--link)] hover:underline cursor-pointer">Ver todos</button>
        </div>
        ${recentTxs.length === 0 ? `<div class="p-6 text-center text-xs text-[var(--muted-foreground)]">Sem lançamentos neste mês. Toque em + para adicionar.</div>` : `
          <div class="divide-y divide-[var(--border)]">${recentTxs.map(tx => renderTxRow(tx, true)).join('')}</div>`}
      </div>
    </section>`;
}

function renderTxRow(tx, compact = false) {
  const cat = getCategoryMeta(tx.category);
  const isIncome = tx.kind === 'income';
  const hasAtt = tx.attachments && tx.attachments.length > 0;
  const badge = !isIncome ? dueBadge(tx.date, tx.status === 'pago') : '';
  return `
    <div class="px-4 sm:px-5 py-3 flex items-center gap-3 hover:bg-[var(--secondary)]/30 transition">
      <div class="w-9 h-9 rounded-xl bg-[var(--secondary)] flex items-center justify-center shrink-0">
        <span class="w-2.5 h-2.5 rounded-full" style="background:${isIncome ? 'var(--success)' : cat.color}"></span>
      </div>
      <div class="flex-1 min-w-0">
        <div class="flex items-center gap-2 min-w-0 flex-wrap">
          <span class="text-sm font-medium truncate">${escapeHtml(tx.title)}</span>
          ${badge}
          ${hasAtt ? `
            <button type="button" data-action="open-attachment" data-kind="tx" data-id="${tx.id}" data-idx="0" title="Ver comprovante"
              class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[var(--secondary)] text-xs text-[var(--foreground)] hover:opacity-80 shrink-0 cursor-pointer">
              <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
              ${tx.attachments.length > 1 ? tx.attachments.length : ''}
            </button>` : ''}
        </div>
        <div class="text-xs text-[var(--muted-foreground)] tabular-nums flex flex-wrap items-center gap-x-1.5 mt-0.5">
          <span>${fmtDateBR(tx.date)} às ${escapeHtml(tx.time || '00:00')}</span>
          <span>• ${escapeHtml(cat.label)}</span>
          ${tx.method ? `<span>• ${escapeHtml(tx.method)}</span>` : ''}
          ${tx.createdByName ? `<span>• por ${escapeHtml(tx.createdByName)}</span>` : ''}
        </div>
      </div>
      <div class="flex flex-col items-end gap-1 shrink-0">
        <span class="text-sm font-semibold tabular-nums ${isIncome ? 'text-[var(--success)]' : ''}">${isIncome ? '+' : ''}${money(tx.amount)}</span>
        <div class="flex items-center gap-2">
          <button type="button" data-action="toggle-tx-status" data-id="${tx.id}"
            class="text-xs px-2 py-0.5 rounded-full cursor-pointer font-medium ${tx.status === 'pago' ? 'bg-[var(--success)]/15 text-[var(--success)]' : 'bg-[var(--warning)]/15 text-[var(--warning)]'}">
            ${tx.status === 'pago' ? 'Pago' : 'Pendente'}
          </button>
          ${!compact ? `
            <button type="button" data-action="edit-tx" data-id="${tx.id}" aria-label="Editar" class="text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer p-1">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            </button>
            <button type="button" data-action="delete-tx" data-id="${tx.id}" aria-label="Excluir" class="text-[var(--muted-foreground)] hover:text-[var(--error)] cursor-pointer p-1">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
            </button>` : ''}
        </div>
      </div>
    </div>`;
}

// =============================================================================
// VIEW 2: EXTRATO UNIFICADO
// =============================================================================
function renderExtrato() {
  const hp = getHouseholdPrefs();
  const f = state.extratoFilter || 'todos';
  const q = state.ledgerSearch.trim().toLowerCase();
  const isInstOnlyFilter = ['parcelados', 'card', 'consortium', 'loan', 'other'].includes(f);
  const instTypeParam = ['card', 'consortium', 'loan', 'other'].includes(f) ? f : 'todos';

  let txs = state.transactions.filter(t => isTxInMonthCycle(t, state.selectedYear, state.selectedMonth, hp.cycleStartDay));
  let monthInst = getInstallmentsForMonth(state.selectedYear, state.selectedMonth, instTypeParam);
  let allInstContracts = state.installments.filter(it => instTypeParam === 'todos' || it.sourceType === instTypeParam);

  if (f === 'expense') {
    txs = txs.filter(t => t.kind === 'expense');
    monthInst = [];
    allInstContracts = [];
  } else if (f === 'income') {
    txs = txs.filter(t => t.kind === 'income');
    monthInst = [];
    allInstContracts = [];
  } else if (isInstOnlyFilter) {
    txs = [];
  } else if (f === 'anexo') {
    txs = txs.filter(t => t.attachments && t.attachments.length > 0);
    monthInst = monthInst.filter(e => e.item.attachments && e.item.attachments.length > 0);
    allInstContracts = allInstContracts.filter(it => it.attachments && it.attachments.length > 0);
  }

  if (q) {
    txs = txs.filter(t =>
      (t.title || '').toLowerCase().includes(q) ||
      (t.notes || '').toLowerCase().includes(q) ||
      (t.method || '').toLowerCase().includes(q) ||
      (t.createdByName || '').toLowerCase().includes(q) ||
      (getCategoryMeta(t.category).label || '').toLowerCase().includes(q)
    );
    const matchInst = it =>
      (it.title || '').toLowerCase().includes(q) ||
      (it.subtitle || '').toLowerCase().includes(q) ||
      (it.notes || '').toLowerCase().includes(q) ||
      (it.createdByName || '').toLowerCase().includes(q) ||
      (INSTALLMENT_TYPES[it.sourceType]?.label || '').toLowerCase().includes(q) ||
      (getCategoryMeta(it.category).label || '').toLowerCase().includes(q);
    monthInst = monthInst.filter(e => matchInst(e.item));
    allInstContracts = allInstContracts.filter(matchInst);
  }

  if (state.ledgerStatusFilter === 'pago') {
    txs = txs.filter(t => t.status === 'pago');
    monthInst = monthInst.filter(e => e.isPaid);
    allInstContracts = allInstContracts.filter(it => it.paidIndices.length >= it.totalInstallments);
  } else if (state.ledgerStatusFilter === 'pendente') {
    txs = txs.filter(t => t.status === 'pendente');
    monthInst = monthInst.filter(e => !e.isPaid);
    allInstContracts = allInstContracts.filter(it => it.paidIndices.length < it.totalInstallments);
  }

  const monthTxsAll = state.transactions.filter(t => isTxInMonthCycle(t, state.selectedYear, state.selectedMonth, hp.cycleStartDay));
  const monthInstAll = getInstallmentsForMonth(state.selectedYear, state.selectedMonth, 'todos');
  const totalIn = monthTxsAll.filter(t => t.kind === 'income').reduce((s, t) => s + t.amount, 0);
  const totalAvista = monthTxsAll.filter(t => t.kind === 'expense').reduce((s, t) => s + t.amount, 0);
  const totalParcelasMes = monthInstAll.reduce((s, x) => s + x.amount, 0);
  const totalParcelasPago = monthInstAll.filter(x => x.isPaid).reduce((s, x) => s + x.amount, 0);
  const totalRemBalance = (state.instScope === 'todos' ? allInstContracts : state.installments.filter(it => instTypeParam === 'todos' || it.sourceType === instTypeParam))
    .reduce((s, it) => s + getItemRemainingValue(it), 0);

  let projectionHtml = '';
  if (state.showProjection) {
    const forecast = [];
    for (let i = 0; i < 6; i++) {
      const { year, month } = addMonths(state.selectedYear, state.selectedMonth, i);
      const list = getInstallmentsForMonth(year, month, instTypeParam);
      const by = { card: 0, consortium: 0, loan: 0, other: 0 };
      list.forEach(x => { by[x.item.sourceType] = (by[x.item.sourceType] || 0) + x.amount; });
      forecast.push({ year, month, label: MONTHS_SHORT[month], by, total: list.reduce((s, x) => s + x.amount, 0) });
    }
    const maxF = Math.max(...forecast.map(x => x.total), 500);
    projectionHtml = `
      <section class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-4 sm:p-5 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-sm sm:text-base font-semibold">Projeção de parcelados (6 meses)</h2>
            <p class="text-xs text-[var(--muted-foreground)]">Toque em um mês para inspecionar as parcelas</p>
          </div>
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--muted-foreground)]">
            <span class="flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-sm bg-[var(--chart-4)]"></span>Cartão</span>
            <span class="flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-sm bg-[var(--chart-2)]"></span>Consórcio</span>
            <span class="flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-sm bg-[var(--chart-5)]"></span>Emprést.</span>
            <span class="flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-sm bg-[var(--chart-3)]"></span>Outros</span>
          </div>
        </div>
        <div class="grid grid-cols-6 gap-2 sm:gap-3 items-end h-40 pt-1">
          ${forecast.map((fc, idx) => {
            const h = Math.max(8, Math.round((fc.total / maxF) * 100));
            const pct = v => fc.total > 0 ? (v / fc.total) * 100 : 0;
            const valLabel = state.devicePrefs.privacyMode
              ? '•••'
              : (fc.total >= 1000 ? `${(fc.total / 1000).toFixed(1).replace('.', ',')}k` : Math.round(fc.total));
            return `
              <button type="button" data-action="select-month" data-year="${fc.year}" data-month="${fc.month}" class="flex flex-col items-center justify-end h-full gap-1.5 group cursor-pointer min-w-0">
                <span class="text-xs tabular-nums text-[var(--muted-foreground)] group-hover:text-[var(--foreground)]">${valLabel}</span>
                <div class="w-full max-w-[44px] flex-1 flex items-end">
                  <div class="w-full rounded-t-lg overflow-hidden flex flex-col-reverse ${idx === 0 ? 'ring-2 ring-[var(--primary)] ring-offset-2 ring-offset-[var(--card)]' : 'opacity-85 group-hover:opacity-100'}" style="height:${h}%">
                    <div style="height:${pct(fc.by.card)}%; background:var(--chart-4)"></div>
                    <div style="height:${pct(fc.by.consortium)}%; background:var(--chart-2)"></div>
                    <div style="height:${pct(fc.by.loan)}%; background:var(--chart-5)"></div>
                    <div style="height:${pct(fc.by.other)}%; background:var(--chart-3)"></div>
                  </div>
                </div>
                <span class="text-xs ${idx === 0 ? 'font-semibold text-[var(--foreground)]' : 'text-[var(--muted-foreground)]'}">${fc.label}</span>
              </button>`;
          }).join('')}
        </div>
      </section>`;
  }

  const counts = {
    card: state.installments.filter(i => i.sourceType === 'card').length,
    consortium: state.installments.filter(i => i.sourceType === 'consortium').length,
    loan: state.installments.filter(i => i.sourceType === 'loan').length,
    other: state.installments.filter(i => i.sourceType === 'other').length
  };
  const chips = [
    ['todos', 'Todos'],
    ['expense', 'À vista'],
    ['income', 'Receitas'],
    ['parcelados', `Parcelados (${state.installments.length})`],
    ['card', `Cartão (${counts.card})`],
    ['consortium', `Consórcio (${counts.consortium})`],
    ['loan', `Empréstimo (${counts.loan})`],
    ['other', `Outros (${counts.other})`],
    ['anexo', 'Com anexo']
  ];

  let listHtml = '';
  if (state.instScope === 'todos' && f !== 'expense' && f !== 'income') {
    const sorted = [...allInstContracts];
    if (state.ledgerSort === 'maior') sorted.sort((a, b) => b.monthlyAmount - a.monthlyAmount);
    else if (state.ledgerSort === 'menor') sorted.sort((a, b) => a.monthlyAmount - b.monthlyAmount);
    else if (state.ledgerSort === 'antigos') sorted.sort((a, b) => `${a.date}T${a.time || '00:00'}`.localeCompare(`${b.date}T${b.time || '00:00'}`));
    else sorted.sort((a, b) => `${b.date}T${b.time || '00:00'}`.localeCompare(`${a.date}T${a.time || '00:00'}`));

    listHtml = sorted.length === 0
      ? `<div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-10 text-center space-y-3">
           <div class="text-sm font-medium">Nenhum contrato parcelado encontrado</div>
           <button type="button" data-action="open-new-expense" data-type="other" class="h-9 px-4 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-medium cursor-pointer">+ Adicionar parcelado</button>
         </div>`
      : `<div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl overflow-hidden">
           <div class="px-4 sm:px-5 py-3.5 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
             <h2 class="text-sm sm:text-base font-semibold">Todos os contratos parcelados (${sorted.length})</h2>
             <button type="button" data-action="open-new-expense" data-type="${f === 'consortium' ? 'consortium' : f === 'loan' ? 'loan' : f === 'other' ? 'other' : 'card'}" ${(f === 'consortium' || f === 'loan') ? 'data-mode="new"' : ''} class="text-xs font-medium text-[var(--link)] hover:underline cursor-pointer">+ Adicionar parcelado</button>
           </div>
           <div class="divide-y divide-[var(--border)]">${sorted.map(it => renderUnifiedInstallmentItem(it, null)).join('')}</div>
         </div>`;
  } else {
    const unified = [
      ...txs.map(tx => ({ kind: 'tx', date: tx.date, time: tx.time || '00:00', amount: tx.amount, tx })),
      ...monthInst.map(entry => ({ kind: 'inst', date: entry.dueDate, time: entry.item.time || '09:00', amount: entry.amount, entry }))
    ];
    if (state.ledgerSort === 'recentes') unified.sort((a, b) => `${b.date}T${b.time}`.localeCompare(`${a.date}T${a.time}`));
    else if (state.ledgerSort === 'antigos') unified.sort((a, b) => `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`));
    else if (state.ledgerSort === 'maior') unified.sort((a, b) => b.amount - a.amount);
    else if (state.ledgerSort === 'menor') unified.sort((a, b) => a.amount - b.amount);

    const renderEntry = u => u.kind === 'tx' ? renderTxRow(u.tx, false) : renderUnifiedInstallmentItem(u.entry.item, u.entry);
    const groupByDate = state.ledgerSort === 'recentes' || state.ledgerSort === 'antigos';

    if (unified.length === 0) {
      listHtml = `
        <div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-10 text-center space-y-3">
          <div class="text-sm font-medium">Nenhuma movimentação encontrada</div>
          <p class="text-xs text-[var(--muted-foreground)]">Ajuste os filtros ou toque no botão + para registrar uma nova despesa ou parcelamento.</p>
          <button type="button" data-action="open-new-expense" class="h-9 px-4 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-medium cursor-pointer">+ Nova despesa</button>
        </div>`;
    } else if (groupByDate) {
      const groups = {};
      unified.forEach(u => { (groups[u.date] = groups[u.date] || []).push(u); });
      listHtml = Object.entries(groups).map(([date, items]) => `
        <div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl overflow-hidden">
          <div class="px-4 sm:px-5 py-2.5 bg-[var(--secondary)]/50 border-b border-[var(--border)] flex items-center justify-between text-xs">
            <span class="font-semibold">${fmtDateDayHeader(date)}</span>
            <span class="text-[var(--muted-foreground)] tabular-nums">${items.length} item${items.length > 1 ? 's' : ''}</span>
          </div>
          <div class="divide-y divide-[var(--border)]">${items.map(renderEntry).join('')}</div>
        </div>`).join('');
    } else {
      listHtml = `<div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl overflow-hidden divide-y divide-[var(--border)]">${unified.map(renderEntry).join('')}</div>`;
    }
  }

  const showScopeToggle = f !== 'expense' && f !== 'income';

  return `
    <section class="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
      <div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-3.5 sm:p-4 min-w-0">
        <div class="text-xs text-[var(--muted-foreground)] truncate">Entradas (mês)</div>
        <div class="text-base sm:text-xl font-semibold tabular-nums text-[var(--success)] mt-1 truncate">${money(totalIn)}</div>
      </div>
      <div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-3.5 sm:p-4 min-w-0">
        <div class="text-xs text-[var(--muted-foreground)] truncate">Saídas à vista</div>
        <div class="text-base sm:text-xl font-semibold tabular-nums mt-1 truncate">${money(totalAvista)}</div>
      </div>
      <div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-3.5 sm:p-4 min-w-0">
        <div class="text-xs text-[var(--muted-foreground)] truncate">Parcelados (mês)</div>
        <div class="text-base sm:text-xl font-semibold tabular-nums mt-1 truncate">${money(totalParcelasMes)}</div>
        <div class="text-xs text-[var(--muted-foreground)] tabular-nums truncate">${money(totalParcelasPago)} pago</div>
      </div>
      <div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-3.5 sm:p-4 min-w-0">
        <div class="text-xs text-[var(--muted-foreground)] truncate">Saldo parcelado rest.</div>
        <div class="text-base sm:text-xl font-semibold tabular-nums mt-1 truncate">${money(totalRemBalance)}</div>
      </div>
    </section>

    <section class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-3.5 sm:p-4 space-y-3">
      <div class="flex flex-col sm:flex-row gap-2.5">
        <div class="relative flex-1 min-w-0">
          <svg class="w-4 h-4 text-[var(--muted-foreground)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input type="text" id="ledgerSearchInput" data-input="ledger-search" value="${escapeHtml(state.ledgerSearch)}"
            placeholder="Buscar por descrição, banco, cartão, pessoa..."
            class="w-full h-10 pl-9 pr-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm text-[var(--foreground)] placeholder:text-[var(--placeholder)] focus:outline-none focus:ring-2 focus:ring-[var(--primary)]/40" />
        </div>
        <div class="flex gap-2">
          <select data-change="ledger-status" class="h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-xs sm:text-sm flex-1 sm:flex-none">
            <option value="todos" ${state.ledgerStatusFilter === 'todos' ? 'selected' : ''}>Todos status</option>
            <option value="pago" ${state.ledgerStatusFilter === 'pago' ? 'selected' : ''}>Pagos</option>
            <option value="pendente" ${state.ledgerStatusFilter === 'pendente' ? 'selected' : ''}>Pendentes</option>
          </select>
          <select data-change="ledger-sort" class="h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-xs sm:text-sm flex-1 sm:flex-none">
            <option value="recentes" ${state.ledgerSort === 'recentes' ? 'selected' : ''}>Mais recentes</option>
            <option value="antigos" ${state.ledgerSort === 'antigos' ? 'selected' : ''}>Mais antigos</option>
            <option value="maior" ${state.ledgerSort === 'maior' ? 'selected' : ''}>Maior valor</option>
            <option value="menor" ${state.ledgerSort === 'menor' ? 'selected' : ''}>Menor valor</option>
          </select>
        </div>
      </div>

      <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
        ${chips.map(([id, label]) => `
          <button type="button" data-action="set-extrato-filter" data-value="${id}"
            class="h-8 px-3 rounded-lg text-xs font-medium whitespace-nowrap cursor-pointer transition ${
              f === id ? 'bg-[var(--primary)] text-[var(--primary-foreground)]' : 'bg-[var(--secondary)] text-[var(--muted-foreground)] hover:text-[var(--foreground)]'
            }">${label}</button>`).join('')}
      </div>

      ${showScopeToggle ? `
        <div class="pt-2 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
          <div class="inline-flex rounded-xl bg-[var(--secondary)] p-1 shrink-0">
            <button type="button" data-action="set-inst-scope" data-value="mes" class="h-7 px-3 rounded-lg text-xs font-medium cursor-pointer ${state.instScope === 'mes' ? 'bg-[var(--card)] text-[var(--foreground)] shadow-sm font-semibold' : 'text-[var(--muted-foreground)]'}">Mês atual</button>
            <button type="button" data-action="set-inst-scope" data-value="todos" class="h-7 px-3 rounded-lg text-xs font-medium cursor-pointer ${state.instScope === 'todos' ? 'bg-[var(--card)] text-[var(--foreground)] shadow-sm font-semibold' : 'text-[var(--muted-foreground)]'}">Todos contratos</button>
          </div>
          <button type="button" data-action="toggle-projection"
            class="h-8 px-3 rounded-lg border border-[var(--border)] bg-[var(--background)] text-xs font-medium flex items-center gap-1.5 hover:bg-[var(--secondary)] cursor-pointer">
            <svg class="w-3.5 h-3.5 text-[var(--muted-foreground)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
            <span>${state.showProjection ? 'Ocultar projeção 6m' : 'Projeção 6 meses'}</span>
          </button>
        </div>` : ''}
    </section>

    ${projectionHtml}
    <section class="space-y-3">${listHtml}</section>`;
}

function renderUnifiedInstallmentItem(item, monthEntry) {
  const meta = INSTALLMENT_TYPES[item.sourceType] || INSTALLMENT_TYPES.other;
  const paidCount = (item.paidIndices || []).length;
  const pct = Math.min(100, Math.round((paidCount / item.totalInstallments) * 100));
  const remCount = Math.max(0, item.totalInstallments - paidCount);
  const remBalance = getItemRemainingValue(item);
  const endM = addMonths(item.startYear, item.startMonth, item.totalInstallments - 1);
  const hasAtt = item.attachments && item.attachments.length > 0;
  const parcelBadge = monthEntry ? `${monthEntry.installmentNumber}/${item.totalInstallments}` : `${paidCount}/${item.totalInstallments} pagas`;
  const [regYr, regMo] = (item.date || '').split('-').map(Number);
  const isRetroactive = (item.initialPaidCount || 0) > 0 || (regYr && regMo && monthDiff(item.startYear, item.startMonth, regYr, regMo - 1) > 0);
  const startLabel = isRetroactive
    ? `Início ${MONTHS_SHORT[item.startMonth]}/${item.startYear} (cad. ${fmtDateBR(item.date)})`
    : `Início ${fmtDateBR(item.date)} às ${escapeHtml(item.time || '00:00')}`;
  const dueBadgeHtml = monthEntry ? dueBadge(monthEntry.dueDate, monthEntry.isPaid) : '';

  return `
    <div class="px-4 sm:px-5 py-4 flex flex-col sm:flex-row sm:items-center gap-3.5 hover:bg-[var(--secondary)]/20 transition">
      <div class="flex-1 min-w-0 space-y-2">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium bg-[var(--secondary)] text-[var(--foreground)]">
            <span class="w-2 h-2 rounded-full" style="background:${meta.color}"></span>
            ${meta.short}
          </span>
          <span class="text-sm font-semibold truncate">${escapeHtml(item.title)}</span>
          <span class="px-2 py-0.5 rounded-md border border-[var(--border)] text-xs font-semibold tabular-nums">${parcelBadge}</span>
          ${dueBadgeHtml}
          ${item.sourceType === 'consortium' && item.contemplated ? `<span class="px-2 py-0.5 rounded-full bg-[var(--success)]/15 text-[var(--success)] text-xs font-medium">Contemplada</span>` : ''}
          ${hasAtt ? `
            <button type="button" data-action="open-attachment" data-kind="inst" data-id="${item.id}" data-idx="0" title="Ver comprovante"
              class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[var(--secondary)] text-xs cursor-pointer">
              <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
            </button>` : ''}
        </div>
        <div class="text-xs text-[var(--muted-foreground)] tabular-nums flex flex-wrap gap-x-2 gap-y-0.5">
          <span>${escapeHtml(item.subtitle || '')}</span>
          <span>• ${startLabel}</span>
          <span>• Venc. dia ${pad2(item.dueDay || 10)}</span>
          <span>• Fim ${MONTHS_SHORT[endM.month]}/${endM.year}</span>
          ${item.createdByName ? `<span>• por ${escapeHtml(item.createdByName)}</span>` : ''}
        </div>
        <div class="flex items-center gap-2.5 max-w-sm">
          <div class="h-1.5 flex-1 rounded-full bg-[var(--secondary)] overflow-hidden">
            <div class="h-full rounded-full transition-all duration-300" style="width:${pct}%; background:${meta.color}"></div>
          </div>
          <span class="text-xs text-[var(--muted-foreground)] tabular-nums whitespace-nowrap">${paidCount}/${item.totalInstallments} (${pct}%) • Saldo ${money(remBalance)}</span>
        </div>
      </div>
      <div class="flex sm:flex-col items-center sm:items-end justify-between gap-2 shrink-0">
        <div class="sm:text-right">
          <div class="text-sm sm:text-base font-semibold tabular-nums">${money(item.monthlyAmount)}<span class="text-xs font-normal text-[var(--muted-foreground)]">/mês</span></div>
          <div class="text-xs text-[var(--muted-foreground)] tabular-nums">Restam ${remCount} parc.</div>
        </div>
        <div class="flex flex-wrap items-center justify-end gap-1.5">
          ${monthEntry
            ? `<button type="button" data-action="toggle-inst-paid" data-id="${item.id}" data-idx="${monthEntry.idx}"
                 class="h-8 px-2.5 rounded-lg text-xs font-medium cursor-pointer ${monthEntry.isPaid ? 'bg-[var(--success)]/15 text-[var(--success)]' : 'bg-[var(--warning)]/15 text-[var(--warning)]'}">${monthEntry.isPaid ? 'Paga' : 'Pagar'}</button>`
            : (remCount > 0 ? `<button type="button" data-action="pay-next-inst" data-id="${item.id}" class="h-8 px-2.5 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-medium cursor-pointer">Pagar próx.</button>` : '')}
          <button type="button" data-action="open-inst-history" data-id="${item.id}" class="h-8 px-2.5 rounded-lg border border-[var(--border)] text-xs font-medium text-[var(--foreground)] hover:bg-[var(--secondary)] cursor-pointer">Já pagas</button>
          ${item.sourceType === 'consortium'
            ? `<button type="button" data-action="open-lance" data-id="${item.id}" class="h-8 px-2.5 rounded-lg bg-[var(--secondary)] text-xs font-medium hover:opacity-80 cursor-pointer">Lance</button>`
            : item.sourceType === 'loan' && remCount > 0
            ? `<button type="button" data-action="open-amortize" data-id="${item.id}" class="h-8 px-2.5 rounded-lg bg-[var(--secondary)] text-xs font-medium hover:opacity-80 cursor-pointer">Amortizar</button>`
            : remCount > 0
            ? `<button type="button" data-action="anticipate-inst" data-id="${item.id}" class="h-8 px-2.5 rounded-lg bg-[var(--secondary)] text-xs font-medium hover:opacity-80 cursor-pointer">Antecipar</button>`
            : ''}
          <button type="button" data-action="delete-inst" data-id="${item.id}" aria-label="Excluir contrato"
            class="h-8 w-8 rounded-lg text-[var(--muted-foreground)] hover:text-[var(--error)] hover:bg-[var(--secondary)] flex items-center justify-center cursor-pointer">
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
          </button>
        </div>
      </div>
    </div>`;
}

// =============================================================================
// MODAL NOVA DESPESA (COM ATALHO 0 CARTÕES E UPLOAD REAL)
// =============================================================================
function isInstallmentCreation(d) {
  return d.expenseType === 'card' || d.expenseType === 'other'
    || (d.expenseType === 'consortium' && d.consMode === 'new')
    || (d.expenseType === 'loan' && d.loanMode === 'new');
}

function createEmptyDraft(expenseType = 'expense', modeOverride = null) {
  const cons = state.installments.find(i => i.sourceType === 'consortium');
  const loan = state.installments.find(i => i.sourceType === 'loan');
  return {
    editingId: null, expenseType, title: '', amount: '',
    category: expenseType === 'income' ? 'receita' : expenseType === 'consortium' ? 'consorcio' : expenseType === 'loan' ? 'emprestimo' : 'alimentacao',
    date: getTodayDate(), time: getNowTime(), method: 'PIX', status: 'pago',
    cardId: state.cards[0]?.id || '',
    installments: expenseType === 'other' ? '12' : '6',
    paidCount: '0',
    amountMode: 'total',
    creditor: '',
    consMode: (modeOverride === 'new' && expenseType === 'consortium') || !cons ? 'new' : 'existing',
    selectedConsId: cons?.id || '', consAdmin: '', consCredit: '', consFee: '15', consDueDay: '15', consTotalInst: '80',
    loanMode: (modeOverride === 'new' && expenseType === 'loan') || !loan ? 'new' : 'existing',
    selectedLoanId: loan?.id || '', loanBank: '', loanRate: '1.79', loanDueDay: '10', loanTotalInst: '24',
    notes: '', attachments: []
  };
}

function updateDynamicCalcPreview() {
  if (!formDraft) return;
  const d = formDraft;
  const p = Math.max(0, parseInt(d.paidCount, 10) || 0);
  const dateLabel = document.getElementById('expenseDateLabel');
  if (dateLabel) {
    dateLabel.textContent = (isInstallmentCreation(d) && p > 0) ? 'Data da próx. parcela' : 'Data';
  }
  const box = document.getElementById('dynamicCalcPreview');
  if (!box) return;
  const [yr, mo] = (d.date || getTodayDate()).split('-').map(Number);

  let n = 1, monthly = 0, total = 0, extra = '';
  if (d.expenseType === 'card' || d.expenseType === 'other') {
    n = Math.min(360, Math.max(1, parseInt(d.installments, 10) || 1));
    const val = parseFloat(String(d.amount).replace(',', '.')) || 0;
    if (d.amountMode === 'monthly') { monthly = val; total = val * n; }
    else { total = val; monthly = val / n; }
    if (val <= 0) {
      box.textContent = d.amountMode === 'monthly'
        ? 'Informe o valor da parcela para calcular o saldo restante'
        : 'Informe o valor total para calcular a parcela';
      return;
    }
  } else if (d.expenseType === 'consortium' && d.consMode === 'new') {
    n = Math.min(360, Math.max(1, parseInt(d.consTotalInst, 10) || 60));
    const credit = parseFloat(String(d.consCredit).replace(',', '.')) || 0;
    const fee = parseFloat(String(d.consFee).replace(',', '.')) || 0;
    if (credit <= 0) { box.textContent = 'Informe o valor da carta para estimar a parcela'; return; }
    total = credit * (1 + fee / 100);
    monthly = total / n;
    extra = ` (${fee}% taxa adm.)`;
  } else if (d.expenseType === 'loan' && d.loanMode === 'new') {
    n = Math.min(360, Math.max(1, parseInt(d.loanTotalInst, 10) || 12));
    const principal = parseFloat(String(d.amount).replace(',', '.')) || 0;
    const rate = parseFloat(String(d.loanRate).replace(',', '.')) || 0;
    if (principal <= 0) { box.textContent = 'Informe o valor contratado para calcular a parcela'; return; }
    monthly = calcPricePMT(principal, rate, n);
    total = monthly * n;
    extra = ` (${rate}% a.m.)`;
  } else return;

  if (p > n) {
    box.innerHTML = `<span class="text-[var(--error)]">Parcelas já pagas (${p}) não pode ser maior que o total (${n}).</span>`;
    return;
  }

  if (p === 0) {
    if (d.expenseType === 'consortium') box.textContent = `Parcela estimada: ${n}x de ${money(monthly, { ignorePrivacy: true })}${extra}`;
    else if (d.expenseType === 'loan') box.textContent = `Tabela Price: ${n}x de ${money(monthly, { ignorePrivacy: true })}${extra}`;
    else box.textContent = `${n}x de ${money(monthly, { ignorePrivacy: true })} • Total ${money(total, { ignorePrivacy: true })}`;
  } else if (p === n) {
    box.textContent = `${n}/${n} já pagas (contrato quitado • saldo R$ 0,00)`;
  } else {
    const rem = n - p;
    const refYear = yr || state.selectedYear;
    const refMonth = (mo ? mo - 1 : state.selectedMonth);
    const endM = addMonths(refYear, refMonth, rem - 1);
    box.innerHTML = `
      <div>${p}/${n} já pagas • Restam ${rem}x de ${money(monthly, { ignorePrivacy: true })} (próx. ${p + 1}/${n} em ${MONTHS_SHORT[refMonth]}/${refYear} • fim ${MONTHS_SHORT[endM.month]}/${endM.year})</div>
      <div class="text-[var(--muted-foreground)] font-normal mt-0.5">Parcelas anteriores entram só no progresso (não geram gastos no extrato).</div>`;
  }
}

function renderAmountModeToggle(d) {
  return `
    <div class="flex flex-wrap items-center gap-2 text-xs">
      <span class="text-[var(--muted-foreground)]">Informar:</span>
      <div class="inline-flex rounded-lg bg-[var(--card)] border border-[var(--border)] p-0.5">
        <button type="button" data-action="set-amount-mode" data-value="total" class="px-2.5 py-1 rounded-md cursor-pointer ${d.amountMode !== 'monthly' ? 'bg-[var(--primary)] text-[var(--primary-foreground)] font-medium' : 'text-[var(--muted-foreground)]'}">Valor total</button>
        <button type="button" data-action="set-amount-mode" data-value="monthly" class="px-2.5 py-1 rounded-md cursor-pointer ${d.amountMode === 'monthly' ? 'bg-[var(--primary)] text-[var(--primary-foreground)] font-medium' : 'text-[var(--muted-foreground)]'}">Valor da parcela</button>
      </div>
    </div>`;
}

function renderDynamicTypeFields(d) {
  const existingCons = state.installments.filter(i => i.sourceType === 'consortium');
  const existingLoans = state.installments.filter(i => i.sourceType === 'loan');

  if (d.expenseType === 'card') {
    if (state.cards.length === 0) {
      return `
        <div class="p-4 rounded-xl bg-[var(--warning)]/10 border border-[var(--warning)]/30 space-y-2.5 text-xs">
          <div class="font-semibold text-[var(--foreground)]">Nenhum cartão cadastrado ainda</div>
          <p class="text-[var(--muted-foreground)] leading-relaxed">Cadastre seu primeiro cartão de crédito para vincular compras parceladas e controlar vencimentos.</p>
          <button type="button" data-action="shortcut-create-card"
            class="h-9 px-3.5 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] font-semibold cursor-pointer">
            Cadastrar primeiro cartão
          </button>
        </div>`;
    }
    return `
      <div class="p-3.5 rounded-xl bg-[var(--secondary)]/60 border border-[var(--border)] space-y-3">
        <div class="text-xs font-semibold">Opções de cartão de crédito</div>
        <div>
          <label class="text-xs text-[var(--muted-foreground)]">Cartão</label>
          <select data-change="draft-field" data-field="cardId" class="mt-1 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm">
            ${state.cards.map(c => `<option value="${c.id}" ${d.cardId === c.id ? 'selected' : ''}>${escapeHtml(c.name)} (•••• ${c.last4})</option>`).join('')}
          </select>
        </div>
        <div class="grid grid-cols-2 gap-3 items-end">
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Total de parcelas</label>
            <input type="number" min="1" max="360" data-input="draft-field" data-field="installments" value="${escapeHtml(d.installments)}" placeholder="Ex.: 12"
              class="mt-1 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm tabular-nums" />
          </div>
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Já pagas (antes do app)</label>
            <input type="number" min="0" max="360" data-input="draft-field" data-field="paidCount" value="${escapeHtml(d.paidCount)}" placeholder="0"
              class="mt-1 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm tabular-nums" />
          </div>
        </div>
        ${renderAmountModeToggle(d)}
        <div id="dynamicCalcPreview" class="text-xs font-medium tabular-nums"></div>
      </div>`;
  }

  if (d.expenseType === 'other') {
    return `
      <div class="p-3.5 rounded-xl bg-[var(--secondary)]/60 border border-[var(--border)] space-y-3">
        <div class="text-xs font-semibold">Opções de financiamento / carnê / outro parcelado</div>
        <div>
          <label class="text-xs text-[var(--muted-foreground)]">Credor / Banco / Loja</label>
          <input type="text" data-input="draft-field" data-field="creditor" value="${escapeHtml(d.creditor)}" placeholder="Ex.: Banco Pan, MadeiraMadeira..."
            class="mt-1 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm" />
        </div>
        <div class="grid grid-cols-2 gap-3 items-end">
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Total de parcelas</label>
            <input type="number" min="1" max="360" data-input="draft-field" data-field="installments" value="${escapeHtml(d.installments)}" placeholder="Ex.: 36"
              class="mt-1 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm tabular-nums" />
          </div>
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Já pagas (antes do app)</label>
            <input type="number" min="0" max="360" data-input="draft-field" data-field="paidCount" value="${escapeHtml(d.paidCount)}" placeholder="Ex.: 25"
              class="mt-1 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm tabular-nums" />
          </div>
        </div>
        ${renderAmountModeToggle(d)}
        <div id="dynamicCalcPreview" class="text-xs font-medium tabular-nums"></div>
      </div>`;
  }

  if (d.expenseType === 'consortium') {
    return `
      <div class="p-3.5 rounded-xl bg-[var(--secondary)]/60 border border-[var(--border)] space-y-3">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-semibold">Opções de consórcio</span>
          <div class="inline-flex rounded-lg bg-[var(--card)] border border-[var(--border)] p-0.5 text-xs">
            <button type="button" data-action="set-cons-mode" data-value="existing" class="px-2 py-1 rounded-md cursor-pointer ${d.consMode === 'existing' ? 'bg-[var(--primary)] text-[var(--primary-foreground)] font-medium' : 'text-[var(--muted-foreground)]'}">Pagar parcela</button>
            <button type="button" data-action="set-cons-mode" data-value="new" class="px-2 py-1 rounded-md cursor-pointer ${d.consMode === 'new' ? 'bg-[var(--primary)] text-[var(--primary-foreground)] font-medium' : 'text-[var(--muted-foreground)]'}">Novo consórcio</button>
          </div>
        </div>
        ${d.consMode === 'existing' && existingCons.length > 0 ? `
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Grupo / Carta</label>
            <select data-change="select-existing-cons" class="mt-1 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm">
              ${existingCons.map(c => `<option value="${c.id}" ${d.selectedConsId === c.id ? 'selected' : ''}>${escapeHtml(c.title)} • ${money(c.monthlyAmount, { ignorePrivacy: true })}/mês</option>`).join('')}
            </select>
          </div>` : `
          <div class="grid grid-cols-2 gap-2.5">
            <input type="text" data-input="draft-field" data-field="consAdmin" value="${escapeHtml(d.consAdmin)}" placeholder="Administradora"
              class="h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm" />
            <input type="number" step="0.01" data-input="draft-field" data-field="consCredit" value="${escapeHtml(d.consCredit)}" placeholder="Valor da carta (R$)"
              class="h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm tabular-nums" />
          </div>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div><label class="text-xs text-[var(--muted-foreground)]">Prazo</label><input type="number" min="1" max="360" data-input="draft-field" data-field="consTotalInst" value="${escapeHtml(d.consTotalInst)}" class="mt-0.5 w-full h-9 px-2 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" /></div>
            <div><label class="text-xs text-[var(--muted-foreground)]">Taxa adm. %</label><input type="number" step="0.1" data-input="draft-field" data-field="consFee" value="${escapeHtml(d.consFee)}" class="mt-0.5 w-full h-9 px-2 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" /></div>
            <div><label class="text-xs text-[var(--muted-foreground)]">Dia venc.</label><input type="number" min="1" max="28" data-input="draft-field" data-field="consDueDay" value="${escapeHtml(d.consDueDay)}" class="mt-0.5 w-full h-9 px-2 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" /></div>
            <div><label class="text-xs text-[var(--muted-foreground)]">Já pagas</label><input type="number" min="0" max="360" data-input="draft-field" data-field="paidCount" value="${escapeHtml(d.paidCount)}" placeholder="0" class="mt-0.5 w-full h-9 px-2 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" /></div>
          </div>
          <div id="dynamicCalcPreview" class="text-xs font-medium tabular-nums"></div>`}
      </div>`;
  }

  if (d.expenseType === 'loan') {
    return `
      <div class="p-3.5 rounded-xl bg-[var(--secondary)]/60 border border-[var(--border)] space-y-3">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-semibold">Opções de empréstimo</span>
          <div class="inline-flex rounded-lg bg-[var(--card)] border border-[var(--border)] p-0.5 text-xs">
            <button type="button" data-action="set-loan-mode" data-value="existing" class="px-2 py-1 rounded-md cursor-pointer ${d.loanMode === 'existing' ? 'bg-[var(--primary)] text-[var(--primary-foreground)] font-medium' : 'text-[var(--muted-foreground)]'}">Pagar parcela</button>
            <button type="button" data-action="set-loan-mode" data-value="new" class="px-2 py-1 rounded-md cursor-pointer ${d.loanMode === 'new' ? 'bg-[var(--primary)] text-[var(--primary-foreground)] font-medium' : 'text-[var(--muted-foreground)]'}">Novo contrato</button>
          </div>
        </div>
        ${d.loanMode === 'existing' && existingLoans.length > 0 ? `
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Contrato</label>
            <select data-change="select-existing-loan" class="mt-1 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm">
              ${existingLoans.map(l => `<option value="${l.id}" ${d.selectedLoanId === l.id ? 'selected' : ''}>${escapeHtml(l.title)} • ${money(l.monthlyAmount, { ignorePrivacy: true })}/mês</option>`).join('')}
            </select>
          </div>` : `
          <input type="text" data-input="draft-field" data-field="loanBank" value="${escapeHtml(d.loanBank)}" placeholder="Banco ou instituição"
            class="w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs sm:text-sm" />
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div><label class="text-xs text-[var(--muted-foreground)]">Parcelas</label><input type="number" min="1" max="360" data-input="draft-field" data-field="loanTotalInst" value="${escapeHtml(d.loanTotalInst)}" class="mt-0.5 w-full h-9 px-2 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" /></div>
            <div><label class="text-xs text-[var(--muted-foreground)]">Taxa % a.m.</label><input type="number" step="0.01" data-input="draft-field" data-field="loanRate" value="${escapeHtml(d.loanRate)}" class="mt-0.5 w-full h-9 px-2 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" /></div>
            <div><label class="text-xs text-[var(--muted-foreground)]">Dia venc.</label><input type="number" min="1" max="28" data-input="draft-field" data-field="loanDueDay" value="${escapeHtml(d.loanDueDay)}" class="mt-0.5 w-full h-9 px-2 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" /></div>
            <div><label class="text-xs text-[var(--muted-foreground)]">Já pagas</label><input type="number" min="0" max="360" data-input="draft-field" data-field="paidCount" value="${escapeHtml(d.paidCount)}" placeholder="0" class="mt-0.5 w-full h-9 px-2 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" /></div>
          </div>
          <div id="dynamicCalcPreview" class="text-xs font-medium tabular-nums"></div>`}
      </div>`;
  }

  return `
    <div class="grid grid-cols-2 gap-3">
      <div>
        <label class="text-xs font-medium text-[var(--muted-foreground)]">Forma de pagamento</label>
        <select data-change="draft-field" data-field="method" class="mt-1 w-full h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm">
          ${PAYMENT_METHODS.map(m => `<option value="${m}" ${d.method === m ? 'selected' : ''}>${m}</option>`).join('')}
        </select>
      </div>
      <div>
        <label class="text-xs font-medium text-[var(--muted-foreground)]">Status</label>
        <select data-change="draft-field" data-field="status" class="mt-1 w-full h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm">
          <option value="pago" ${d.status === 'pago' ? 'selected' : ''}>${d.expenseType === 'income' ? 'Recebido' : 'Pago'}</option>
          <option value="pendente" ${d.status === 'pendente' ? 'selected' : ''}>Pendente</option>
        </select>
      </div>
    </div>`;
}

function renderExpenseModal() {
  if (!formDraft) return;
  const d = formDraft;
  const isEdit = !!d.editingId;
  const hideMainAmount = d.expenseType === 'consortium' && d.consMode === 'new';
  const amountLabel =
    d.expenseType === 'card' || d.expenseType === 'other'
      ? (d.amountMode === 'monthly' ? 'Valor da parcela (R$)' : 'Valor total (R$)')
      : d.expenseType === 'loan' && d.loanMode === 'new' ? 'Valor contratado (R$)' : 'Valor (R$)';
  const dateLabelText = (isInstallmentCreation(d) && (parseInt(d.paidCount, 10) || 0) > 0)
    ? 'Data da próx. parcela' : 'Data';

  showModal(`
    <form data-submit="expense-form" class="p-5 sm:p-6 space-y-4">
      <div class="flex items-center justify-between gap-2">
        <div>
          <h2 class="text-base sm:text-lg font-semibold">${isEdit ? 'Editar lançamento' : 'Nova despesa'}</h2>
          <p class="text-xs text-[var(--muted-foreground)]">Salvo na nuvem da família</p>
        </div>
        <button type="button" data-action="close-modal" aria-label="Fechar" class="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--muted-foreground)] hover:bg-[var(--secondary)] cursor-pointer">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>

      <div>
        <label for="expenseTypeSelect" class="text-xs font-semibold text-[var(--foreground)]">Tipo de despesa</label>
        <select id="expenseTypeSelect" data-change="expense-type" ${isEdit ? 'disabled' : ''}
          class="mt-1 w-full h-11 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm font-medium text-[var(--foreground)] focus:outline-none focus:ring-2 focus:ring-[var(--primary)]/40 disabled:opacity-60">
          <option value="expense" ${d.expenseType === 'expense' ? 'selected' : ''}>Despesa avulsa (à vista)</option>
          <option value="card" ${d.expenseType === 'card' ? 'selected' : ''}>Cartão de crédito (parcelado)</option>
          <option value="consortium" ${d.expenseType === 'consortium' ? 'selected' : ''}>Consórcio</option>
          <option value="loan" ${d.expenseType === 'loan' ? 'selected' : ''}>Empréstimo</option>
          <option value="other" ${d.expenseType === 'other' ? 'selected' : ''}>Financiamento / Carnê / Outro parcelado</option>
          <option value="income" ${d.expenseType === 'income' ? 'selected' : ''}>Receita / Entrada</option>
        </select>
      </div>

      ${renderDynamicTypeFields(d)}

      <div class="space-y-3">
        <div>
          <label class="text-xs font-medium text-[var(--muted-foreground)]">Descrição</label>
          <input required type="text" data-input="draft-field" data-field="title" value="${escapeHtml(d.title)}"
            placeholder="Ex.: Supermercado, Financiamento Carro, Consórcio Casa..."
            class="mt-1 w-full h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm text-[var(--foreground)] focus:outline-none focus:ring-2 focus:ring-[var(--primary)]/40" />
        </div>

        <div class="grid ${hideMainAmount ? 'grid-cols-1' : 'grid-cols-2'} gap-3">
          ${hideMainAmount ? '' : `
            <div>
              <label class="text-xs font-medium text-[var(--muted-foreground)]">${amountLabel}</label>
              <input required type="number" step="0.01" min="0.01" data-input="draft-field" data-field="amount" value="${escapeHtml(d.amount)}" placeholder="0,00"
                class="mt-1 w-full h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm font-semibold tabular-nums text-[var(--foreground)]" />
            </div>`}
          <div>
            <label class="text-xs font-medium text-[var(--muted-foreground)]">Categoria</label>
            <select data-change="draft-field" data-field="category" class="mt-1 w-full h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm">
              ${state.categories.map(c => `<option value="${c.id}" ${d.category === c.id ? 'selected' : ''}>${escapeHtml(c.label)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <label id="expenseDateLabel" class="text-xs font-medium text-[var(--muted-foreground)]">${dateLabelText}</label>
            <input required type="date" data-input="draft-field" data-field="date" value="${escapeHtml(d.date)}"
              class="mt-1 w-full h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm tabular-nums" />
          </div>
          <div>
            <label class="text-xs font-medium text-[var(--muted-foreground)]">Horário</label>
            <input required type="time" data-input="draft-field" data-field="time" value="${escapeHtml(d.time)}"
              class="mt-1 w-full h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm tabular-nums" />
          </div>
        </div>

        <div class="space-y-2 pt-1">
          <label class="text-xs font-medium text-[var(--muted-foreground)]">Comprovante / Anexos (máx. 5 MB • fotos comprimidas)</label>
          <div class="grid grid-cols-2 gap-2">
            <button type="button" data-action="trigger-file" ${state.uploadingAtt ? 'disabled' : ''}
              class="h-10 rounded-xl bg-[var(--secondary)] border border-[var(--border)] text-xs sm:text-sm font-medium flex items-center justify-center gap-2 hover:opacity-85 cursor-pointer disabled:opacity-50">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
              ${state.uploadingAtt ? 'Enviando...' : 'Inserir arquivo'}
            </button>
            <button type="button" data-action="trigger-camera" ${state.uploadingAtt ? 'disabled' : ''}
              class="h-10 rounded-xl bg-[var(--secondary)] border border-[var(--border)] text-xs sm:text-sm font-medium flex items-center justify-center gap-2 hover:opacity-85 cursor-pointer disabled:opacity-50">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
              Tirar foto
            </button>
          </div>
          ${d.attachments.length > 0 ? `
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
              ${d.attachments.map(a => `
                <div class="flex items-center gap-2.5 p-2 rounded-xl bg-[var(--background)] border border-[var(--border)]">
                  ${a.previewUrl
                    ? `<img src="${a.previewUrl}" alt="${escapeHtml(a.name)}" class="w-10 h-10 rounded-lg object-cover shrink-0 border border-[var(--border)]" />`
                    : `<div class="w-10 h-10 rounded-lg bg-[var(--secondary)] flex items-center justify-center shrink-0 text-xs font-semibold">DOC</div>`}
                  <div class="min-w-0 flex-1">
                    <div class="text-xs font-medium truncate">${escapeHtml(a.name)}</div>
                    <div class="text-xs text-[var(--muted-foreground)]">${escapeHtml(a.source)} • ${fmtFileSize(a.size)}</div>
                  </div>
                  <button type="button" data-action="remove-att" data-id="${a.id}" class="text-[var(--muted-foreground)] hover:text-[var(--error)] p-1 cursor-pointer">
                    <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                </div>`).join('')}
            </div>` : ''}
        </div>

        <div>
          <label class="text-xs font-medium text-[var(--muted-foreground)]">Observações (opcional)</label>
          <input type="text" data-input="draft-field" data-field="notes" value="${escapeHtml(d.notes)}" placeholder="Detalhes adicionais..."
            class="mt-1 w-full h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm" />
        </div>
      </div>

      <div class="flex gap-2.5 pt-2">
        <button type="button" data-action="close-modal" class="flex-1 h-11 rounded-xl bg-[var(--secondary)] text-sm font-medium cursor-pointer">Cancelar</button>
        <button type="submit" id="submitExpenseBtn" class="flex-1 h-11 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-sm font-semibold hover:opacity-90 cursor-pointer disabled:opacity-60">${isEdit ? 'Salvar alterações' : 'Adicionar'}</button>
      </div>
    </form>`, 'max-w-lg');
  updateDynamicCalcPreview();
}

function serializeAttachmentsForDb(atts) {
  return (atts || []).map(({ id, name, size, type, source, path, addedAt }) => ({
    id, name, size, type, source, path, addedAt
  }));
}

async function handleExpenseSubmit() {
  if (!formDraft || state.busy || state.uploadingAtt) return;
  const d = formDraft;
  const btn = document.getElementById('submitExpenseBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Salvando...'; }
  state.busy = true;

  const ctx = getCtx();
  const [yr, mo] = (d.date || getTodayDate()).split('-').map(Number);
  const paidCount = parseInt(d.paidCount, 10) || 0;
  const parsedAmount = parseFloat(String(d.amount).replace(',', '.'));
  const cleanAtts = serializeAttachmentsForDb(d.attachments);
  let res;

  if (d.editingId) {
    res = await BackendAPI.updateTransaction(d.editingId, {
      title: d.title.trim(), amount: parsedAmount,
      category: d.category, date: d.date, time: d.time, method: d.method, status: d.status,
      notes: d.notes.trim(), attachments: cleanAtts
    });
  } else if (d.expenseType === 'card' || d.expenseType === 'other') {
    res = await BackendAPI.createInstallment(ctx, state.cards, {
      sourceType: d.expenseType, title: d.title, cardId: d.cardId, creditor: d.creditor,
      category: d.category, amountMode: d.amountMode,
      totalAmount: d.amountMode === 'monthly' ? undefined : parsedAmount,
      monthlyAmount: d.amountMode === 'monthly' ? parsedAmount : undefined,
      totalInstallments: d.installments, paidCount, date: d.date, time: d.time,
      notes: d.notes, attachments: cleanAtts
    });
    if (res.ok) { state.selectedYear = yr; state.selectedMonth = mo - 1; state.view = 'extrato'; state.extratoFilter = 'parcelados'; state.instScope = 'mes'; }
  } else if (d.expenseType === 'consortium' && d.consMode === 'new') {
    res = await BackendAPI.createInstallment(ctx, state.cards, {
      sourceType: 'consortium', title: d.title, administrator: d.consAdmin,
      creditValue: parseFloat(String(d.consCredit).replace(',', '.')),
      adminFeePct: parseFloat(String(d.consFee).replace(',', '.')),
      totalInstallments: d.consTotalInst, paidCount, dueDay: d.consDueDay,
      date: d.date, time: d.time, notes: d.notes, attachments: cleanAtts
    });
    if (res.ok) { state.selectedYear = yr; state.selectedMonth = mo - 1; state.view = 'extrato'; state.extratoFilter = 'parcelados'; state.instScope = 'mes'; }
  } else if (d.expenseType === 'loan' && d.loanMode === 'new') {
    res = await BackendAPI.createInstallment(ctx, state.cards, {
      sourceType: 'loan', title: d.title, bank: d.loanBank,
      principal: parsedAmount,
      monthlyRatePct: parseFloat(String(d.loanRate).replace(',', '.')),
      totalInstallments: d.loanTotalInst, paidCount, dueDay: d.loanDueDay,
      date: d.date, time: d.time, notes: d.notes, attachments: cleanAtts
    });
    if (res.ok) { state.selectedYear = yr; state.selectedMonth = mo - 1; state.view = 'extrato'; state.extratoFilter = 'parcelados'; state.instScope = 'mes'; }
  } else {
    res = await BackendAPI.createTransaction(ctx, {
      kind: d.expenseType === 'income' ? 'income' : 'expense',
      title: d.title, amount: parsedAmount,
      category: d.category, date: d.date, time: d.time,
      method: d.expenseType === 'consortium' ? 'Consórcio' : d.expenseType === 'loan' ? 'Empréstimo' : d.method,
      status: d.status, notes: d.notes, attachments: cleanAtts,
      markNextInstallmentId: d.expenseType === 'consortium' ? d.selectedConsId : d.expenseType === 'loan' ? d.selectedLoanId : null
    });
    if (res.ok) { state.selectedYear = yr; state.selectedMonth = mo - 1; state.view = 'extrato'; state.extratoFilter = 'todos'; state.instScope = 'mes'; }
  }

  state.busy = false;
  if (!res.ok) {
    if (btn) { btn.disabled = false; btn.textContent = d.editingId ? 'Salvar alterações' : 'Adicionar'; }
    return showToast(res.error, 'warning');
  }
  formDraft = null;
  closeModal();
  await syncHouseholdData();
  showToast(d.editingId ? 'Alterações salvas!' : 'Lançamento salvo!', 'success');
}

// =============================================================================
// CÂMERA & UPLOAD PARA STORAGE PRIVADO (COM COMPRESSÃO)
// =============================================================================
function openCameraModal() {
  showModal(`
    <div class="p-4 sm:p-5 space-y-4">
      <div class="flex items-center justify-between">
        <div>
          <h2 class="text-base font-semibold">Tirar foto do comprovante</h2>
          <p class="text-xs text-[var(--muted-foreground)]" id="camStatus">Abrindo câmera...</p>
        </div>
        <button type="button" data-action="back-to-form" aria-label="Voltar" class="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-[var(--secondary)] cursor-pointer">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div id="camContainer" class="relative w-full aspect-[4/3] bg-black rounded-2xl overflow-hidden flex items-center justify-center">
        <video id="camVideo" autoplay playsinline muted class="w-full h-full object-cover"></video>
        <div class="pointer-events-none absolute inset-6 border-2 border-white/40 rounded-xl"></div>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <button type="button" data-action="fallback-camera" class="h-10 px-3 rounded-xl bg-[var(--secondary)] text-xs font-medium cursor-pointer">Usar câmera do aparelho</button>
        <button type="button" id="shutterBtn" data-action="capture-frame" class="h-10 px-5 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">Capturar</button>
      </div>
    </div>`, 'max-w-lg');
  startCameraStream();
}

async function startCameraStream() {
  stopCameraStream();
  const status = document.getElementById('camStatus');
  const video = document.getElementById('camVideo');
  const container = document.getElementById('camContainer');
  const shutter = document.getElementById('shutterBtn');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    activeCameraStream = stream;
    if (video) video.srcObject = stream;
    if (status) status.textContent = 'Enquadre o cupom e toque em Capturar';
  } catch {
    if (status) status.textContent = 'Câmera não disponível aqui.';
    if (shutter) shutter.disabled = true;
    if (container) container.innerHTML = `<div class="p-6 text-center text-white/85 space-y-2"><div class="text-sm font-medium">Sem acesso direto à câmera</div><p class="text-xs opacity-75">Toque em <strong>Usar câmera do aparelho</strong> abaixo para tirar a foto.</p></div>`;
  }
}

function stopCameraStream() {
  if (activeCameraStream) {
    activeCameraStream.getTracks().forEach(t => t.stop());
    activeCameraStream = null;
  }
}

async function uploadSelectedFile(file, sourceLabel) {
  if (!file) return;
  if (!file.type?.startsWith('image/') && file.size > MAX_FILE_BYTES) {
    return showToast('O arquivo precisa ter no máximo 5 MB.', 'warning');
  }
  const hid = getCtx().householdId;
  if (!hid) return;
  state.uploadingAtt = true;
  renderExpenseModal();

  const res = await BackendAPI.uploadAttachment(hid, file, sourceLabel);
  state.uploadingAtt = false;
  if (!res.ok) {
    renderExpenseModal();
    return showToast(res.error || 'Falha ao enviar comprovante.', 'warning');
  }

  let previewUrl = null;
  if (res.data.type && res.data.type.startsWith('image/')) {
    previewUrl = await BackendAPI.getAttachmentSignedUrl(res.data.path);
  }
  if (!formDraft) formDraft = createEmptyDraft('expense');
  formDraft.attachments.push({ ...res.data, previewUrl });
  if (!formDraft.title) formDraft.title = res.data.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  renderExpenseModal();
  showToast(`${sourceLabel} salvo na nuvem (${fmtFileSize(res.data.size)})!`, 'success');
}

// =============================================================================
// VISUALIZADOR DE ANEXO (URL ASSINADA TEMPORÁRIA)
// =============================================================================
async function openAttachmentViewer(kind, id, idx) {
  const parent = kind === 'tx' ? state.transactions.find(x => x.id === id) : state.installments.find(x => x.id === id);
  const att = parent && parent.attachments && parent.attachments[idx];
  if (!att) return;

  showModal(`
    <div class="p-4 sm:p-5 space-y-4">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h2 class="text-sm sm:text-base font-semibold truncate">${escapeHtml(att.name)}</h2>
          <p class="text-xs text-[var(--muted-foreground)]">${escapeHtml(parent.title)} • ${escapeHtml(att.source || 'Anexo')} • ${fmtFileSize(att.size)} • ${escapeHtml(att.addedAt || '')}</p>
        </div>
        <button type="button" data-action="close-modal" class="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-[var(--secondary)] cursor-pointer shrink-0">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div id="attViewerBody" class="rounded-xl border border-[var(--border)] bg-[var(--background)] p-8 text-center text-xs text-[var(--muted-foreground)]">
        Carregando link seguro...
      </div>
      <div class="flex justify-end"><button type="button" data-action="close-modal" class="h-9 px-4 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-medium cursor-pointer">Fechar</button></div>
    </div>`, 'max-w-xl');

  const signedUrl = att.path ? await BackendAPI.getAttachmentSignedUrl(att.path, 300) : att.url;
  const body = document.getElementById('attViewerBody');
  if (!body) return;
  if (!signedUrl) {
    body.innerHTML = `<div class="text-sm font-medium text-[var(--foreground)]">Não foi possível abrir o arquivo agora.</div><p class="mt-1">Verifique sua conexão e tente novamente.</p>`;
    return;
  }
  if (att.type && att.type.startsWith('image/')) {
    body.className = 'rounded-xl overflow-hidden border border-[var(--border)] bg-[var(--background)] flex items-center justify-center max-h-[65vh]';
    body.innerHTML = `<img src="${signedUrl}" alt="${escapeHtml(att.name)}" class="max-h-[65vh] w-auto object-contain" />`;
  } else {
    body.innerHTML = `
      <div class="space-y-3">
        <div class="text-sm font-medium text-[var(--foreground)]">${escapeHtml(att.name)}</div>
        <a href="${signedUrl}" target="_blank" rel="noopener noreferrer"
          class="inline-flex h-10 px-4 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] items-center text-xs font-semibold">Abrir / baixar arquivo</a>
      </div>`;
  }
}

// =============================================================================
// LANCE, AMORTIZAÇÃO E HISTÓRICO DE PARCELAS
// =============================================================================
function openLanceModal(itemId) {
  const c = state.installments.find(x => x.id === itemId);
  if (!c) return;
  showModal(`
    <form data-submit="lance-form" data-id="${c.id}" class="p-5 sm:p-6 space-y-4">
      <div class="flex items-center justify-between">
        <div><h2 class="text-base font-semibold">Simular lance — ${escapeHtml(c.title)}</h2><p class="text-xs text-[var(--muted-foreground)]">Carta de ${money(c.creditValue || 0)}</p></div>
        <button type="button" data-action="close-modal" class="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-[var(--secondary)] cursor-pointer"><svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
      </div>
      <div>
        <label class="text-xs text-[var(--muted-foreground)]">Percentual: <strong id="lancePctOut" class="text-[var(--foreground)] tabular-nums">20%</strong></label>
        <input id="lanceRange" data-input="lance-range" data-id="${c.id}" type="range" min="5" max="60" value="20" class="w-full mt-2" />
      </div>
      <select id="lanceType" class="w-full h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm">
        <option value="Lance livre">Lance livre (recursos próprios)</option>
        <option value="Lance embutido">Lance embutido (desconta da carta)</option>
      </select>
      <div id="lanceResult" class="rounded-xl bg-[var(--secondary)]/60 border border-[var(--border)] p-3.5 text-xs space-y-1.5 tabular-nums"></div>
      <div class="flex gap-2">
        <button type="button" data-action="close-modal" class="flex-1 h-10 rounded-xl bg-[var(--secondary)] text-sm font-medium cursor-pointer">Cancelar</button>
        <button type="submit" class="flex-1 h-10 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-sm font-semibold cursor-pointer">Registrar lance</button>
      </div>
    </form>`, 'max-w-md');
  updateLanceCalc(c.id, 20);
}

function updateLanceCalc(itemId, pctVal) {
  const c = state.installments.find(x => x.id === itemId);
  if (!c) return;
  const pct = Number(pctVal);
  const amt = (c.creditValue || 0) * (pct / 100);
  const rem = c.totalInstallments - (c.paidIndices || []).length;
  const newParcel = rem > 0 ? Math.max(0, rem * c.monthlyAmount - amt) / rem : 0;
  const out = document.getElementById('lancePctOut');
  const res = document.getElementById('lanceResult');
  if (out) out.textContent = `${pct}%`;
  if (res) res.innerHTML = `
    <div class="flex justify-between"><span class="text-[var(--muted-foreground)]">Valor do lance</span><strong>${money(amt)}</strong></div>
    <div class="flex justify-between"><span class="text-[var(--muted-foreground)]">Nova parcela estimada</span><strong>${money(newParcel)}</strong></div>
    <div class="flex justify-between"><span class="text-[var(--muted-foreground)]">Abatimento no prazo</span><strong>~${c.monthlyAmount > 0 ? Math.floor(amt / c.monthlyAmount) : 0} parcelas</strong></div>`;
}

function openAmortizeModal(itemId) {
  const l = state.installments.find(x => x.id === itemId);
  if (!l) return;
  const bal = getLoanRemainingBalance(l);
  const def = Math.min(1000, Math.floor(bal));
  showModal(`
    <form data-submit="amortize-form" data-id="${l.id}" class="p-5 sm:p-6 space-y-4">
      <div class="flex items-center justify-between">
        <div><h2 class="text-base font-semibold">Amortização extra</h2><p class="text-xs text-[var(--muted-foreground)]">${escapeHtml(l.title)} • Saldo ${money(bal)}</p></div>
        <button type="button" data-action="close-modal" class="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-[var(--secondary)] cursor-pointer"><svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
      </div>
      <div>
        <label class="text-xs text-[var(--muted-foreground)]">Valor para abater (R$)</label>
        <input required id="amortVal" data-input="amort-val" data-id="${l.id}" type="number" step="0.01" min="50" max="${Math.max(50, Math.floor(bal))}" value="${def}"
          class="mt-1 w-full h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm font-semibold tabular-nums" />
      </div>
      <div id="amortPreview" class="rounded-xl bg-[var(--secondary)]/60 border border-[var(--border)] p-3.5 text-xs space-y-1.5 tabular-nums"></div>
      <div class="flex gap-2">
        <button type="button" data-action="close-modal" class="flex-1 h-10 rounded-xl bg-[var(--secondary)] text-sm font-medium cursor-pointer">Cancelar</button>
        <button type="submit" class="flex-1 h-10 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-sm font-semibold cursor-pointer">Aplicar</button>
      </div>
    </form>`, 'max-w-md');
  updateAmortPreview(l.id, def);
}

function updateAmortPreview(itemId, valRaw) {
  const l = state.installments.find(x => x.id === itemId);
  const box = document.getElementById('amortPreview');
  if (!l || !box) return;
  const amt = Math.max(0, parseFloat(valRaw) || 0);
  const newBal = Math.max(0, getLoanRemainingBalance(l) - amt);
  const rem = l.totalInstallments - (l.paidIndices || []).length;
  const newPmt = rem > 0 ? calcPricePMT(newBal, l.monthlyRatePct || 0, rem) : 0;
  box.innerHTML = `
    <div class="flex justify-between"><span class="text-[var(--muted-foreground)]">Novo saldo devedor</span><strong>${money(newBal)}</strong></div>
    <div class="flex justify-between"><span class="text-[var(--muted-foreground)]">Nova parcela</span><strong>${money(newPmt)}</strong></div>
    <div class="flex justify-between"><span class="text-[var(--muted-foreground)]">Redução mensal</span><strong class="text-[var(--success)]">${money(Math.max(0, l.monthlyAmount - newPmt))}</strong></div>`;
}

function getHistoryBaseSchedule(item) {
  if (historyDraft && historyDraft.alignSchedule) {
    const firstUnpaid = Array.from({ length: item.totalInstallments }, (_, i) => i).find(i => !historyDraft.paidSet.has(i));
    const offset = firstUnpaid === undefined ? -(item.totalInstallments - 1) : -firstUnpaid;
    return addMonths(state.selectedYear, state.selectedMonth, offset);
  }
  return { year: item.startYear, month: item.startMonth };
}

function buildHistorySummaryHtml(item) {
  const paidCount = historyDraft.paidSet.size;
  const total = item.totalInstallments;
  const rem = Math.max(0, total - paidCount);
  const pct = Math.min(100, Math.round((paidCount / total) * 100));
  let remBalance = 0;
  if (rem > 0) {
    if (item.sourceType === 'loan') {
      const i = (item.monthlyRatePct || 0) / 100;
      remBalance = i <= 0 ? item.monthlyAmount * rem : item.monthlyAmount * (1 - Math.pow(1 + i, -rem)) / i;
    } else remBalance = rem * item.monthlyAmount;
  }
  const base = getHistoryBaseSchedule(item);
  const firstUnpaid = Array.from({ length: total }, (_, idx) => idx).find(idx => !historyDraft.paidSet.has(idx));
  const nextInfo = firstUnpaid === undefined
    ? 'Todas as parcelas marcadas como pagas!'
    : (() => {
        const nm = addMonths(base.year, base.month, firstUnpaid);
        return `Próx. em aberto: #${firstUnpaid + 1}/${total} (${MONTHS_SHORT[nm.month]}/${nm.year})`;
      })();
  return `
    <div class="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
      <span class="font-semibold text-[var(--foreground)]">${paidCount}/${total} pagas (${pct}%)</span>
      <span class="text-[var(--muted-foreground)]">Restam ${rem} • Saldo ${money(remBalance)}</span>
    </div>
    <div class="h-1.5 w-full rounded-full bg-[var(--background)] overflow-hidden mt-2">
      <div class="h-full rounded-full bg-[var(--success)] transition-all duration-200" style="width:${pct}%"></div>
    </div>
    <div class="text-xs text-[var(--muted-foreground)] mt-1.5 tabular-nums">${nextInfo}</div>`;
}

function buildHistoryGridHtml(item) {
  const base = getHistoryBaseSchedule(item);
  let html = '<div class="grid grid-cols-4 sm:grid-cols-6 gap-1.5 max-h-56 overflow-y-auto pr-0.5">';
  for (let i = 0; i < item.totalInstallments; i++) {
    const isPaid = historyDraft.paidSet.has(i);
    const m = addMonths(base.year, base.month, i);
    const cls = isPaid
      ? 'bg-[var(--success)]/15 border-[var(--success)]/40 text-[var(--success)] font-semibold'
      : 'bg-[var(--background)] border-[var(--border)] text-[var(--foreground)] hover:bg-[var(--secondary)]';
    html += `
      <button type="button" data-action="toggle-hist-tile" data-idx="${i}"
        class="rounded-lg border px-1.5 py-2 text-center cursor-pointer transition tabular-nums ${cls}">
        <div class="text-xs font-semibold leading-tight">#${i + 1}</div>
        <div class="text-xs opacity-80 leading-tight mt-0.5">${MONTHS_SHORT[m.month]}/${String(m.year).slice(-2)}</div>
      </button>`;
  }
  return html + '</div>';
}

function refreshHistoryModalBody() {
  if (!historyDraft) return;
  const item = state.installments.find(x => x.id === historyDraft.itemId);
  if (!item) return;
  const summary = document.getElementById('histSummary');
  const gridWrap = document.getElementById('histGridWrap');
  const applyBtn = document.getElementById('histApplyBtn');
  const rangeEl = document.getElementById('histPaidCountRange');
  const count = historyDraft.paidSet.size;
  if (summary) summary.innerHTML = buildHistorySummaryHtml(item);
  if (gridWrap) gridWrap.innerHTML = buildHistoryGridHtml(item);
  if (applyBtn) applyBtn.textContent = `Marcar 1 até ${count}`;
  if (rangeEl) rangeEl.value = String(count);
}

function openInstallmentHistoryModal(itemId) {
  const item = state.installments.find(x => x.id === itemId);
  if (!item) return;
  historyDraft = { itemId: item.id, paidSet: new Set(item.paidIndices || []), alignSchedule: false };
  const meta = INSTALLMENT_TYPES[item.sourceType] || INSTALLMENT_TYPES.other;
  const paidCount = historyDraft.paidSet.size;
  showModal(`
    <div class="p-5 sm:p-6 space-y-4">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <h2 class="text-base sm:text-lg font-semibold">Parcelas já pagas</h2>
          <p class="text-xs text-[var(--muted-foreground)] truncate">${escapeHtml(item.title)} • ${meta.label}</p>
        </div>
        <button type="button" data-action="close-modal" aria-label="Fechar" class="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-[var(--secondary)] cursor-pointer shrink-0">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div class="space-y-3 rounded-xl bg-[var(--secondary)]/60 border border-[var(--border)] p-3.5">
        <label for="histPaidCountInput" class="block text-xs font-medium">Quantas parcelas já foram pagas? (0 a ${item.totalInstallments})</label>
        <div class="flex flex-wrap items-center gap-2">
          <input id="histPaidCountInput" data-input="hist-count" type="number" min="0" max="${item.totalInstallments}" value="${paidCount}"
            class="w-20 h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-sm font-semibold tabular-nums" />
          <button type="button" id="histApplyBtn" data-action="apply-hist-count"
            class="h-9 px-3 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-medium cursor-pointer">Marcar 1 até ${paidCount}</button>
          <button type="button" data-action="set-hist-preset" data-value="0" class="h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs font-medium cursor-pointer">Zerar</button>
          <button type="button" data-action="set-hist-preset" data-value="${item.totalInstallments}" class="h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs font-medium cursor-pointer">Todas</button>
        </div>
        <input id="histPaidCountRange" data-input="hist-range" type="range" min="0" max="${item.totalInstallments}" value="${paidCount}" class="w-full" />
        <label class="flex items-start gap-2 text-xs text-[var(--muted-foreground)] cursor-pointer select-none">
          <input type="checkbox" id="histAlignCheck" data-change="hist-align" class="mt-0.5 accent-[var(--primary)]" />
          <span>Ajustar cronograma para a próxima em aberto cair em ${MONTHS_SHORT[state.selectedMonth]}/${state.selectedYear}</span>
        </label>
      </div>
      <div id="histSummary" class="rounded-xl border border-[var(--border)] bg-[var(--secondary)]/30 p-3">${buildHistorySummaryHtml(item)}</div>
      <div class="space-y-2">
        <p class="text-xs text-[var(--muted-foreground)]">Toque em qualquer parcela abaixo para alternar individualmente.</p>
        <div id="histGridWrap">${buildHistoryGridHtml(item)}</div>
      </div>
      <div class="flex gap-2.5 pt-1">
        <button type="button" data-action="close-modal" class="flex-1 h-10 rounded-xl bg-[var(--secondary)] text-sm font-medium cursor-pointer">Cancelar</button>
        <button type="button" data-action="save-inst-history" class="flex-1 h-10 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-sm font-semibold cursor-pointer">Salvar parcelas</button>
      </div>
    </div>`, 'max-w-lg');
}

// =============================================================================
// CONFIGURAÇÕES (8 MÓDULOS COMPLETOS)
// =============================================================================
const SETTINGS_MENU_GROUPS = [
  {
    title: 'Família',
    items: [
      { id: 'family', label: 'Família e convites', desc: 'Ver membros, gerar link de convite e gerenciar acesso', icon: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>' }
    ]
  },
  {
    title: 'Organização',
    items: [
      { id: 'cards', label: 'Gerenciar cartões de crédito', desc: 'Adicionar, editar ou remover cartões, limite, fechamento e vencimento', icon: '<rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/>' },
      { id: 'categories', label: 'Categorias personalizadas', desc: 'Criar novas categorias, renomear ou escolher cores', icon: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/>' }
    ]
  },
  {
    title: 'Preferências da família',
    items: [
      { id: 'month-currency', label: 'Preferências do mês e moeda', desc: 'Dia de início do mês financeiro e exibir ou ocultar centavos', icon: '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>' },
      { id: 'reminders', label: 'Lembretes e vencimentos', desc: 'Definir quantos dias antes destacar contas vencendo em breve', icon: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>' }
    ]
  },
  {
    title: 'Este aparelho',
    items: [
      { id: 'privacy', label: 'Privacidade e PIN', desc: 'Modo discreto (R$ ••••) e trava opcional por PIN de 4 números', icon: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>' },
      { id: 'appearance', label: 'Aparência', desc: 'Alternar entre tema claro, escuro ou automático', icon: '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/>' }
    ]
  },
  {
    title: 'Dados',
    items: [
      { id: 'data', label: 'Dados e backup', desc: 'Exportar ou importar backup em JSON e baixar extrato CSV', icon: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/>' }
    ]
  }
];

function settingsHeader(title, subtitle, showBack = false) {
  return `
    <div class="flex items-start justify-between gap-3">
      <div class="flex items-center gap-2.5 min-w-0">
        ${showBack ? `
          <button type="button" data-action="settings-back" aria-label="Voltar"
            class="w-8 h-8 rounded-lg bg-[var(--secondary)] flex items-center justify-center text-[var(--foreground)] hover:opacity-80 cursor-pointer shrink-0">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
          </button>` : `
          <div class="w-9 h-9 rounded-xl bg-[var(--secondary)] flex items-center justify-center text-[var(--foreground)] shrink-0">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="21" y1="4" x2="14" y2="4"/><line x1="10" y1="4" x2="3" y2="4"/>
              <line x1="21" y1="12" x2="12" y2="12"/><line x1="8" y1="12" x2="3" y2="12"/>
              <line x1="21" y1="20" x2="16" y2="20"/><line x1="12" y1="20" x2="3" y2="20"/>
              <line x1="14" y1="2" x2="14" y2="6"/><line x1="8" y1="10" x2="8" y2="14"/><line x1="16" y1="18" x2="16" y2="22"/>
            </svg>
          </div>`}
        <div class="min-w-0">
          <h2 class="text-base sm:text-lg font-semibold leading-tight">${escapeHtml(title)}</h2>
          <p class="text-xs text-[var(--muted-foreground)] leading-snug">${escapeHtml(subtitle)}</p>
        </div>
      </div>
      <button type="button" data-action="close-modal" aria-label="Fechar" class="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--muted-foreground)] hover:bg-[var(--secondary)] cursor-pointer shrink-0">
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>`;
}

function getSettingsItemStatus(id) {
  const hp = getHouseholdPrefs();
  if (id === 'family') return `${state.members.length} ${state.members.length === 1 ? 'pessoa' : 'pessoas'}`;
  if (id === 'cards') return state.cards.length ? `${state.cards.length} ativo${state.cards.length === 1 ? '' : 's'}` : 'Nenhum';
  if (id === 'categories') return `${state.categories.length} itens`;
  if (id === 'month-currency') return `Dia ${hp.cycleStartDay}`;
  if (id === 'reminders') return hp.remindersEnabled ? `${hp.reminderDays}d antes` : 'Desligado';
  if (id === 'privacy') return state.devicePrefs.pinEnabled ? 'PIN ativo' : state.devicePrefs.privacyMode ? 'Discreto' : 'Normal';
  if (id === 'appearance') return state.devicePrefs.theme === 'light' ? 'Claro' : state.devicePrefs.theme === 'dark' ? 'Escuro' : 'Auto';
  if (id === 'data') return `${state.transactions.length + state.installments.length} reg.`;
  return '';
}

function openSettingsModal(panel = 'menu') {
  state.settingsPanel = panel;
  if (panel === 'family') return renderSettingsFamily();
  if (panel === 'cards') return renderSettingsCards();
  if (panel === 'categories') return renderSettingsCategories();
  if (panel === 'month-currency') return renderSettingsMonthCurrency();
  if (panel === 'reminders') return renderSettingsReminders();
  if (panel === 'privacy') return renderSettingsPrivacy();
  if (panel === 'appearance') return renderSettingsAppearance();
  if (panel === 'data') return renderSettingsData();

  const groupsHtml = SETTINGS_MENU_GROUPS.map(group => `
    <div class="space-y-1.5">
      <div class="px-1 text-xs font-medium text-[var(--muted-foreground)]">${escapeHtml(group.title)}</div>
      <div class="rounded-xl border border-[var(--border)] bg-[var(--background)] divide-y divide-[var(--border)] overflow-hidden">
        ${group.items.map(item => `
          <button type="button" data-action="open-settings-panel" data-panel="${item.id}"
            class="w-full px-3.5 py-3 flex items-start gap-3 text-left hover:bg-[var(--secondary)]/50 transition cursor-pointer">
            <div class="w-8 h-8 rounded-lg bg-[var(--secondary)] flex items-center justify-center shrink-0 mt-0.5">
              <svg class="w-4 h-4 text-[var(--muted-foreground)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${item.icon}</svg>
            </div>
            <div class="flex-1 min-w-0 space-y-0.5">
              <div class="flex items-start justify-between gap-2">
                <span class="text-sm font-medium text-[var(--foreground)] leading-tight">${escapeHtml(item.label)}</span>
                <span class="px-2 py-0.5 rounded-full bg-[var(--secondary)] text-xs text-[var(--muted-foreground)] shrink-0 tabular-nums">${escapeHtml(getSettingsItemStatus(item.id))}</span>
              </div>
              <p class="text-xs text-[var(--muted-foreground)] leading-snug">${escapeHtml(item.desc)}</p>
            </div>
          </button>`).join('')}
      </div>
    </div>`).join('');

  showModal(`
    <div class="p-5 sm:p-6 space-y-4">
      ${settingsHeader('Configurações', `${state.household?.name || 'Despesas Pessoais'} • ${getCtx().displayName}`)}
      <div class="space-y-3.5 max-h-[62vh] overflow-y-auto pr-0.5">${groupsHtml}</div>
      <div class="flex justify-end pt-1">
        <button type="button" data-action="close-modal" class="h-10 px-5 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">Fechar</button>
      </div>
    </div>`, 'max-w-md');
}

function renderSettingsFamily() {
  const isOwner = state.membership?.role === 'owner';
  const myUid = getCtx().userId;
  const inv = state.activeInvite;
  const invLink = inv ? getInviteLink(inv.code) : '';

  showModal(`
    <div class="p-5 sm:p-6 space-y-4">
      ${settingsHeader('Família e convites', 'Compartilhe o mesmo espaço com segurança', true)}

      <form data-submit="household-name-form" class="flex gap-2">
        <input id="householdNameInput" type="text" required value="${escapeHtml(state.household?.name || 'Nossa Casa')}"
          class="flex-1 h-10 px-3 rounded-xl bg-[var(--background)] border border-[var(--border)] text-sm" />
        <button type="submit" class="h-10 px-4 rounded-xl bg-[var(--secondary)] text-xs font-semibold cursor-pointer">Salvar nome</button>
      </form>

      <div class="space-y-1.5">
        <div class="text-xs font-medium text-[var(--muted-foreground)]">Membros (${state.members.length})</div>
        <div class="rounded-xl border border-[var(--border)] bg-[var(--background)] divide-y divide-[var(--border)]">
          ${state.members.map(m => `
            <div class="px-3.5 py-2.5 flex items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="text-sm font-medium flex items-center gap-2 flex-wrap">
                  <span class="truncate">${escapeHtml(m.displayName)}</span>
                  <span class="px-1.5 py-0.5 rounded text-xs bg-[var(--secondary)] text-[var(--muted-foreground)]">${m.role === 'owner' ? 'Administrador' : 'Membro'}</span>
                </div>
                <div class="text-xs text-[var(--muted-foreground)] truncate">${escapeHtml(m.email)}</div>
              </div>
              ${isOwner && m.userId !== myUid ? `
                <button type="button" data-action="remove-member" data-id="${m.userId}" class="text-xs font-medium text-[var(--error)] hover:underline cursor-pointer shrink-0">Remover</button>` : ''}
            </div>`).join('')}
        </div>
      </div>

      <div class="rounded-xl bg-[var(--secondary)]/60 border border-[var(--border)] p-4 space-y-3">
        <div>
          <div class="text-xs font-semibold">Convite para outra pessoa</div>
          <p class="text-xs text-[var(--muted-foreground)] mt-0.5">O código vale por 48 horas. Quem não tiver o código não consegue entrar.</p>
        </div>
        ${inv ? `
          <div class="rounded-xl bg-[var(--card)] border border-[var(--border)] p-3 text-center space-y-1">
            <div class="text-base font-mono font-bold tracking-wider">${escapeHtml(inv.code)}</div>
            <div class="text-xs text-[var(--muted-foreground)]">Expira em ${new Date(inv.expiresAt).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</div>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <button type="button" data-action="copy-invite-link" data-link="${escapeHtml(invLink)}"
              class="h-10 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">Copiar link WhatsApp</button>
            <button type="button" data-action="revoke-invite"
              class="h-10 rounded-xl bg-[var(--card)] border border-[var(--border)] text-xs font-medium text-[var(--error)] cursor-pointer">Revogar</button>
          </div>
          <button type="button" data-action="generate-invite" class="w-full text-xs text-[var(--link)] hover:underline cursor-pointer">Gerar novo código</button>
        ` : `
          <button type="button" data-action="generate-invite"
            class="w-full h-10 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">Gerar código de convite</button>`}
      </div>

      <div class="pt-1 flex items-center justify-between gap-2 border-t border-[var(--border)]">
        <button type="button" data-action="sign-out" class="h-10 px-4 rounded-xl border border-[var(--error)]/40 text-[var(--error)] text-xs font-semibold cursor-pointer">Sair da conta</button>
        <button type="button" data-action="settings-back" class="h-10 px-5 rounded-xl bg-[var(--secondary)] text-xs font-semibold cursor-pointer">Voltar</button>
      </div>
    </div>`, 'max-w-md');
}

function renderSettingsCards() {
  const editing = state.editingCardId ? state.cards.find(c => c.id === state.editingCardId) : null;
  showModal(`
    <div class="p-5 sm:p-6 space-y-4">
      ${settingsHeader('Cartões de crédito', 'Adicione, edite ou remova seus cartões', true)}

      <div class="space-y-2 max-h-48 overflow-y-auto pr-0.5">
        ${state.cards.length === 0 ? `<div class="rounded-xl border border-dashed border-[var(--border)] p-5 text-center text-xs text-[var(--muted-foreground)]">Nenhum cartão cadastrado ainda. Adicione o primeiro abaixo.</div>` : ''}
        ${state.cards.map(c => {
          const linked = state.installments.filter(it => it.sourceType === 'card' && it.cardId === c.id).length;
          return `
            <div class="rounded-xl border border-[var(--border)] bg-[var(--background)] px-3.5 py-2.5 flex items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="text-sm font-medium truncate">${escapeHtml(c.name)} <span class="text-xs text-[var(--muted-foreground)] font-mono">•••• ${escapeHtml(c.last4)}</span></div>
                <div class="text-xs text-[var(--muted-foreground)] tabular-nums">Limite ${money(c.limit)} • Fecha dia ${c.closingDay || 5} • Vence dia ${c.dueDay}${linked ? ` • ${linked} compra(s)` : ''}</div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" data-action="edit-card" data-id="${c.id}" aria-label="Editar cartão" class="p-1.5 rounded-lg text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[var(--secondary)] cursor-pointer">
                  <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                </button>
                <button type="button" data-action="delete-card" data-id="${c.id}" aria-label="Remover cartão" class="p-1.5 rounded-lg text-[var(--muted-foreground)] hover:text-[var(--error)] hover:bg-[var(--secondary)] cursor-pointer">
                  <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
                </button>
              </div>
            </div>`;
        }).join('')}
      </div>

      <form data-submit="card-form" class="p-3.5 rounded-xl bg-[var(--secondary)]/60 border border-[var(--border)] space-y-3">
        <div class="text-xs font-semibold">${editing ? `Editando: ${escapeHtml(editing.name)}` : 'Adicionar novo cartão'}</div>
        <div class="grid grid-cols-3 gap-2">
          <div class="col-span-2">
            <label class="text-xs text-[var(--muted-foreground)]">Nome</label>
            <input required id="cardNameInput" type="text" value="${escapeHtml(editing ? editing.name : '')}" placeholder="Ex.: Nubank, Inter"
              class="mt-0.5 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-sm" />
          </div>
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Final (4 díg.)</label>
            <input id="cardLast4Input" type="text" maxlength="4" value="${escapeHtml(editing ? editing.last4 : '')}" placeholder="1234"
              class="mt-0.5 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-sm font-mono tabular-nums" />
          </div>
        </div>
        <div class="grid grid-cols-3 gap-2">
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Limite (R$)</label>
            <input required id="cardLimitInput" type="number" step="0.01" min="0" value="${editing ? editing.limit : ''}" placeholder="5000"
              class="mt-0.5 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" />
          </div>
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Dia fech.</label>
            <input required id="cardCloseInput" type="number" min="1" max="28" value="${editing ? (editing.closingDay || 5) : 5}"
              class="mt-0.5 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" />
          </div>
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Dia venc.</label>
            <input required id="cardDueInput" type="number" min="1" max="28" value="${editing ? editing.dueDay : 12}"
              class="mt-0.5 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs tabular-nums" />
          </div>
        </div>
        <div class="flex gap-2">
          ${editing ? `<button type="button" data-action="cancel-edit-card" class="h-9 px-3 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs font-medium cursor-pointer">Cancelar</button>` : ''}
          <button type="submit" class="flex-1 h-9 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">${editing ? 'Salvar cartão' : 'Adicionar cartão'}</button>
        </div>
      </form>
    </div>`, 'max-w-md');
}

function renderSettingsCategories() {
  const editing = state.editingCatId ? state.categories.find(c => c.id === state.editingCatId) : null;
  const selectedColor = editing ? editing.color : 'var(--chart-1)';
  showModal(`
    <div class="p-5 sm:p-6 space-y-4">
      ${settingsHeader('Categorias personalizadas', 'Crie, renomeie e defina cores', true)}

      <div class="rounded-xl border border-[var(--border)] bg-[var(--background)] divide-y divide-[var(--border)] max-h-52 overflow-y-auto">
        ${state.categories.map(c => `
          <div class="px-3.5 py-2.5 flex items-center justify-between gap-2">
            <div class="flex items-center gap-2.5 min-w-0">
              <span class="w-3 h-3 rounded-full shrink-0" style="background:${c.color}"></span>
              <span class="text-sm font-medium truncate">${escapeHtml(c.label)}</span>
              ${c.system ? `<span class="text-xs px-1.5 py-0.5 rounded bg-[var(--secondary)] text-[var(--muted-foreground)] shrink-0">Padrão</span>` : ''}
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button type="button" data-action="edit-cat" data-id="${c.id}" aria-label="Editar categoria" class="p-1.5 rounded-lg text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[var(--secondary)] cursor-pointer">
                <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
              </button>
              ${c.system ? '' : `
                <button type="button" data-action="delete-cat" data-id="${c.id}" aria-label="Excluir categoria" class="p-1.5 rounded-lg text-[var(--muted-foreground)] hover:text-[var(--error)] hover:bg-[var(--secondary)] cursor-pointer">
                  <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
                </button>`}
            </div>
          </div>`).join('')}
      </div>

      <form data-submit="cat-form" class="p-3.5 rounded-xl bg-[var(--secondary)]/60 border border-[var(--border)] space-y-3">
        <div class="text-xs font-semibold">${editing ? `Editando: ${escapeHtml(editing.label)}` : 'Nova categoria'}</div>
        <div class="grid grid-cols-3 gap-2">
          <div class="col-span-2">
            <label class="text-xs text-[var(--muted-foreground)]">Nome</label>
            <input required id="catLabelInput" type="text" value="${escapeHtml(editing ? editing.label : '')}" placeholder="Ex.: Pet, Impostos, Viagem"
              class="mt-0.5 w-full h-9 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] text-sm" />
          </div>
          <div>
            <label class="text-xs text-[var(--muted-foreground)]">Cor</label>
            <select id="catColorSelect" class="mt-0.5 w-full h-9 px-2 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs">
              ${CATEGORY_COLORS.map(co => `<option value="${co.value}" ${selectedColor === co.value ? 'selected' : ''}>${co.label}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="flex gap-2">
          ${editing ? `<button type="button" data-action="cancel-edit-cat" class="h-9 px-3 rounded-lg bg-[var(--card)] border border-[var(--border)] text-xs font-medium cursor-pointer">Cancelar</button>` : ''}
          <button type="submit" class="flex-1 h-9 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">${editing ? 'Salvar categoria' : 'Criar categoria'}</button>
        </div>
      </form>
    </div>`, 'max-w-md');
}

function renderSettingsMonthCurrency() {
  const hp = getHouseholdPrefs();
  const cycle = getFinancialCycle(state.selectedYear, state.selectedMonth, hp.cycleStartDay);
  showModal(`
    <div class="p-5 sm:p-6 space-y-4">
      ${settingsHeader('Mês e moeda', 'Ciclo financeiro e exibição de centavos (família)', true)}
      <div class="space-y-3.5">
        <div class="rounded-xl border border-[var(--border)] bg-[var(--background)] p-4 space-y-2.5">
          <label for="prefCycleDay" class="block text-sm font-medium">Dia de início do mês financeiro</label>
          <p class="text-xs text-[var(--muted-foreground)]">Ex.: se recebe salário dia 5, escolha 5 para agrupar lançamentos de 05/mês até 04/próx.</p>
          <div class="flex items-center gap-3 pt-1">
            <input id="prefCycleDay" data-change="pref-cycle-day" type="number" min="1" max="28" value="${hp.cycleStartDay}"
              class="w-20 h-10 px-3 rounded-xl bg-[var(--card)] border border-[var(--border)] text-sm font-semibold tabular-nums" />
            <span class="text-xs text-[var(--muted-foreground)] tabular-nums">Ciclo atual: <strong class="text-[var(--foreground)]">${escapeHtml(cycle.label)}</strong></span>
          </div>
        </div>
        <label class="rounded-xl border border-[var(--border)] bg-[var(--background)] p-4 flex items-center justify-between gap-3 cursor-pointer">
          <div>
            <div class="text-sm font-medium">Exibir centavos</div>
            <div class="text-xs text-[var(--muted-foreground)] tabular-nums">Prévia: ${money(1234.56, { ignorePrivacy: true })}</div>
          </div>
          <input type="checkbox" data-change="pref-show-cents" class="w-5 h-5 accent-[var(--primary)] cursor-pointer" ${hp.showCents ? 'checked' : ''} />
        </label>
      </div>
      <div class="flex justify-end">
        <button type="button" data-action="settings-back" class="h-10 px-5 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">Concluir</button>
      </div>
    </div>`, 'max-w-md');
}

function renderSettingsReminders() {
  const hp = getHouseholdPrefs();
  showModal(`
    <div class="p-5 sm:p-6 space-y-4">
      ${settingsHeader('Lembretes e vencimentos', 'Destaque visual dentro do app (família)', true)}
      <div class="space-y-3.5">
        <label class="rounded-xl border border-[var(--border)] bg-[var(--background)] p-4 flex items-center justify-between gap-3 cursor-pointer">
          <div>
            <div class="text-sm font-medium">Ativar alertas visuais</div>
            <div class="text-xs text-[var(--muted-foreground)]">Mostra avisos como "Vence em 3d", "Vence hoje" e "Atrasado"</div>
          </div>
          <input type="checkbox" data-change="pref-reminders-enabled" class="w-5 h-5 accent-[var(--primary)] cursor-pointer" ${hp.remindersEnabled ? 'checked' : ''} />
        </label>
        <div class="rounded-xl border border-[var(--border)] bg-[var(--background)] p-4 space-y-2.5 ${hp.remindersEnabled ? '' : 'opacity-50'}">
          <div class="flex items-center justify-between text-sm">
            <span class="font-medium">Dias de antecedência</span>
            <strong id="prefReminderDaysOut" class="tabular-nums">${hp.reminderDays} dia${hp.reminderDays === 1 ? '' : 's'}</strong>
          </div>
          <input type="range" min="0" max="15" value="${hp.reminderDays}" data-change="pref-reminder-days" data-input="pref-reminder-days-preview" class="w-full" />
          <div class="flex justify-between text-xs text-[var(--muted-foreground)]">
            <span>No dia (0)</span><span>7 dias</span><span>15 dias</span>
          </div>
        </div>
      </div>
      <div class="flex justify-end">
        <button type="button" data-action="settings-back" class="h-10 px-5 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">Concluir</button>
      </div>
    </div>`, 'max-w-md');
}

function renderSettingsPrivacy() {
  const dp = state.devicePrefs;
  showModal(`
    <div class="p-5 sm:p-6 space-y-4">
      ${settingsHeader('Privacidade e PIN', 'Configurações salvas apenas neste aparelho', true)}

      <label class="rounded-xl border border-[var(--border)] bg-[var(--background)] p-4 flex items-center justify-between gap-3 cursor-pointer">
        <div>
          <div class="text-sm font-medium">Modo discreto (ocultar valores)</div>
          <div class="text-xs text-[var(--muted-foreground)]">Substitui valores por <strong class="text-[var(--foreground)]">R$ ••••</strong></div>
        </div>
        <input type="checkbox" data-change="pref-privacy-mode" class="w-5 h-5 accent-[var(--primary)] cursor-pointer shrink-0" ${dp.privacyMode ? 'checked' : ''} />
      </label>

      <div class="rounded-xl border border-[var(--border)] bg-[var(--background)] p-4 space-y-3">
        <div class="flex items-center justify-between gap-2">
          <div>
            <div class="text-sm font-medium">PIN de bloqueio (4 dígitos)</div>
            <div class="text-xs text-[var(--muted-foreground)]">${dp.pinEnabled ? 'Ativo neste aparelho' : 'Desativado — opcional para proteger ao abrir'}</div>
          </div>
          <span class="px-2 py-0.5 rounded-full text-xs ${dp.pinEnabled ? 'bg-[var(--success)]/15 text-[var(--success)]' : 'bg-[var(--secondary)] text-[var(--muted-foreground)]'}">${dp.pinEnabled ? 'Ativo' : 'Inativo'}</span>
        </div>

        <form data-submit="pin-setup-form" class="flex gap-2">
          <input id="pinSetupInput" type="password" inputmode="numeric" maxlength="4" pattern="[0-9]{4}" required placeholder="${dp.pinEnabled ? 'Novo PIN (4 díg.)' : 'Criar PIN (4 díg.)'}"
            class="flex-1 h-10 px-3 rounded-xl bg-[var(--card)] border border-[var(--border)] text-sm font-mono text-center tracking-widest" />
          <button type="submit" class="h-10 px-4 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">${dp.pinEnabled ? 'Trocar' : 'Ativar'}</button>
        </form>

        ${dp.pinEnabled ? `
          <div class="flex gap-2">
            <button type="button" data-action="lock-now" class="flex-1 h-9 rounded-lg bg-[var(--secondary)] text-xs font-medium cursor-pointer">Bloquear agora</button>
            <button type="button" data-action="disable-pin" class="flex-1 h-9 rounded-lg border border-[var(--error)]/40 text-[var(--error)] text-xs font-medium cursor-pointer">Remover PIN</button>
          </div>` : ''}
      </div>

      <div class="flex justify-end">
        <button type="button" data-action="settings-back" class="h-10 px-5 rounded-xl bg-[var(--secondary)] text-xs font-semibold cursor-pointer">Voltar</button>
      </div>
    </div>`, 'max-w-md');
}

function renderSettingsAppearance() {
  const current = state.devicePrefs.theme || 'auto';
  const opts = [
    { id: 'auto', label: 'Automático', desc: 'Segue o tema do sistema / aparelho' },
    { id: 'light', label: 'Claro', desc: 'Fundo claro e alto contraste' },
    { id: 'dark', label: 'Escuro', desc: 'Fundo escuro confortável à noite' }
  ];
  showModal(`
    <div class="p-5 sm:p-6 space-y-4">
      ${settingsHeader('Aparência', 'Tema salvo apenas neste aparelho', true)}
      <div class="space-y-2">
        ${opts.map(o => `
          <button type="button" data-action="pref-set-theme" data-value="${o.id}"
            class="w-full rounded-xl border p-3.5 flex items-center justify-between gap-3 text-left transition cursor-pointer ${
              current === o.id ? 'border-[var(--primary)] bg-[var(--primary)]/10' : 'border-[var(--border)] bg-[var(--background)] hover:bg-[var(--secondary)]/50'
            }">
            <div>
              <div class="text-sm font-semibold">${o.label}</div>
              <div class="text-xs text-[var(--muted-foreground)]">${o.desc}</div>
            </div>
            <span class="w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${current === o.id ? 'border-[var(--primary)]' : 'border-[var(--muted-foreground)]/50'}">
              ${current === o.id ? '<span class="w-2 h-2 rounded-full bg-[var(--primary)]"></span>' : ''}
            </span>
          </button>`).join('')}
      </div>
      <div class="flex justify-end">
        <button type="button" data-action="settings-back" class="h-10 px-5 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">Concluir</button>
      </div>
    </div>`, 'max-w-md');
}

function exportBackupJSON() {
  const payload = {
    app: 'Despesas Pessoais',
    exportedAt: new Date().toISOString(),
    household: state.household?.name || 'Nossa Casa',
    cards: state.cards,
    categories: state.categories,
    preferences: getHouseholdPrefs(),
    installments: state.installments,
    transactions: state.transactions
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `despesas-pessoais-backup-${getTodayDate()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
  state.devicePrefs = saveDevicePrefs({ lastBackupAt: new Date().toISOString() });
  showToast('Backup JSON baixado!', 'success');
  if (state.settingsPanel === 'data') renderSettingsData();
}

function exportExtratoCSV() {
  const header = ['Tipo', 'Descrição', 'Categoria', 'Data', 'Horário', 'Valor', 'Status', 'Lançado por', 'Observações'];
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [header.map(esc).join(';')];
  state.transactions.forEach(t => {
    lines.push([
      t.kind === 'income' ? 'Receita' : 'Despesa à vista',
      t.title, getCategoryMeta(t.category).label, fmtDateBR(t.date), t.time || '',
      t.amount.toFixed(2).replace('.', ','), t.status, t.createdByName || '', t.notes || ''
    ].map(esc).join(';'));
  });
  state.installments.forEach(it => {
    lines.push([
      INSTALLMENT_TYPES[it.sourceType]?.label || 'Parcelado',
      `${it.title} (${(it.paidIndices || []).length}/${it.totalInstallments})`,
      getCategoryMeta(it.category).label, fmtDateBR(it.date), it.time || '',
      it.monthlyAmount.toFixed(2).replace('.', ','),
      `${(it.paidIndices || []).length}/${it.totalInstallments} pagas`,
      it.createdByName || '', it.notes || ''
    ].map(esc).join(';'));
  });
  const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `despesas-pessoais-extrato-${getTodayDate()}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
  showToast('Extrato CSV baixado!', 'success');
}

function renderSettingsData() {
  const age = daysSince(state.devicePrefs.lastBackupAt);
  const lastBackupText = age === null
    ? 'Nenhum backup baixado ainda neste aparelho'
    : age === 0 ? 'Último backup: hoje' : `Último backup há ${age} dia${age === 1 ? '' : 's'}`;

  showModal(`
    <div class="p-5 sm:p-6 space-y-4">
      ${settingsHeader('Dados e backup', 'Guarde uma cópia ou importe dados em JSON', true)}
      <div class="grid grid-cols-2 gap-2.5">
        <div class="rounded-xl bg-[var(--secondary)]/50 border border-[var(--border)] p-3 text-xs">
          <div class="text-[var(--muted-foreground)]">Lançamentos</div>
          <div class="text-base font-semibold tabular-nums mt-0.5">${state.transactions.length}</div>
        </div>
        <div class="rounded-xl bg-[var(--secondary)]/50 border border-[var(--border)] p-3 text-xs">
          <div class="text-[var(--muted-foreground)]">Parcelados</div>
          <div class="text-base font-semibold tabular-nums mt-0.5">${state.installments.length}</div>
        </div>
      </div>

      <div class="text-xs text-[var(--muted-foreground)] px-1">${escapeHtml(lastBackupText)}</div>

      <div class="rounded-xl border border-[var(--border)] bg-[var(--background)] divide-y divide-[var(--border)] overflow-hidden">
        <button type="button" data-action="export-json" class="w-full px-3.5 py-3 flex items-center justify-between text-sm hover:bg-[var(--secondary)]/50 cursor-pointer">
          <span>Exportar backup (JSON)</span>
          <span class="text-xs text-[var(--link)] font-medium">Baixar</span>
        </button>
        <button type="button" data-action="import-json" class="w-full px-3.5 py-3 flex items-center justify-between text-sm hover:bg-[var(--secondary)]/50 cursor-pointer">
          <span>Importar backup (JSON)</span>
          <span class="text-xs text-[var(--link)] font-medium">Selecionar</span>
        </button>
        <button type="button" data-action="export-csv" class="w-full px-3.5 py-3 flex items-center justify-between text-sm hover:bg-[var(--secondary)]/50 cursor-pointer">
          <span>Exportar extrato (CSV)</span>
          <span class="text-xs text-[var(--link)] font-medium">Baixar</span>
        </button>
      </div>

      <div class="flex justify-end">
        <button type="button" data-action="settings-back" class="h-10 px-5 rounded-xl bg-[var(--secondary)] text-xs font-semibold cursor-pointer">Voltar</button>
      </div>
    </div>`, 'max-w-md');
}

// =============================================================================
// RENDER PRINCIPAL
// =============================================================================
function renderScreen() {
  const root = document.getElementById('appRoot');
  if (!root) return;
  if (state.screen === 'loading') root.innerHTML = renderLoadingScreen();
  else if (state.screen === 'setup') root.innerHTML = renderSetupScreen();
  else if (state.screen === 'auth') root.innerHTML = renderAuthScreen();
  else if (state.screen === 'onboarding') root.innerHTML = renderOnboardingScreen();
  else root.innerHTML = renderAppShell();
  renderPinOverlay();
}

// =============================================================================
// INPUTS GLOBAIS (ARQUIVO, CÂMERA E IMPORTAÇÃO JSON)
// =============================================================================
document.getElementById('globalFileInput').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  await uploadSelectedFile(file, 'Arquivo');
});

document.getElementById('globalCameraInput').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  await uploadSelectedFile(file, 'Foto');
});

document.getElementById('globalImportInput').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(String(reader.result || '{}'));
      const res = await BackendAPI.importBackup(getCtx(), state.cards, state.categories, parsed);
      if (res.ok) {
        await syncHouseholdData();
        renderSettingsData();
        showToast(`Importado: ${res.data.addedTx} lanç., ${res.data.addedInst} parcelados.`, 'success');
      } else {
        showToast(res.error || 'Falha ao importar backup.', 'warning');
      }
    } catch {
      showToast('Arquivo JSON inválido ou corrompido.', 'warning');
    }
  };
  reader.readAsText(file, 'utf-8');
});

// =============================================================================
// EVENT DELEGATION GLOBAL (zero inline onclick/onchange/oninput/onsubmit)
// =============================================================================
document.addEventListener('click', async (e) => {
  if (e.target && e.target.id === 'modalRoot') {
    closeModal();
    return;
  }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;

  // --- PIN Overlay ---
  if (action === 'pin-digit') {
    if (state.pinBuffer.length >= 4) return;
    state.pinBuffer += el.dataset.value;
    state.pinError = '';
    renderPinOverlay();
    if (state.pinBuffer.length === 4) {
      const ok = await verifyDevicePin(state.pinBuffer);
      if (ok) {
        state.pinUnlocked = true;
        state.pinBuffer = '';
        state.pinError = '';
        renderPinOverlay();
      } else {
        state.pinBuffer = '';
        state.pinError = 'PIN incorreto. Tente novamente.';
        renderPinOverlay();
      }
    }
    return;
  }
  if (action === 'pin-backspace') {
    state.pinBuffer = state.pinBuffer.slice(0, -1);
    state.pinError = '';
    renderPinOverlay();
    return;
  }
  if (action === 'pin-logout' || action === 'sign-out') {
    closeModal();
    stopRealtime();
    await BackendAPI.signOut();
    state.session = null;
    state.membership = null;
    state.pinUnlocked = false;
    state.pinBuffer = '';
    state.screen = 'auth';
    renderScreen();
    return;
  }

  // --- Setup & Auth ---
  if (action === 'set-auth-tab') {
    state.authTab = el.dataset.value;
    state.authError = '';
    state.authInfo = '';
    renderScreen();
    return;
  }
  if (action === 'open-setup-override') {
    state.setupError = '';
    state.screen = 'setup';
    renderScreen();
    return;
  }
  if (action === 'retry-sync') {
    await syncHouseholdData();
    return;
  }

  // --- Navegação principal ---
  if (action === 'navigate') {
    state.view = el.dataset.view;
    if (el.dataset.filter) {
      state.extratoFilter = el.dataset.filter;
      if (el.dataset.filter === 'expense' || el.dataset.filter === 'income') state.instScope = 'mes';
    }
    renderScreen();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } else if (action === 'shift-month') {
    const next = addMonths(state.selectedYear, state.selectedMonth, Number(el.dataset.delta || 0));
    state.selectedYear = next.year; state.selectedMonth = next.month;
    renderScreen();
  } else if (action === 'select-month') {
    state.selectedYear = Number(el.dataset.year);
    state.selectedMonth = Number(el.dataset.month);
    renderScreen();
  } else if (action === 'close-modal') {
    closeModal();
  } else if (action === 'open-new-expense') {
    returnToExpenseAfterCard = false;
    formDraft = createEmptyDraft(el.dataset.type || 'expense', el.dataset.mode || null);
    renderExpenseModal();
  } else if (action === 'shortcut-create-card') {
    returnToExpenseAfterCard = true;
    state.editingCardId = null;
    openSettingsModal('cards');
  } else if (action === 'open-settings') {
    state.editingCardId = null; state.editingCatId = null;
    returnToExpenseAfterCard = false;
    openSettingsModal('menu');
  } else if (action === 'open-settings-panel-direct') {
    state.editingCardId = null; state.editingCatId = null;
    returnToExpenseAfterCard = false;
    openSettingsModal(el.dataset.panel);
  } else if (action === 'open-settings-panel') {
    state.editingCardId = null; state.editingCatId = null;
    openSettingsModal(el.dataset.panel);
  } else if (action === 'settings-back') {
    state.editingCardId = null; state.editingCatId = null;
    openSettingsModal('menu');
  }

  // --- Família & convites ---
  else if (action === 'generate-invite') {
    const res = await BackendAPI.generateInviteCode(48);
    if (res.ok) {
      state.activeInvite = res.data;
      renderSettingsFamily();
      showToast('Código de convite gerado!', 'success');
    } else showToast(res.error, 'warning');
  } else if (action === 'revoke-invite') {
    const res = await BackendAPI.revokeInvites();
    if (res.ok) {
      state.activeInvite = null;
      renderSettingsFamily();
      showToast('Convite revogado.', 'info');
    } else showToast(res.error, 'warning');
  } else if (action === 'copy-invite-link') {
    const link = el.dataset.link;
    try {
      await navigator.clipboard.writeText(link);
      showToast('Link copiado! Cole no WhatsApp para convidar.', 'success');
    } catch {
      showToast(`Copie este link: ${link}`, 'info');
    }
  } else if (action === 'remove-member') {
    const res = await BackendAPI.removeMember(el.dataset.id);
    if (res.ok) {
      await syncHouseholdData();
      renderSettingsFamily();
      showToast('Membro removido.', 'info');
    } else showToast(res.error, 'warning');
  }

  // --- Cartões & Categorias ---
  else if (action === 'edit-card') {
    state.editingCardId = el.dataset.id;
    renderSettingsCards();
  } else if (action === 'cancel-edit-card') {
    state.editingCardId = null;
    renderSettingsCards();
  } else if (action === 'delete-card') {
    const res = await BackendAPI.deleteCard(el.dataset.id, state.installments);
    if (res.ok) {
      state.editingCardId = null;
      await syncHouseholdData();
      renderSettingsCards();
      showToast('Cartão removido.', 'info');
    } else showToast(res.error, 'warning');
  } else if (action === 'edit-cat') {
    state.editingCatId = el.dataset.id;
    renderSettingsCategories();
  } else if (action === 'cancel-edit-cat') {
    state.editingCatId = null;
    renderSettingsCategories();
  } else if (action === 'delete-cat') {
    const cat = state.categories.find(c => c.id === el.dataset.id);
    if (!cat) return;
    const res = await BackendAPI.deleteCategory(getCtx().householdId, cat, state.transactions, state.installments);
    if (res.ok) {
      state.editingCatId = null;
      await syncHouseholdData();
      renderSettingsCategories();
      showToast(res.data.moved ? `Categoria removida (${res.data.moved} item(ns) → Outros).` : 'Categoria removida.', 'info');
    } else showToast(res.error, 'warning');
  }

  // --- Aparência, PIN & Dados ---
  else if (action === 'pref-set-theme') {
    state.devicePrefs = saveDevicePrefs({ theme: el.dataset.value });
    applyTheme(state.devicePrefs.theme);
    renderSettingsAppearance();
    showToast(`Tema alterado para ${el.dataset.value === 'light' ? 'Claro' : el.dataset.value === 'dark' ? 'Escuro' : 'Automático'}.`, 'success');
  } else if (action === 'lock-now') {
    closeModal();
    state.pinUnlocked = false;
    state.pinBuffer = '';
    state.pinError = '';
    renderPinOverlay();
  } else if (action === 'disable-pin') {
    state.devicePrefs = clearDevicePin();
    state.pinUnlocked = true;
    renderSettingsPrivacy();
    showToast('PIN removido deste aparelho.', 'info');
  } else if (action === 'export-json') {
    exportBackupJSON();
  } else if (action === 'import-json') {
    const inp = document.getElementById('globalImportInput');
    if (inp) { inp.value = ''; inp.click(); }
  } else if (action === 'export-csv') {
    exportExtratoCSV();
  }

  // --- Extrato & filtros ---
  else if (action === 'set-extrato-filter') {
    state.extratoFilter = el.dataset.value;
    if (el.dataset.value === 'expense' || el.dataset.value === 'income') state.instScope = 'mes';
    renderScreen();
  } else if (action === 'set-inst-scope') {
    state.instScope = el.dataset.value;
    renderScreen();
  } else if (action === 'toggle-projection') {
    state.showProjection = !state.showProjection;
    renderScreen();
  }

  // --- Transações ---
  else if (action === 'toggle-tx-status') {
    const tx = state.transactions.find(t => t.id === el.dataset.id);
    if (!tx) return;
    const nextStatus = tx.status === 'pago' ? 'pendente' : 'pago';
    const res = await BackendAPI.updateTransaction(tx.id, { status: nextStatus });
    if (res.ok) {
      await syncHouseholdData();
      showToast(nextStatus === 'pago' ? `Pago: ${tx.title}` : `Pendente: ${tx.title}`, 'success');
    } else showToast(res.error, 'warning');
  } else if (action === 'edit-tx') {
    const tx = state.transactions.find(t => t.id === el.dataset.id);
    if (!tx) return;
    formDraft = createEmptyDraft(tx.kind === 'income' ? 'income' : 'expense');
    Object.assign(formDraft, {
      editingId: tx.id, title: tx.title, amount: String(tx.amount),
      category: tx.category, date: tx.date, time: tx.time,
      method: tx.method || 'PIX', status: tx.status, notes: tx.notes || '',
      attachments: [...(tx.attachments || [])]
    });
    renderExpenseModal();
  } else if (action === 'delete-tx') {
    const tx = state.transactions.find(t => t.id === el.dataset.id);
    if (!tx) return;
    const res = await BackendAPI.deleteTransaction(tx.id, tx.attachments);
    if (res.ok) {
      await syncHouseholdData();
      showToast('Lançamento removido.', 'info', 'Desfazer', async () => {
        await BackendAPI.restoreTransaction(getCtx(), tx);
        await syncHouseholdData();
      });
    } else showToast(res.error, 'warning');
  }

  // --- Parcelados ---
  else if (action === 'toggle-inst-paid') {
    const item = state.installments.find(x => x.id === el.dataset.id);
    if (!item) return;
    const res = await BackendAPI.toggleInstallmentIndex(item, Number(el.dataset.idx));
    if (res.ok) {
      await syncHouseholdData();
      showToast(res.data.paidNow ? 'Parcela baixada!' : 'Parcela marcada como pendente.', res.data.paidNow ? 'success' : 'info');
    } else showToast(res.error, 'warning');
  } else if (action === 'pay-next-inst') {
    const item = state.installments.find(x => x.id === el.dataset.id);
    if (!item) return;
    const res = await BackendAPI.payNextInstallment(getCtx(), item);
    if (res.ok) {
      await syncHouseholdData();
      showToast(`Parcela ${res.data.installmentNumber} paga e lançada no extrato!`, 'success');
    } else showToast(res.error, 'warning');
  } else if (action === 'anticipate-inst') {
    const item = state.installments.find(x => x.id === el.dataset.id);
    if (!item) return;
    const res = await BackendAPI.anticipateLast(item);
    if (res.ok) {
      await syncHouseholdData();
      showToast(`Parcela ${res.data.installmentNumber} antecipada!`, 'success');
    } else showToast(res.error, 'warning');
  } else if (action === 'delete-inst') {
    const item = state.installments.find(x => x.id === el.dataset.id);
    if (!item) return;
    const res = await BackendAPI.deleteInstallment(item.id, item.attachments);
    if (res.ok) {
      await syncHouseholdData();
      showToast('Contrato parcelado excluído.', 'info');
    } else showToast(res.error, 'warning');
  } else if (action === 'open-lance') {
    openLanceModal(el.dataset.id);
  } else if (action === 'open-amortize') {
    openAmortizeModal(el.dataset.id);
  } else if (action === 'open-inst-history') {
    openInstallmentHistoryModal(el.dataset.id);
  } else if (action === 'apply-hist-count' && historyDraft) {
    const item = state.installments.find(x => x.id === historyDraft.itemId);
    if (!item) return;
    const inp = document.getElementById('histPaidCountInput');
    const count = Math.min(item.totalInstallments, Math.max(0, parseInt(inp?.value || '0', 10) || 0));
    if (inp) inp.value = String(count);
    historyDraft.paidSet = new Set(Array.from({ length: count }, (_, i) => i));
    refreshHistoryModalBody();
  } else if (action === 'set-hist-preset' && historyDraft) {
    const item = state.installments.find(x => x.id === historyDraft.itemId);
    if (!item) return;
    const count = Math.min(item.totalInstallments, Math.max(0, parseInt(el.dataset.value, 10) || 0));
    const inp = document.getElementById('histPaidCountInput');
    if (inp) inp.value = String(count);
    historyDraft.paidSet = new Set(Array.from({ length: count }, (_, i) => i));
    refreshHistoryModalBody();
  } else if (action === 'toggle-hist-tile' && historyDraft) {
    const idx = Number(el.dataset.idx);
    if (historyDraft.paidSet.has(idx)) historyDraft.paidSet.delete(idx);
    else historyDraft.paidSet.add(idx);
    const inp = document.getElementById('histPaidCountInput');
    if (inp) inp.value = String(historyDraft.paidSet.size);
    refreshHistoryModalBody();
  } else if (action === 'save-inst-history' && historyDraft) {
    const item = state.installments.find(x => x.id === historyDraft.itemId);
    if (!item) return;
    const alignTo = historyDraft.alignSchedule ? { year: state.selectedYear, month: state.selectedMonth } : null;
    const res = await BackendAPI.updateInstallmentHistory(item, Array.from(historyDraft.paidSet), alignTo);
    if (res.ok) {
      historyDraft = null;
      closeModal();
      await syncHouseholdData();
      showToast(`Histórico atualizado: ${res.data.paidCount}/${item.totalInstallments} pagas!`, 'success');
    } else showToast(res.error, 'warning');
  }

  // --- Draft & Câmera ---
  else if (action === 'set-amount-mode' && formDraft) {
    formDraft.amountMode = el.dataset.value === 'monthly' ? 'monthly' : 'total';
    renderExpenseModal();
  } else if (action === 'open-attachment') {
    openAttachmentViewer(el.dataset.kind, el.dataset.id, Number(el.dataset.idx || 0));
  } else if (action === 'set-cons-mode' && formDraft) {
    formDraft.consMode = el.dataset.value;
    if (formDraft.consMode === 'existing') {
      const sel = state.installments.find(i => i.id === formDraft.selectedConsId);
      if (sel) formDraft.amount = sel.monthlyAmount.toFixed(2);
    }
    renderExpenseModal();
  } else if (action === 'set-loan-mode' && formDraft) {
    formDraft.loanMode = el.dataset.value;
    if (formDraft.loanMode === 'existing') {
      const sel = state.installments.find(i => i.id === formDraft.selectedLoanId);
      if (sel) formDraft.amount = sel.monthlyAmount.toFixed(2);
    }
    renderExpenseModal();
  } else if (action === 'trigger-file') {
    const inp = document.getElementById('globalFileInput'); inp.value = ''; inp.click();
  } else if (action === 'trigger-camera') {
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) openCameraModal();
    else { const inp = document.getElementById('globalCameraInput'); inp.value = ''; inp.click(); }
  } else if (action === 'fallback-camera') {
    stopCameraStream();
    const inp = document.getElementById('globalCameraInput'); inp.value = ''; inp.click();
  } else if (action === 'capture-frame') {
    const video = document.getElementById('camVideo');
    if (!video || !video.videoWidth) return showToast('Aguarde a câmera carregar.', 'warning');
    const c = document.createElement('canvas'); c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    stopCameraStream();
    c.toBlob(async (blob) => {
      if (!blob) return showToast('Erro ao capturar imagem.', 'warning');
      const f = new File([blob], `foto_${getNowTime().replace(':', '')}.jpg`, { type: 'image/jpeg' });
      await uploadSelectedFile(f, 'Foto');
    }, 'image/jpeg', 0.85);
  } else if (action === 'back-to-form') {
    stopCameraStream();
    renderExpenseModal();
  } else if (action === 'remove-att' && formDraft) {
    const target = formDraft.attachments.find(a => a.id === el.dataset.id);
    if (target && target.path) await BackendAPI.removeAttachmentStorage(target.path);
    formDraft.attachments = formDraft.attachments.filter(a => a.id !== el.dataset.id);
    renderExpenseModal();
  }
});

document.addEventListener('change', async (e) => {
  const el = e.target;
  const ch = el.dataset.change;
  if (!ch) return;

  if (ch === 'ledger-status') { state.ledgerStatusFilter = el.value; renderScreen(); }
  else if (ch === 'ledger-sort') { state.ledgerSort = el.value; renderScreen(); }
  else if (ch === 'pref-cycle-day') {
    const res = await BackendAPI.updateHouseholdPreferences(getCtx().householdId, { cycleStartDay: el.value });
    if (res.ok) {
      state.household = res.data;
      renderScreen();
      renderSettingsMonthCurrency();
      showToast(`Ciclo financeiro: dia ${res.data.cycleStartDay}.`, 'success');
    } else showToast(res.error, 'warning');
  } else if (ch === 'pref-show-cents') {
    const res = await BackendAPI.updateHouseholdPreferences(getCtx().householdId, { showCents: el.checked });
    if (res.ok) {
      state.household = res.data;
      renderScreen();
      renderSettingsMonthCurrency();
      showToast(el.checked ? 'Centavos exibidos.' : 'Centavos ocultos.', 'info');
    } else showToast(res.error, 'warning');
  } else if (ch === 'pref-reminders-enabled') {
    const res = await BackendAPI.updateHouseholdPreferences(getCtx().householdId, { remindersEnabled: el.checked });
    if (res.ok) {
      state.household = res.data;
      renderScreen();
      renderSettingsReminders();
      showToast(el.checked ? 'Alertas visuais ativados.' : 'Alertas visuais desativados.', 'info');
    } else showToast(res.error, 'warning');
  } else if (ch === 'pref-reminder-days') {
    const res = await BackendAPI.updateHouseholdPreferences(getCtx().householdId, { reminderDays: el.value });
    if (res.ok) {
      state.household = res.data;
      renderScreen();
      renderSettingsReminders();
      showToast(`Antecedência ajustada para ${res.data.reminderDays} dia(s).`, 'success');
    } else showToast(res.error, 'warning');
  } else if (ch === 'pref-privacy-mode') {
    state.devicePrefs = saveDevicePrefs({ privacyMode: el.checked });
    renderScreen();
    renderSettingsPrivacy();
    showToast(el.checked ? 'Modo discreto ativado.' : 'Valores visíveis novamente.', 'info');
  } else if (ch === 'hist-align' && historyDraft) {
    historyDraft.alignSchedule = !!el.checked;
    refreshHistoryModalBody();
  } else if (ch === 'expense-type' && formDraft) {
    const t = el.value;
    formDraft.expenseType = t;
    if (!formDraft.paidCount && formDraft.paidCount !== '0') formDraft.paidCount = '0';
    if (t === 'income') formDraft.category = 'receita';
    else if (t === 'consortium') {
      formDraft.category = 'consorcio';
      const sel = state.installments.find(i => i.id === formDraft.selectedConsId);
      if (sel && formDraft.consMode === 'existing') { formDraft.amount = sel.monthlyAmount.toFixed(2); if (!formDraft.title) formDraft.title = `Parcela — ${sel.title}`; }
    } else if (t === 'loan') {
      formDraft.category = 'emprestimo';
      const sel = state.installments.find(i => i.id === formDraft.selectedLoanId);
      if (sel && formDraft.loanMode === 'existing') { formDraft.amount = sel.monthlyAmount.toFixed(2); if (!formDraft.title) formDraft.title = `Parcela — ${sel.title}`; }
    } else if (['receita', 'consorcio', 'emprestimo'].includes(formDraft.category)) formDraft.category = 'alimentacao';
    renderExpenseModal();
  } else if (ch === 'select-existing-cons' && formDraft) {
    formDraft.selectedConsId = el.value;
    const sel = state.installments.find(i => i.id === el.value);
    if (sel) formDraft.amount = sel.monthlyAmount.toFixed(2);
    renderExpenseModal();
  } else if (ch === 'select-existing-loan' && formDraft) {
    formDraft.selectedLoanId = el.value;
    const sel = state.installments.find(i => i.id === el.value);
    if (sel) formDraft.amount = sel.monthlyAmount.toFixed(2);
    renderExpenseModal();
  } else if (ch === 'draft-field' && formDraft) {
    formDraft[el.dataset.field] = el.value;
    if (['installments', 'paidCount', 'date'].includes(el.dataset.field)) updateDynamicCalcPreview();
  }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  const inp = el.dataset.input;
  if (!inp) return;

  if (inp === 'format-invite') {
    el.value = formatInviteCode(el.value);
  } else if (inp === 'ledger-search') {
    state.ledgerSearch = el.value;
    const pos = el.selectionStart;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      renderScreen();
      const nf = document.getElementById('ledgerSearchInput');
      if (nf) { nf.focus(); try { nf.setSelectionRange(pos, pos); } catch { /* noop */ } }
    }, 120);
  } else if (inp === 'pref-reminder-days-preview') {
    const v = parseInt(el.value, 10) || 0;
    const out = document.getElementById('prefReminderDaysOut');
    if (out) out.textContent = `${v} dia${v === 1 ? '' : 's'}`;
  } else if (inp === 'draft-field' && formDraft) {
    formDraft[el.dataset.field] = el.value;
    if (['amount', 'installments', 'paidCount', 'date', 'consCredit', 'consFee', 'consTotalInst', 'loanRate', 'loanTotalInst'].includes(el.dataset.field)) {
      updateDynamicCalcPreview();
    }
  } else if (inp === 'hist-count' && historyDraft) {
    const item = state.installments.find(x => x.id === historyDraft.itemId);
    if (!item) return;
    const val = parseInt(el.value, 10);
    if (!Number.isNaN(val) && val >= 0 && val <= item.totalInstallments) {
      historyDraft.paidSet = new Set(Array.from({ length: val }, (_, i) => i));
      refreshHistoryModalBody();
    }
  } else if (inp === 'hist-range' && historyDraft) {
    const item = state.installments.find(x => x.id === historyDraft.itemId);
    if (!item) return;
    const val = Math.min(item.totalInstallments, Math.max(0, parseInt(el.value, 10) || 0));
    const numInp = document.getElementById('histPaidCountInput');
    if (numInp) numInp.value = String(val);
    historyDraft.paidSet = new Set(Array.from({ length: val }, (_, i) => i));
    refreshHistoryModalBody();
  } else if (inp === 'lance-range') {
    updateLanceCalc(el.dataset.id, el.value);
  } else if (inp === 'amort-val') {
    updateAmortPreview(el.dataset.id, el.value);
  }
});

document.addEventListener('submit', async (e) => {
  const form = e.target;
  const sub = form.dataset.submit;
  if (!sub) return;
  e.preventDefault();

  if (sub === 'supabase-setup-form') {
    try {
      saveLocalSupabaseConfig(
        document.getElementById('setupUrlInput').value,
        document.getElementById('setupKeyInput').value
      );
      state.setupError = '';
      state.authError = '';
      state.authInfo = '';
      resetSupabaseClient();
      state.screen = 'loading';
      renderScreen();
      await resolveSessionAndBoot();
      showToast('Configuração salva! Agora entre ou crie sua conta.', 'success');
    } catch (err) {
      state.setupError = err.message;
      renderScreen();
      showToast(err.message, 'warning');
    }
  } else if (sub === 'auth-form') {
    state.authError = '';
    state.authInfo = '';
    const btn = document.getElementById('authSubmitBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Aguarde...'; }
    const email = document.getElementById('authEmailInput').value;
    const password = document.getElementById('authPasswordInput').value;
    if (state.authTab === 'signup') {
      const name = document.getElementById('authNameInput').value;
      const res = await BackendAPI.signUp(name, email, password);
      if (!res.ok) {
        state.authError = res.error;
        renderScreen();
        return showToast(res.error, 'warning');
      }
      if (!res.data.session) {
        state.authInfo = 'Conta criada! Confirme o link enviado ao seu e-mail (ou desative "Confirm email" no Supabase em Authentication → Providers → Email) e depois clique em Entrar.';
        state.authTab = 'login';
        renderScreen();
        return showToast('Conta criada! Verifique seu e-mail.', 'success');
      }
      showToast('Conta criada com sucesso!', 'success');
      await resolveSessionAndBoot();
    } else {
      const res = await BackendAPI.signIn(email, password);
      if (!res.ok) {
        state.authError = res.error;
        renderScreen();
        return showToast(res.error, 'warning');
      }
      await resolveSessionAndBoot();
    }
  } else if (sub === 'create-family-form') {
    const btn = document.getElementById('createFamilyBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Criando...'; }
    const res = await BackendAPI.bootstrapHousehold(
      document.getElementById('familyNameInput').value,
      document.getElementById('ownerNameInput').value
    );
    if (btn) { btn.disabled = false; btn.textContent = 'Começar agora'; }
    if (!res.ok) return showToast(res.error, 'warning');
    showToast('Espaço da família criado!', 'success');
    await resolveSessionAndBoot();
  } else if (sub === 'join-family-form') {
    const btn = document.getElementById('joinFamilyBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Entrando...'; }
    const res = await BackendAPI.joinHouseholdByCode(
      document.getElementById('joinCodeInput').value,
      document.getElementById('joinNameInput').value
    );
    if (btn) { btn.disabled = false; btn.textContent = 'Entrar no espaço'; }
    if (!res.ok) return showToast(res.error, 'warning');
    clearInviteParamFromUrl();
    state.pendingInviteCode = '';
    showToast('Você entrou no espaço da família!', 'success');
    await resolveSessionAndBoot();
  } else if (sub === 'household-name-form') {
    const res = await BackendAPI.updateHouseholdName(getCtx().householdId, document.getElementById('householdNameInput').value);
    if (res.ok) {
      state.household = res.data;
      renderScreen();
      renderSettingsFamily();
      showToast('Nome atualizado!', 'success');
    } else showToast(res.error, 'warning');
  } else if (sub === 'pin-setup-form') {
    try {
      const val = document.getElementById('pinSetupInput').value;
      state.devicePrefs = await setDevicePin(val);
      state.pinUnlocked = true;
      renderSettingsPrivacy();
      showToast('PIN de 4 dígitos salvo neste aparelho!', 'success');
    } catch (err) {
      showToast(err.message, 'warning');
    }
  } else if (sub === 'expense-form') {
    await handleExpenseSubmit();
  } else if (sub === 'card-form') {
    const payload = {
      name: document.getElementById('cardNameInput').value,
      last4: document.getElementById('cardLast4Input').value,
      limit: document.getElementById('cardLimitInput').value,
      closingDay: document.getElementById('cardCloseInput').value,
      dueDay: document.getElementById('cardDueInput').value
    };
    const res = state.editingCardId
      ? await BackendAPI.updateCard(state.editingCardId, payload)
      : await BackendAPI.createCard(getCtx(), payload);
    if (res.ok) {
      const wasEdit = !!state.editingCardId;
      state.editingCardId = null;
      await syncHouseholdData();
      if (returnToExpenseAfterCard && formDraft) {
        returnToExpenseAfterCard = false;
        formDraft.cardId = res.data.id;
        renderExpenseModal();
        showToast(`Cartão ${res.data.name} adicionado!`, 'success');
      } else {
        renderSettingsCards();
        showToast(wasEdit ? `Cartão atualizado: ${res.data.name}` : `Cartão adicionado: ${res.data.name}`, 'success');
      }
    } else showToast(res.error, 'warning');
  } else if (sub === 'cat-form') {
    const payload = {
      label: document.getElementById('catLabelInput').value,
      color: document.getElementById('catColorSelect').value
    };
    const res = state.editingCatId
      ? await BackendAPI.updateCategory(getCtx().householdId, state.editingCatId, payload)
      : await BackendAPI.createCategory(getCtx(), state.categories, payload);
    if (res.ok) {
      const wasEdit = !!state.editingCatId;
      state.editingCatId = null;
      await syncHouseholdData();
      renderSettingsCategories();
      showToast(wasEdit ? `Categoria atualizada: ${res.data.label}` : `Categoria criada: ${res.data.label}`, 'success');
    } else showToast(res.error, 'warning');
  } else if (sub === 'lance-form') {
    const item = state.installments.find(x => x.id === form.dataset.id);
    if (!item) return;
    const pct = Number(document.getElementById('lanceRange').value);
    const type = document.getElementById('lanceType').value;
    const res = await BackendAPI.registerLance(item, pct, type);
    if (res.ok) {
      closeModal();
      await syncHouseholdData();
      showToast(`${type} de ${money(res.data.amount)} registrado!`, 'success');
    } else showToast(res.error, 'warning');
  } else if (sub === 'amortize-form') {
    const item = state.installments.find(x => x.id === form.dataset.id);
    if (!item) return;
    const amt = parseFloat(document.getElementById('amortVal').value);
    const res = await BackendAPI.amortizeLoan(getCtx(), item, amt);
    if (res.ok) {
      closeModal();
      await syncHouseholdData();
      showToast(`Amortização de ${money(amt)} aplicada!`, 'success');
    } else showToast(res.error, 'warning');
  }
});

window.addEventListener('online', () => {
  state.offlineMode = false;
  if (state.screen === 'app') syncHouseholdData({ silent: true });
});

window.addEventListener('offline', () => {
  state.offlineMode = true;
  if (state.screen === 'app') renderScreen();
});

// Inicializar tema e arrancar app
applyTheme(state.devicePrefs.theme);
renderScreen();
resolveSessionAndBoot();
