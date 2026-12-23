import { getSupabaseClient } from './supabase.js';
import { saveOfflineSnapshot } from './devicePrefs.js';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_HOUSEHOLD_PREFS,
  INSTALLMENT_TYPES,
  MAX_FILE_BYTES,
  addMonths,
  calcPricePMT,
  compressImageFile,
  fmtDateBR,
  getLoanRemainingBalance,
  getNowTime,
  getTodayDate,
  safeUuid,
  slugifyCategory,
  translateError
} from './utils.js';

const BUCKET = 'comprovantes';
const signedUrlCache = new Map(); // path -> { url, exp }

function ok(data) {
  return { ok: true, data };
}

function fail(err, fallback) {
  return { ok: false, error: translateError(err, fallback) };
}

function mapHousehold(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name || 'Nossa Casa',
    cycleStartDay: Number(row.cycle_start_day) || 1,
    showCents: row.show_cents !== false,
    remindersEnabled: row.reminders_enabled !== false,
    reminderDays: Number(row.reminder_days ?? 3),
    createdBy: row.created_by || null,
    createdAt: row.created_at || null
  };
}

function mapMember(row) {
  return {
    householdId: row.household_id,
    userId: row.user_id,
    displayName: row.display_name || 'Membro',
    email: row.email || '',
    role: row.role || 'member',
    joinedAt: row.joined_at || null
  };
}

function mapCard(row) {
  return {
    id: row.id,
    householdId: row.household_id,
    name: row.name,
    last4: row.last4 || '0000',
    limit: Number(row.credit_limit) || 0,
    closingDay: Number(row.closing_day) || 5,
    dueDay: Number(row.due_day) || 12
  };
}

function mapCategory(row) {
  return {
    id: row.id,
    label: row.label,
    color: row.color || 'var(--chart-1)',
    system: !!row.is_system,
    sortOrder: Number(row.sort_order ?? 100)
  };
}

function mapTransaction(row) {
  return {
    id: row.id,
    householdId: row.household_id,
    kind: row.kind === 'income' ? 'income' : 'expense',
    title: row.title,
    category: row.category_id || 'outros',
    amount: Number(row.amount) || 0,
    date: String(row.tx_date || getTodayDate()).slice(0, 10),
    time: row.tx_time || '12:00',
    method: row.method || 'PIX',
    status: row.status === 'pendente' ? 'pendente' : 'pago',
    notes: row.notes || '',
    attachments: Array.isArray(row.attachments) ? row.attachments : [],
    createdBy: row.created_by || null,
    createdByName: row.created_by_name || '',
    createdAt: row.created_at || null
  };
}

function mapInstallment(row) {
  return {
    id: row.id,
    householdId: row.household_id,
    sourceType: row.source_type,
    title: row.title,
    subtitle: row.subtitle || '',
    cardId: row.card_id || null,
    creditor: row.creditor || '',
    administrator: row.administrator || '',
    bank: row.bank || '',
    creditValue: row.credit_value !== null && row.credit_value !== undefined ? Number(row.credit_value) : null,
    adminFeePct: row.admin_fee_pct !== null && row.admin_fee_pct !== undefined ? Number(row.admin_fee_pct) : null,
    contemplated: !!row.contemplated,
    lances: Array.isArray(row.lances) ? row.lances : [],
    principal: row.principal !== null && row.principal !== undefined ? Number(row.principal) : null,
    monthlyRatePct: row.monthly_rate_pct !== null && row.monthly_rate_pct !== undefined ? Number(row.monthly_rate_pct) : null,
    category: row.category_id || 'outros',
    totalAmount: Number(row.total_amount) || 0,
    monthlyAmount: Number(row.monthly_amount) || 0,
    totalInstallments: Number(row.total_installments) || 1,
    startYear: Number(row.start_year),
    startMonth: Number(row.start_month),
    dueDay: Number(row.due_day) || 10,
    date: String(row.tx_date || getTodayDate()).slice(0, 10),
    time: row.tx_time || '12:00',
    paidIndices: Array.isArray(row.paid_indices) ? row.paid_indices.map(Number) : [],
    initialPaidCount: Number(row.initial_paid_count) || 0,
    notes: row.notes || '',
    attachments: Array.isArray(row.attachments) ? row.attachments : [],
    createdBy: row.created_by || null,
    createdByName: row.created_by_name || '',
    createdAt: row.created_at || null
  };
}

function getClientOrThrow() {
  const client = getSupabaseClient();
  if (!client) throw new Error('Conexão com o Supabase não configurada.');
  return client;
}

export const BackendAPI = {
  // ---------------- AUTH ----------------
  async getSession() {
    try {
      const sb = getClientOrThrow();
      const { data, error } = await sb.auth.getSession();
      if (error) return fail(error);
      return ok(data.session || null);
    } catch (err) {
      return fail(err);
    }
  },

  async signIn(email, password) {
    try {
      const sb = getClientOrThrow();
      const { data, error } = await sb.auth.signInWithPassword({
        email: String(email || '').trim().toLowerCase(),
        password: String(password || '')
      });
      if (error) return fail(error);
      return ok(data.session);
    } catch (err) {
      return fail(err);
    }
  },

  async signUp(displayName, email, password) {
    try {
      const sb = getClientOrThrow();
      const cleanName = String(displayName || '').trim();
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanName) return fail('Informe seu nome.');
      if (!cleanEmail) return fail('Informe seu e-mail.');
      if (String(password || '').length < 6) return fail('A senha precisa ter pelo menos 6 caracteres.');
      const { data, error } = await sb.auth.signUp({
        email: cleanEmail,
        password: String(password),
        options: {
          data: { display_name: cleanName }
        }
      });
      if (error) return fail(error);
      if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        return fail('Este e-mail já está cadastrado. Vá na aba "Entrar" (e se ainda não confirmou, desative "Confirm email" no Supabase).');
      }
      return ok({ user: data.user, session: data.session });
    } catch (err) {
      return fail(err);
    }
  },

  async signOut() {
    try {
      const sb = getClientOrThrow();
      signedUrlCache.clear();
      const { error } = await sb.auth.signOut();
      if (error) return fail(error);
      return ok(true);
    } catch (err) {
      return fail(err);
    }
  },

  onAuthStateChange(cb) {
    const client = getSupabaseClient();
    if (!client) return () => {};
    const { data } = client.auth.onAuthStateChange(cb);
    return () => data?.subscription?.unsubscribe();
  },

  // ---------------- FAMÍLIA & CONVITES ----------------
  async getMembership(knownUserId = null) {
    try {
      const sb = getClientOrThrow();
      let uid = knownUserId;
      if (!uid) {
        const { data: userData } = await sb.auth.getUser();
        uid = userData?.user?.id || null;
      }
      if (!uid) return ok(null);
      const { data, error } = await sb
        .from('household_members')
        .select('*')
        .eq('user_id', uid)
        .maybeSingle();
      if (error) return fail(error);
      return ok(data ? mapMember(data) : null);
    } catch (err) {
      return fail(err);
    }
  },

  async hasAnyHousehold() {
    try {
      const sb = getClientOrThrow();
      const { data, error } = await sb.rpc('has_any_household');
      if (error) return fail(error);
      return ok(Boolean(data));
    } catch (err) {
      return fail(err);
    }
  },

  async bootstrapHousehold(householdName = 'Nossa Casa', displayName = '') {
    try {
      const sb = getClientOrThrow();
      const { data, error } = await sb.rpc('bootstrap_household', {
        p_name: String(householdName || 'Nossa Casa').trim() || 'Nossa Casa',
        p_display_name: String(displayName || '').trim() || null
      });
      if (error) return fail(error);
      return ok(data);
    } catch (err) {
      return fail(err);
    }
  },

  async joinHouseholdByCode(code, displayName = '') {
    try {
      const sb = getClientOrThrow();
      const { data, error } = await sb.rpc('join_household_by_code', {
        p_code: String(code || '').trim(),
        p_display_name: String(displayName || '').trim() || null
      });
      if (error) return fail(error);
      return ok(data);
    } catch (err) {
      return fail(err);
    }
  },

  async generateInviteCode(hours = 48) {
    try {
      const sb = getClientOrThrow();
      const { data, error } = await sb.rpc('generate_invite_code', { p_hours: hours });
      if (error) return fail(error);
      const row = Array.isArray(data) ? data[0] : data;
      return ok({ code: row.code, expiresAt: row.expires_at });
    } catch (err) {
      return fail(err);
    }
  },

  async revokeInvites() {
    try {
      const sb = getClientOrThrow();
      const { error } = await sb.rpc('revoke_invites');
      if (error) return fail(error);
      return ok(true);
    } catch (err) {
      return fail(err);
    }
  },

  async getActiveInvite(householdId) {
    try {
      const sb = getClientOrThrow();
      const { data, error } = await sb
        .from('household_invites')
        .select('code, expires_at, revoked')
        .eq('household_id', householdId)
        .eq('revoked', false)
        .gt('expires_at', new Date().toISOString())
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) return fail(error);
      return ok(data ? { code: data.code, expiresAt: data.expires_at } : null);
    } catch (err) {
      return fail(err);
    }
  },

  async removeMember(userId) {
    try {
      const sb = getClientOrThrow();
      const { error } = await sb.rpc('remove_household_member', { p_user_id: userId });
      if (error) return fail(error);
      return ok(true);
    } catch (err) {
      return fail(err);
    }
  },

  async updateHouseholdName(householdId, name) {
    try {
      const clean = String(name || '').trim();
      if (!clean) return fail('Informe um nome válido para a família.');
      const sb = getClientOrThrow();
      const { data, error } = await sb
        .from('households')
        .update({ name: clean })
        .eq('id', householdId)
        .select()
        .single();
      if (error) return fail(error);
      return ok(mapHousehold(data));
    } catch (err) {
      return fail(err);
    }
  },

  // ---------------- BOOTSTRAP & REALTIME ----------------
  async getBootstrap(householdId) {
    try {
      const sb = getClientOrThrow();
      const [hRes, mRes, cardRes, catRes, instRes, txRes] = await Promise.all([
        sb.from('households').select('*').eq('id', householdId).single(),
        sb.from('household_members').select('*').eq('household_id', householdId).order('joined_at', { ascending: true }),
        sb.from('cards').select('*').eq('household_id', householdId).order('created_at', { ascending: true }),
        sb.from('categories').select('*').eq('household_id', householdId).order('sort_order', { ascending: true }),
        sb.from('installments').select('*').eq('household_id', householdId).order('created_at', { ascending: false }),
        sb.from('transactions').select('*').eq('household_id', householdId).order('tx_date', { ascending: false }).order('created_at', { ascending: false })
      ]);

      const firstErr = hRes.error || mRes.error || cardRes.error || catRes.error || instRes.error || txRes.error;
      if (firstErr) return fail(firstErr);

      const payload = {
        household: mapHousehold(hRes.data),
        members: (mRes.data || []).map(mapMember),
        cards: (cardRes.data || []).map(mapCard),
        categories: (catRes.data && catRes.data.length)
          ? catRes.data.map(mapCategory)
          : DEFAULT_CATEGORIES.map(c => ({ ...c })),
        installments: (instRes.data || []).map(mapInstallment),
        transactions: (txRes.data || []).map(mapTransaction)
      };

      saveOfflineSnapshot(householdId, payload);
      return ok(payload);
    } catch (err) {
      return fail(err);
    }
  },

  subscribeRealtime(householdId, onChange) {
    const sb = getSupabaseClient();
    if (!sb || !householdId) return () => {};
    let timer = null;
    const trigger = () => {
      clearTimeout(timer);
      timer = setTimeout(() => onChange(), 220);
    };

    const channel = sb
      .channel(`household-${householdId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'transactions', filter: `household_id=eq.${householdId}` }, trigger)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'installments', filter: `household_id=eq.${householdId}` }, trigger)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'cards', filter: `household_id=eq.${householdId}` }, trigger)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'categories', filter: `household_id=eq.${householdId}` }, trigger)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'households', filter: `id=eq.${householdId}` }, trigger)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'household_members', filter: `household_id=eq.${householdId}` }, trigger)
      .subscribe();

    return () => {
      clearTimeout(timer);
      sb.removeChannel(channel);
    };
  },

  // ---------------- ANEXOS (STORAGE PRIVADO) ----------------
  async uploadAttachment(householdId, file, sourceLabel = 'Arquivo') {
    try {
      const sb = getClientOrThrow();
      if (!file) return fail('Selecione um arquivo válido.');
      let finalFile = file;
      if (file.type && file.type.startsWith('image/')) {
        finalFile = await compressImageFile(file, 1400, 0.78);
      }
      if (finalFile.size > MAX_FILE_BYTES) {
        return fail('O arquivo excede o limite de 5 MB.');
      }
      const extMatch = (finalFile.name || '').match(/\.([a-z0-9]+)$/i);
      const ext = extMatch ? extMatch[1].toLowerCase() : (finalFile.type?.startsWith('image/') ? 'jpg' : 'bin');
      const path = `${householdId}/${safeUuid()}.${ext}`;

      const { error } = await sb.storage
        .from(BUCKET)
        .upload(path, finalFile, {
          contentType: finalFile.type || 'application/octet-stream',
          upsert: false
        });
      if (error) return fail(error);

      return ok({
        id: safeUuid(),
        name: finalFile.name || `comprovante.${ext}`,
        size: finalFile.size || 0,
        type: finalFile.type || 'application/octet-stream',
        source: sourceLabel,
        path,
        addedAt: `${fmtDateBR(getTodayDate())} ${getNowTime()}`
      });
    } catch (err) {
      return fail(err);
    }
  },

  async getAttachmentSignedUrl(path, expiresSec = 300) {
    if (!path) return null;
    const cached = signedUrlCache.get(path);
    if (cached && cached.exp > Date.now()) return cached.url;
    try {
      const sb = getClientOrThrow();
      const { data, error } = await sb.storage
        .from(BUCKET)
        .createSignedUrl(path, expiresSec);
      if (error || !data?.signedUrl) return null;
      signedUrlCache.set(path, { url: data.signedUrl, exp: Date.now() + (expiresSec - 45) * 1000 });
      return data.signedUrl;
    } catch {
      return null;
    }
  },

  async removeAttachmentStorage(paths) {
    const clean = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
    if (!clean.length) return ok(true);
    try {
      const sb = getClientOrThrow();
      clean.forEach(p => signedUrlCache.delete(p));
      const { error } = await sb.storage.from(BUCKET).remove(clean);
      if (error) return fail(error);
      return ok(true);
    } catch (err) {
      return fail(err);
    }
  },

  // ---------------- LANÇAMENTOS ----------------
  async createTransaction(ctx, payload) {
    try {
      const sb = getClientOrThrow();
      const title = String(payload.title || '').trim();
      const amount = Number(payload.amount);
      if (!title) return fail('Descrição é obrigatória.');
      if (!Number.isFinite(amount) || amount <= 0) return fail('Informe um valor maior que zero.');

      const row = {
        household_id: ctx.householdId,
        kind: payload.kind === 'income' ? 'income' : 'expense',
        title,
        category_id: payload.category || 'outros',
        amount,
        tx_date: payload.date || getTodayDate(),
        tx_time: payload.time || getNowTime(),
        method: payload.method || 'PIX',
        status: payload.status === 'pendente' ? 'pendente' : 'pago',
        notes: String(payload.notes || '').trim(),
        attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
        created_by: ctx.userId,
        created_by_name: ctx.displayName
      };

      const { data, error } = await sb.from('transactions').insert(row).select().single();
      if (error) return fail(error);

      if (payload.markNextInstallmentId) {
        await this.markNextInstallmentPaidOnly(payload.markNextInstallmentId);
      }
      return ok(mapTransaction(data));
    } catch (err) {
      return fail(err);
    }
  },

  async updateTransaction(id, patch) {
    try {
      const sb = getClientOrThrow();
      const dbPatch = {};
      if (patch.title !== undefined) dbPatch.title = String(patch.title).trim();
      if (patch.amount !== undefined) {
        const amt = Number(patch.amount);
        if (!Number.isFinite(amt) || amt <= 0) return fail('Informe um valor válido.');
        dbPatch.amount = amt;
      }
      if (patch.category !== undefined) dbPatch.category_id = patch.category;
      if (patch.date !== undefined) dbPatch.tx_date = patch.date;
      if (patch.time !== undefined) dbPatch.tx_time = patch.time;
      if (patch.method !== undefined) dbPatch.method = patch.method;
      if (patch.status !== undefined) dbPatch.status = patch.status === 'pendente' ? 'pendente' : 'pago';
      if (patch.notes !== undefined) dbPatch.notes = String(patch.notes || '').trim();
      if (patch.attachments !== undefined) dbPatch.attachments = patch.attachments;

      const { data, error } = await sb.from('transactions').update(dbPatch).eq('id', id).select().single();
      if (error) return fail(error);
      return ok(mapTransaction(data));
    } catch (err) {
      return fail(err);
    }
  },

  async deleteTransaction(id, existingAttachments = []) {
    try {
      const sb = getClientOrThrow();
      const { error } = await sb.from('transactions').delete().eq('id', id);
      if (error) return fail(error);
      const paths = (existingAttachments || []).map(a => a.path).filter(Boolean);
      if (paths.length) await this.removeAttachmentStorage(paths);
      return ok(true);
    } catch (err) {
      return fail(err);
    }
  },

  async restoreTransaction(ctx, tx) {
    try {
      const sb = getClientOrThrow();
      const row = {
        household_id: ctx.householdId,
        kind: tx.kind === 'income' ? 'income' : 'expense',
        title: tx.title,
        category_id: tx.category || 'outros',
        amount: Number(tx.amount),
        tx_date: tx.date || getTodayDate(),
        tx_time: tx.time || getNowTime(),
        method: tx.method || 'PIX',
        status: tx.status || 'pago',
        notes: tx.notes || '',
        attachments: [],
        created_by: tx.createdBy || ctx.userId,
        created_by_name: tx.createdByName || ctx.displayName
      };
      const { data, error } = await sb.from('transactions').insert(row).select().single();
      if (error) return fail(error);
      return ok(mapTransaction(data));
    } catch (err) {
      return fail(err);
    }
  },

  // ---------------- PARCELADOS ----------------
  async createInstallment(ctx, cards, payload) {
    try {
      const sb = getClientOrThrow();
      const title = String(payload.title || '').trim();
      if (!title) return fail('Descrição é obrigatória.');
      const [yr, mo] = (payload.date || getTodayDate()).split('-').map(Number);

      const parseSchedule = (rawTotal, fallbackTotal) => {
        const n = Math.min(360, Math.max(1, parseInt(rawTotal, 10) || fallbackTotal));
        const p = Math.max(0, parseInt(payload.paidCount, 10) || 0);
        if (p > n) throw new Error('Parcelas já pagas não pode ser maior que o total de parcelas.');
        const paidIndices = Array.from({ length: p }, (_, i) => i);
        const offset = p === 0 ? 0 : (p >= n ? -(n - 1) : -p);
        const start = addMonths(yr, mo - 1, offset);
        return { n, p, paidIndices, start };
      };

      let row;
      if (payload.sourceType === 'card' || payload.sourceType === 'other') {
        const { n, p, paidIndices, start } = parseSchedule(payload.totalInstallments, 1);
        const useMonthly = payload.amountMode === 'monthly';
        const rawVal = Number(useMonthly ? (payload.monthlyAmount !== undefined ? payload.monthlyAmount : payload.totalAmount) : payload.totalAmount);
        if (!Number.isFinite(rawVal) || rawVal <= 0) {
          return fail(useMonthly ? 'Informe um valor da parcela válido.' : 'Informe um valor total válido.');
        }
        const monthlyAmount = useMonthly ? rawVal : rawVal / n;
        const totalAmount = useMonthly ? rawVal * n : rawVal;
        const card = payload.sourceType === 'card' ? cards.find(c => c.id === payload.cardId) : null;
        if (payload.sourceType === 'card' && !card) {
          return fail('Cadastre ou selecione um cartão de crédito antes de lançar.');
        }

        row = {
          household_id: ctx.householdId,
          source_type: payload.sourceType,
          title,
          subtitle: payload.sourceType === 'card'
            ? `${card.name} •••• ${card.last4}`
            : (String(payload.creditor || '').trim() || 'Parcelado'),
          card_id: payload.sourceType === 'card' ? card.id : null,
          creditor: payload.sourceType === 'other' ? (String(payload.creditor || '').trim() || '') : null,
          category_id: payload.category || 'outros',
          total_amount: totalAmount,
          monthly_amount: monthlyAmount,
          total_installments: n,
          start_year: start.year,
          start_month: start.month,
          due_day: payload.sourceType === 'card' ? card.dueDay : Math.min(28, Math.max(1, Number((payload.date || '').split('-')[2]) || 10)),
          tx_date: payload.date || getTodayDate(),
          tx_time: payload.time || getNowTime(),
          paid_indices: paidIndices,
          initial_paid_count: p,
          notes: String(payload.notes || '').trim(),
          attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
          created_by: ctx.userId,
          created_by_name: ctx.displayName
        };
      } else if (payload.sourceType === 'consortium') {
        const credit = Number(payload.creditValue);
        if (!Number.isFinite(credit) || credit <= 0) return fail('Informe o valor da carta do consórcio.');
        const fee = Number(payload.adminFeePct) || 0;
        const { n, p, paidIndices, start } = parseSchedule(payload.totalInstallments, 60);
        const monthly = (credit * (1 + fee / 100)) / n;
        const admin = String(payload.administrator || '').trim() || 'Administradora';
        row = {
          household_id: ctx.householdId,
          source_type: 'consortium',
          title,
          subtitle: admin,
          administrator: admin,
          credit_value: credit,
          admin_fee_pct: fee,
          contemplated: false,
          lances: [],
          category_id: 'consorcio',
          total_amount: monthly * n,
          monthly_amount: monthly,
          total_installments: n,
          start_year: start.year,
          start_month: start.month,
          due_day: Math.min(28, Math.max(1, parseInt(payload.dueDay, 10) || 15)),
          tx_date: payload.date || getTodayDate(),
          tx_time: payload.time || getNowTime(),
          paid_indices: paidIndices,
          initial_paid_count: p,
          notes: String(payload.notes || '').trim(),
          attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
          created_by: ctx.userId,
          created_by_name: ctx.displayName
        };
      } else if (payload.sourceType === 'loan') {
        const principal = Number(payload.principal);
        if (!Number.isFinite(principal) || principal <= 0) return fail('Informe o valor contratado.');
        const rate = Number(payload.monthlyRatePct) || 0;
        const { n, p, paidIndices, start } = parseSchedule(payload.totalInstallments, 12);
        const pmt = calcPricePMT(principal, rate, n);
        const bank = String(payload.bank || '').trim() || 'Instituição financeira';
        row = {
          household_id: ctx.householdId,
          source_type: 'loan',
          title,
          subtitle: `${bank} • ${rate.toFixed(2).replace('.', ',')}% a.m.`,
          bank,
          principal,
          monthly_rate_pct: rate,
          category_id: 'emprestimo',
          total_amount: pmt * n,
          monthly_amount: pmt,
          total_installments: n,
          start_year: start.year,
          start_month: start.month,
          due_day: Math.min(28, Math.max(1, parseInt(payload.dueDay, 10) || 10)),
          tx_date: payload.date || getTodayDate(),
          tx_time: payload.time || getNowTime(),
          paid_indices: paidIndices,
          initial_paid_count: p,
          notes: String(payload.notes || '').trim(),
          attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
          created_by: ctx.userId,
          created_by_name: ctx.displayName
        };
      } else {
        return fail('Tipo de parcelamento inválido.');
      }

      const { data, error } = await sb.from('installments').insert(row).select().single();
      if (error) return fail(error);
      return ok(mapInstallment(data));
    } catch (err) {
      return fail(err);
    }
  },

  async deleteInstallment(id, existingAttachments = []) {
    try {
      const sb = getClientOrThrow();
      const { error } = await sb.from('installments').delete().eq('id', id);
      if (error) return fail(error);
      const paths = (existingAttachments || []).map(a => a.path).filter(Boolean);
      if (paths.length) await this.removeAttachmentStorage(paths);
      return ok(true);
    } catch (err) {
      return fail(err);
    }
  },

  async toggleInstallmentIndex(item, idx) {
    try {
      const sb = getClientOrThrow();
      const set = new Set(item.paidIndices || []);
      let paidNow = false;
      if (set.has(idx)) set.delete(idx);
      else { set.add(idx); paidNow = true; }
      const next = Array.from(set).sort((a, b) => a - b);
      const { data, error } = await sb
        .from('installments')
        .update({ paid_indices: next })
        .eq('id', item.id)
        .select()
        .single();
      if (error) return fail(error);
      return ok({ item: mapInstallment(data), paidNow });
    } catch (err) {
      return fail(err);
    }
  },

  async markNextInstallmentPaidOnly(itemId) {
    try {
      const sb = getClientOrThrow();
      const { data: raw, error: fetchErr } = await sb.from('installments').select('*').eq('id', itemId).single();
      if (fetchErr || !raw) return fail(fetchErr || 'Contrato não encontrado.');
      const paid = Array.isArray(raw.paid_indices) ? raw.paid_indices.map(Number) : [];
      const next = Array.from({ length: raw.total_installments }, (_, i) => i).find(i => !paid.includes(i));
      if (next === undefined) return ok({ installmentNumber: null });
      paid.push(next);
      paid.sort((a, b) => a - b);
      const { error } = await sb.from('installments').update({ paid_indices: paid }).eq('id', itemId);
      if (error) return fail(error);
      return ok({ installmentNumber: next + 1 });
    } catch (err) {
      return fail(err);
    }
  },

  async updateInstallmentHistory(item, paidIndices, alignTo) {
    try {
      const sb = getClientOrThrow();
      const clean = Array.from(new Set(
        (Array.isArray(paidIndices) ? paidIndices : [])
          .map(x => parseInt(x, 10))
          .filter(x => Number.isInteger(x) && x >= 0 && x < item.totalInstallments)
      )).sort((a, b) => a - b);
      const patch = { paid_indices: clean };
      if (alignTo && Number.isInteger(alignTo.year) && Number.isInteger(alignTo.month)) {
        const firstUnpaid = Array.from({ length: item.totalInstallments }, (_, i) => i).find(i => !clean.includes(i));
        const offset = firstUnpaid === undefined ? -(item.totalInstallments - 1) : -firstUnpaid;
        const start = addMonths(alignTo.year, alignTo.month, offset);
        patch.start_year = start.year;
        patch.start_month = start.month;
        patch.initial_paid_count = clean.length;
      }
      const { data, error } = await sb.from('installments').update(patch).eq('id', item.id).select().single();
      if (error) return fail(error);
      return ok({ item: mapInstallment(data), paidCount: clean.length });
    } catch (err) {
      return fail(err);
    }
  },

  async payNextInstallment(ctx, item) {
    try {
      const sb = getClientOrThrow();
      const paid = [...(item.paidIndices || [])];
      const next = Array.from({ length: item.totalInstallments }, (_, i) => i).find(i => !paid.includes(i));
      if (next === undefined) return fail('Todas as parcelas já estão pagas.');
      paid.push(next);
      paid.sort((a, b) => a - b);

      const { error: uErr } = await sb.from('installments').update({ paid_indices: paid }).eq('id', item.id);
      if (uErr) return fail(uErr);

      const { data: txData, error: tErr } = await sb.from('transactions').insert({
        household_id: ctx.householdId,
        kind: 'expense',
        title: `Parcela ${next + 1}/${item.totalInstallments} — ${item.title}`,
        category_id: item.category,
        amount: item.monthlyAmount,
        tx_date: getTodayDate(),
        tx_time: getNowTime(),
        method: INSTALLMENT_TYPES[item.sourceType]?.short || 'Parcelado',
        status: 'pago',
        notes: item.subtitle || '',
        attachments: [],
        created_by: ctx.userId,
        created_by_name: ctx.displayName
      }).select().single();
      if (tErr) return fail(tErr);
      return ok({ installmentNumber: next + 1, tx: mapTransaction(txData) });
    } catch (err) {
      return fail(err);
    }
  },

  async anticipateLast(item) {
    try {
      const sb = getClientOrThrow();
      const paid = [...(item.paidIndices || [])];
      for (let i = item.totalInstallments - 1; i >= 0; i--) {
        if (!paid.includes(i)) {
          paid.push(i);
          paid.sort((a, b) => a - b);
          const { error } = await sb.from('installments').update({ paid_indices: paid }).eq('id', item.id);
          if (error) return fail(error);
          return ok({ installmentNumber: i + 1 });
        }
      }
      return fail('Sem parcelas em aberto para antecipar.');
    } catch (err) {
      return fail(err);
    }
  },

  async registerLance(item, pct, type) {
    try {
      const sb = getClientOrThrow();
      const amt = (item.creditValue || 0) * (Number(pct) / 100);
      const lances = [...(item.lances || []), { date: getTodayDate(), time: getNowTime(), amount: amt, type }];
      const { error } = await sb.from('installments').update({ lances }).eq('id', item.id);
      if (error) return fail(error);
      return ok({ amount: amt, type });
    } catch (err) {
      return fail(err);
    }
  },

  async amortizeLoan(ctx, item, amount) {
    try {
      const sb = getClientOrThrow();
      const amt = Number(amount);
      if (!Number.isFinite(amt) || amt <= 0) return fail('Informe um valor de amortização válido.');
      const newBal = Math.max(0, getLoanRemainingBalance(item) - amt);
      const rem = item.totalInstallments - item.paidIndices.length;
      const newMonthly = rem > 0 ? calcPricePMT(newBal, item.monthlyRatePct || 0, rem) : 0;

      const { error: uErr } = await sb.from('installments').update({ monthly_amount: newMonthly }).eq('id', item.id);
      if (uErr) return fail(uErr);

      const { error: tErr } = await sb.from('transactions').insert({
        household_id: ctx.householdId,
        kind: 'expense',
        title: `Amortização extra — ${item.title}`,
        category_id: 'emprestimo',
        amount: amt,
        tx_date: getTodayDate(),
        tx_time: getNowTime(),
        method: 'PIX',
        status: 'pago',
        notes: 'Redução do valor das parcelas',
        attachments: [],
        created_by: ctx.userId,
        created_by_name: ctx.displayName
      });
      if (tErr) return fail(tErr);
      return ok({ newBalance: newBal, newMonthly });
    } catch (err) {
      return fail(err);
    }
  },

  // ---------------- CARTÕES ----------------
  async createCard(ctx, payload) {
    try {
      const sb = getClientOrThrow();
      const name = String(payload.name || '').trim();
      if (!name) return fail('Informe o nome do cartão.');
      const last4 = (String(payload.last4 || '').replace(/\D/g, '').slice(-4) || '0000').padStart(4, '0');
      const { data, error } = await sb.from('cards').insert({
        household_id: ctx.householdId,
        name,
        last4,
        credit_limit: Math.max(0, Number(payload.limit) || 0),
        closing_day: Math.min(28, Math.max(1, parseInt(payload.closingDay, 10) || 5)),
        due_day: Math.min(28, Math.max(1, parseInt(payload.dueDay, 10) || 12))
      }).select().single();
      if (error) return fail(error);
      return ok(mapCard(data));
    } catch (err) {
      return fail(err);
    }
  },

  async updateCard(cardId, payload) {
    try {
      const sb = getClientOrThrow();
      const name = String(payload.name || '').trim();
      if (!name) return fail('Informe o nome do cartão.');
      const last4 = (String(payload.last4 || '').replace(/\D/g, '').slice(-4) || '0000').padStart(4, '0');
      const dueDay = Math.min(28, Math.max(1, parseInt(payload.dueDay, 10) || 12));
      const { data, error } = await sb.from('cards').update({
        name,
        last4,
        credit_limit: Math.max(0, Number(payload.limit) || 0),
        closing_day: Math.min(28, Math.max(1, parseInt(payload.closingDay, 10) || 5)),
        due_day: dueDay
      }).eq('id', cardId).select().single();
      if (error) return fail(error);

      await sb.from('installments')
        .update({ subtitle: `${name} •••• ${last4}`, due_day: dueDay })
        .eq('card_id', cardId);

      return ok(mapCard(data));
    } catch (err) {
      return fail(err);
    }
  },

  async deleteCard(cardId, installments = []) {
    try {
      const inUse = installments.filter(it => it.sourceType === 'card' && it.cardId === cardId).length;
      if (inUse > 0) {
        return fail(`Este cartão possui ${inUse} compra(s) parcelada(s) vinculada(s).`);
      }
      const sb = getClientOrThrow();
      const { error } = await sb.from('cards').delete().eq('id', cardId);
      if (error) return fail(error);
      return ok(true);
    } catch (err) {
      return fail(err);
    }
  },

  // ---------------- CATEGORIAS ----------------
  async createCategory(ctx, existingCategories, payload) {
    try {
      const sb = getClientOrThrow();
      const label = String(payload.label || '').trim();
      if (!label) return fail('Informe o nome da categoria.');
      const slug = slugifyCategory(label) || `cat-${Date.now()}`;
      if (existingCategories.some(c => c.id === slug || c.label.toLowerCase() === label.toLowerCase())) {
        return fail('Já existe uma categoria com esse nome.');
      }
      const { data, error } = await sb.from('categories').insert({
        household_id: ctx.householdId,
        id: slug,
        label,
        color: payload.color || 'var(--chart-1)',
        is_system: false,
        sort_order: existingCategories.length + 1
      }).select().single();
      if (error) return fail(error);
      return ok(mapCategory(data));
    } catch (err) {
      return fail(err);
    }
  },

  async updateCategory(householdId, catId, payload) {
    try {
      const sb = getClientOrThrow();
      const label = String(payload.label || '').trim();
      if (!label) return fail('Nome da categoria não pode ficar vazio.');
      const { data, error } = await sb.from('categories').update({
        label,
        color: payload.color || 'var(--chart-1)'
      }).eq('household_id', householdId).eq('id', catId).select().single();
      if (error) return fail(error);
      return ok(mapCategory(data));
    } catch (err) {
      return fail(err);
    }
  },

  async deleteCategory(householdId, cat, txList = [], instList = []) {
    try {
      if (cat.system) return fail('Categorias padrão do sistema não podem ser removidas.');
      const sb = getClientOrThrow();
      let moved = 0;
      if (txList.some(t => t.category === cat.id)) {
        moved += txList.filter(t => t.category === cat.id).length;
        await sb.from('transactions').update({ category_id: 'outros' }).eq('household_id', householdId).eq('category_id', cat.id);
      }
      if (instList.some(i => i.category === cat.id)) {
        moved += instList.filter(i => i.category === cat.id).length;
        await sb.from('installments').update({ category_id: 'outros' }).eq('household_id', householdId).eq('category_id', cat.id);
      }
      const { error } = await sb.from('categories').delete().eq('household_id', householdId).eq('id', cat.id);
      if (error) return fail(error);
      return ok({ moved });
    } catch (err) {
      return fail(err);
    }
  },

  // ---------------- PREFERÊNCIAS COMPARTILHADAS ----------------
  async updateHouseholdPreferences(householdId, patch) {
    try {
      const sb = getClientOrThrow();
      const dbPatch = {};
      if (patch.cycleStartDay !== undefined) dbPatch.cycle_start_day = Math.min(28, Math.max(1, parseInt(patch.cycleStartDay, 10) || 1));
      if (patch.showCents !== undefined) dbPatch.show_cents = !!patch.showCents;
      if (patch.remindersEnabled !== undefined) dbPatch.reminders_enabled = !!patch.remindersEnabled;
      if (patch.reminderDays !== undefined) dbPatch.reminder_days = Math.min(30, Math.max(0, parseInt(patch.reminderDays, 10) || 0));

      const { data, error } = await sb.from('households').update(dbPatch).eq('id', householdId).select().single();
      if (error) return fail(error);
      return ok(mapHousehold(data));
    } catch (err) {
      return fail(err);
    }
  },

  // ---------------- IMPORTAÇÃO DE BACKUP JSON ----------------
  async importBackup(ctx, existingCards, existingCategories, raw) {
    try {
      const sb = getClientOrThrow();
      if (!raw || typeof raw !== 'object') return fail('Arquivo JSON inválido.');
      if (!Array.isArray(raw.transactions) || !Array.isArray(raw.installments)) {
        return fail('O backup precisa conter as listas "transactions" e "installments".');
      }

      // 1) Categorias (upsert sem apagar as existentes)
      if (Array.isArray(raw.categories) && raw.categories.length) {
        const catRows = raw.categories.map((c, idx) => ({
          household_id: ctx.householdId,
          id: c.id || slugifyCategory(c.label) || `cat-${idx}`,
          label: String(c.label || c.id || 'Categoria').trim(),
          color: c.color || 'var(--chart-1)',
          is_system: !!c.system,
          sort_order: idx + 1
        }));
        await sb.from('categories').upsert(catRows, { onConflict: 'household_id,id' });
      }

      // 2) Cartões (mapeia ID antigo -> novo UUID para manter vínculos de parcelados)
      const cardIdMap = new Map();
      const existingByKey = new Map(existingCards.map(c => [`${c.name.toLowerCase()}|${c.last4}`, c.id]));
      let addedCards = 0;
      if (Array.isArray(raw.cards)) {
        for (const c of raw.cards) {
          const name = String(c.name || '').trim();
          if (!name) continue;
          const last4 = (String(c.last4 || '').replace(/\D/g, '').slice(-4) || '0000').padStart(4, '0');
          const key = `${name.toLowerCase()}|${last4}`;
          if (existingByKey.has(key)) {
            cardIdMap.set(c.id, existingByKey.get(key));
          } else {
            const { data: inserted } = await sb.from('cards').insert({
              household_id: ctx.householdId,
              name,
              last4,
              credit_limit: Math.max(0, Number(c.limit) || 0),
              closing_day: Math.min(28, Math.max(1, parseInt(c.closingDay, 10) || 5)),
              due_day: Math.min(28, Math.max(1, parseInt(c.dueDay, 10) || 12))
            }).select().single();
            if (inserted) {
              cardIdMap.set(c.id, inserted.id);
              existingByKey.set(key, inserted.id);
              addedCards++;
            }
          }
        }
      }

      // 3) Preferências compartilhadas (não sobrescreve tema/privacidade local)
      if (raw.preferences && typeof raw.preferences === 'object') {
        const p = raw.preferences;
        await this.updateHouseholdPreferences(ctx.householdId, {
          cycleStartDay: p.cycleStartDay ?? DEFAULT_HOUSEHOLD_PREFS.cycleStartDay,
          showCents: p.showCents ?? DEFAULT_HOUSEHOLD_PREFS.showCents,
          remindersEnabled: p.remindersEnabled ?? DEFAULT_HOUSEHOLD_PREFS.remindersEnabled,
          reminderDays: p.reminderDays ?? DEFAULT_HOUSEHOLD_PREFS.reminderDays
        });
      }

      // 4) Parcelados
      let addedInst = 0;
      if (raw.installments.length) {
        const instRows = raw.installments.map(it => {
          const mappedCardId = it.sourceType === 'card' ? (cardIdMap.get(it.cardId) || null) : null;
          return {
            household_id: ctx.householdId,
            source_type: ['card', 'consortium', 'loan', 'other'].includes(it.sourceType) ? it.sourceType : 'other',
            title: String(it.title || 'Parcelado').trim(),
            subtitle: String(it.subtitle || '').trim(),
            card_id: mappedCardId,
            creditor: it.creditor || null,
            administrator: it.administrator || null,
            bank: it.bank || null,
            credit_value: it.creditValue ?? null,
            admin_fee_pct: it.adminFeePct ?? null,
            contemplated: !!it.contemplated,
            lances: Array.isArray(it.lances) ? it.lances : [],
            principal: it.principal ?? null,
            monthly_rate_pct: it.monthlyRatePct ?? null,
            category_id: it.category || 'outros',
            total_amount: Math.max(0, Number(it.totalAmount) || 0),
            monthly_amount: Math.max(0, Number(it.monthlyAmount) || 0),
            total_installments: Math.min(360, Math.max(1, parseInt(it.totalInstallments, 10) || 1)),
            start_year: parseInt(it.startYear, 10) || new Date().getFullYear(),
            start_month: Math.min(11, Math.max(0, parseInt(it.startMonth, 10) || 0)),
            due_day: Math.min(28, Math.max(1, parseInt(it.dueDay, 10) || 10)),
            tx_date: String(it.date || getTodayDate()).slice(0, 10),
            tx_time: String(it.time || '12:00'),
            paid_indices: Array.isArray(it.paidIndices) ? it.paidIndices : [],
            initial_paid_count: Number(it.initialPaidCount) || 0,
            notes: String(it.notes || '').trim(),
            attachments: [],
            created_by: ctx.userId,
            created_by_name: it.createdByName || ctx.displayName
          };
        });
        const { error } = await sb.from('installments').insert(instRows);
        if (error) return fail(error);
        addedInst = instRows.length;
      }

      // 5) Lançamentos
      let addedTx = 0;
      if (raw.transactions.length) {
        const txRows = raw.transactions
          .filter(t => Number(t.amount) > 0)
          .map(t => ({
            household_id: ctx.householdId,
            kind: t.kind === 'income' ? 'income' : 'expense',
            title: String(t.title || 'Lançamento').trim(),
            category_id: t.category || 'outros',
            amount: Number(t.amount),
            tx_date: String(t.date || getTodayDate()).slice(0, 10),
            tx_time: String(t.time || '12:00'),
            method: String(t.method || 'PIX'),
            status: t.status === 'pendente' ? 'pendente' : 'pago',
            notes: String(t.notes || '').trim(),
            attachments: [],
            created_by: ctx.userId,
            created_by_name: t.createdByName || ctx.displayName
          }));
        if (txRows.length) {
          const { error } = await sb.from('transactions').insert(txRows);
          if (error) return fail(error);
          addedTx = txRows.length;
        }
      }

      return ok({ addedCards, addedInst, addedTx });
    } catch (err) {
      return fail(err);
    }
  }
};
