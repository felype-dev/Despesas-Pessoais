-- =============================================================================
-- Despesas Pessoais — Esquema oficial do banco Supabase (100% idempotente)
-- =============================================================================
-- Como usar:
-- 1. No painel do Supabase, abra "SQL Editor" -> "New query"
-- 2. Cole TODO este arquivo e clique em "Run"
-- 3. Pode executar novamente no futuro sem perder nenhum dado
-- =============================================================================

create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. TABELAS
-- -----------------------------------------------------------------------------
create table if not exists public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null default 'Nossa Casa',
  cycle_start_day int not null default 1 check (cycle_start_day between 1 and 28),
  show_cents boolean not null default true,
  reminders_enabled boolean not null default true,
  reminder_days int not null default 3 check (reminder_days between 0 and 30),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.household_members (
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null default 'Membro',
  email text not null default '',
  role text not null default 'member' check (role in ('owner', 'member')),
  joined_at timestamptz not null default now(),
  primary key (household_id, user_id),
  unique (user_id)
);

create table if not exists public.household_invites (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  code text not null unique,
  created_by uuid references auth.users(id) on delete set null,
  expires_at timestamptz not null,
  revoked boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.cards (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  name text not null,
  last4 text not null default '0000',
  credit_limit numeric(14,2) not null default 0 check (credit_limit >= 0),
  closing_day int not null default 5 check (closing_day between 1 and 28),
  due_day int not null default 12 check (due_day between 1 and 28),
  created_at timestamptz not null default now()
);

create table if not exists public.categories (
  id text not null,
  household_id uuid not null references public.households(id) on delete cascade,
  label text not null,
  color text not null default 'var(--chart-1)',
  is_system boolean not null default false,
  sort_order int not null default 100,
  created_at timestamptz not null default now(),
  primary key (household_id, id)
);

create table if not exists public.transactions (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  kind text not null default 'expense' check (kind in ('expense', 'income')),
  title text not null,
  category_id text not null default 'outros',
  amount numeric(14,2) not null check (amount > 0),
  tx_date date not null default current_date,
  tx_time text not null default '12:00',
  method text not null default 'PIX',
  status text not null default 'pago' check (status in ('pago', 'pendente')),
  notes text not null default '',
  attachments jsonb not null default '[]'::jsonb,
  created_by uuid references auth.users(id) on delete set null,
  created_by_name text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.installments (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  source_type text not null check (source_type in ('card', 'consortium', 'loan', 'other')),
  title text not null,
  subtitle text not null default '',
  card_id uuid references public.cards(id) on delete restrict,
  creditor text,
  administrator text,
  bank text,
  credit_value numeric(14,2),
  admin_fee_pct numeric(8,4),
  contemplated boolean not null default false,
  lances jsonb not null default '[]'::jsonb,
  principal numeric(14,2),
  monthly_rate_pct numeric(8,4),
  category_id text not null default 'outros',
  total_amount numeric(14,2) not null check (total_amount >= 0),
  monthly_amount numeric(14,2) not null check (monthly_amount >= 0),
  total_installments int not null check (total_installments between 1 and 360),
  start_year int not null,
  start_month int not null check (start_month between 0 and 11),
  due_day int not null default 10 check (due_day between 1 and 28),
  tx_date date not null default current_date,
  tx_time text not null default '12:00',
  paid_indices jsonb not null default '[]'::jsonb,
  initial_paid_count int not null default 0,
  notes text not null default '',
  attachments jsonb not null default '[]'::jsonb,
  created_by uuid references auth.users(id) on delete set null,
  created_by_name text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_transactions_household_date on public.transactions (household_id, tx_date desc);
create index if not exists idx_transactions_household_created on public.transactions (household_id, created_at desc);
create index if not exists idx_installments_household_created on public.installments (household_id, created_at desc);
create index if not exists idx_cards_household on public.cards (household_id);
create index if not exists idx_invites_household on public.household_invites (household_id, revoked, expires_at);

-- -----------------------------------------------------------------------------
-- 2. FUNÇÃO AUXILIAR RLS (evita recursão infinita)
-- -----------------------------------------------------------------------------
create or replace function public.my_household_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select hm.household_id
  from public.household_members hm
  where hm.user_id = auth.uid()
  limit 1;
$$;

revoke all on function public.my_household_id() from public;
grant execute on function public.my_household_id() to authenticated;

-- -----------------------------------------------------------------------------
-- 3. ROW LEVEL SECURITY (RLS) EM TODAS AS TABELAS
-- -----------------------------------------------------------------------------
alter table public.households enable row level security;
alter table public.household_members enable row level security;
alter table public.household_invites enable row level security;
alter table public.cards enable row level security;
alter table public.categories enable row level security;
alter table public.transactions enable row level security;
alter table public.installments enable row level security;

-- Permissões explícitas de tabela (obrigatório em projetos Supabase recentes)
grant usage on schema public to authenticated;
revoke all on table
  public.households,
  public.household_members,
  public.household_invites,
  public.cards,
  public.categories,
  public.transactions,
  public.installments
from anon;

grant select, update on table public.households to authenticated;
grant select on table public.household_members to authenticated;
grant select on table public.household_invites to authenticated;
grant select, insert, update, delete on table public.cards to authenticated;
grant select, insert, update, delete on table public.categories to authenticated;
grant select, insert, update, delete on table public.transactions to authenticated;
grant select, insert, update, delete on table public.installments to authenticated;

-- households
drop policy if exists "households_select_own" on public.households;
create policy "households_select_own" on public.households
  for select to authenticated
  using (id = public.my_household_id());

drop policy if exists "households_update_own" on public.households;
create policy "households_update_own" on public.households
  for update to authenticated
  using (id = public.my_household_id())
  with check (id = public.my_household_id());

-- household_members
drop policy if exists "members_select_own" on public.household_members;
create policy "members_select_own" on public.household_members
  for select to authenticated
  using (household_id = public.my_household_id());

-- household_invites
drop policy if exists "invites_select_own" on public.household_invites;
create policy "invites_select_own" on public.household_invites
  for select to authenticated
  using (household_id = public.my_household_id());

-- cards
drop policy if exists "cards_all_own" on public.cards;
create policy "cards_all_own" on public.cards
  for all to authenticated
  using (household_id = public.my_household_id())
  with check (household_id = public.my_household_id());

-- categories
drop policy if exists "categories_all_own" on public.categories;
create policy "categories_all_own" on public.categories
  for all to authenticated
  using (household_id = public.my_household_id())
  with check (household_id = public.my_household_id());

-- transactions
drop policy if exists "transactions_all_own" on public.transactions;
create policy "transactions_all_own" on public.transactions
  for all to authenticated
  using (household_id = public.my_household_id())
  with check (household_id = public.my_household_id());

-- installments
drop policy if exists "installments_all_own" on public.installments;
create policy "installments_all_own" on public.installments
  for all to authenticated
  using (household_id = public.my_household_id())
  with check (household_id = public.my_household_id());

-- -----------------------------------------------------------------------------
-- 4. FUNÇÕES RPC DE FAMÍLIA E CONVITES (com bloqueio contra estranhos)
-- -----------------------------------------------------------------------------
create or replace function public.has_any_household()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.households);
$$;

revoke all on function public.has_any_household() from public;
grant execute on function public.has_any_household() to authenticated;

create or replace function public.bootstrap_household(
  p_name text default 'Nossa Casa',
  p_display_name text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_existing uuid;
  v_hid uuid;
  v_email text;
  v_name text;
begin
  if v_uid is null then
    raise exception 'Você precisa estar conectado para criar o espaço da família.';
  end if;

  select household_id into v_existing
  from public.household_members
  where user_id = v_uid
  limit 1;

  if v_existing is not null then
    return v_existing;
  end if;

  -- Evita condição de corrida se dois usuários tentarem criar a primeira família ao mesmo tempo
  perform pg_advisory_xact_lock(728391045);

  -- Bloqueio contra estranhos: apenas a primeira família pode ser criada sem convite
  if exists (select 1 from public.households) then
    raise exception 'Este aplicativo já possui uma família cadastrada. Peça o código de convite para entrar.';
  end if;

  select
    coalesce(u.email, ''),
    coalesce(nullif(trim(p_display_name), ''), nullif(trim(u.raw_user_meta_data->>'display_name'), ''), split_part(coalesce(u.email, 'Membro'), '@', 1))
  into v_email, v_name
  from auth.users u
  where u.id = v_uid;

  insert into public.households (name, created_by)
  values (coalesce(nullif(trim(p_name), ''), 'Nossa Casa'), v_uid)
  returning id into v_hid;

  insert into public.household_members (household_id, user_id, display_name, email, role)
  values (v_hid, v_uid, coalesce(nullif(v_name, ''), 'Administrador'), coalesce(v_email, ''), 'owner');

  insert into public.categories (household_id, id, label, color, is_system, sort_order) values
    (v_hid, 'alimentacao', 'Alimentação', 'var(--chart-1)', false, 1),
    (v_hid, 'moradia', 'Moradia', 'var(--chart-2)', false, 2),
    (v_hid, 'transporte', 'Transporte', 'var(--chart-3)', false, 3),
    (v_hid, 'eletronicos', 'Eletrônicos', 'var(--chart-4)', false, 4),
    (v_hid, 'saude', 'Saúde', 'var(--chart-5)', false, 5),
    (v_hid, 'lazer', 'Lazer', 'var(--chart-6)', false, 6),
    (v_hid, 'consorcio', 'Consórcio', 'var(--chart-2)', true, 7),
    (v_hid, 'emprestimo', 'Empréstimo', 'var(--chart-5)', true, 8),
    (v_hid, 'educacao', 'Educação', 'var(--chart-3)', false, 9),
    (v_hid, 'receita', 'Receita', 'var(--success)', true, 10),
    (v_hid, 'outros', 'Outros', 'var(--muted-foreground)', true, 11)
  on conflict (household_id, id) do nothing;

  return v_hid;
end;
$$;

revoke all on function public.bootstrap_household(text, text) from public;
grant execute on function public.bootstrap_household(text, text) to authenticated;

create or replace function public.generate_invite_code(p_hours int default 48)
returns table(code text, expires_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_hid uuid := public.my_household_id();
  v_raw text;
  v_code text;
  v_exp timestamptz;
begin
  if v_uid is null or v_hid is null then
    raise exception 'Você precisa fazer parte de uma família para gerar convites.';
  end if;

  update public.household_invites
  set revoked = true
  where household_id = v_hid and revoked = false;

  v_raw := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
  v_code := substr(v_raw, 1, 4) || '-' || substr(v_raw, 5, 4) || '-' || substr(v_raw, 9, 4);
  v_exp := now() + make_interval(hours => greatest(1, least(168, coalesce(p_hours, 48))));

  insert into public.household_invites (household_id, code, created_by, expires_at, revoked)
  values (v_hid, v_code, v_uid, v_exp, false);

  return query select v_code, v_exp;
end;
$$;

revoke all on function public.generate_invite_code(int) from public;
grant execute on function public.generate_invite_code(int) to authenticated;

create or replace function public.revoke_invites()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hid uuid := public.my_household_id();
begin
  if v_hid is null then
    raise exception 'Família não encontrada.';
  end if;

  update public.household_invites
  set revoked = true
  where household_id = v_hid and revoked = false;
end;
$$;

revoke all on function public.revoke_invites() from public;
grant execute on function public.revoke_invites() to authenticated;

create or replace function public.join_household_by_code(
  p_code text,
  p_display_name text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_existing uuid;
  v_clean text;
  v_inv record;
  v_email text;
  v_name text;
begin
  if v_uid is null then
    raise exception 'Você precisa estar conectado para entrar com um convite.';
  end if;

  select household_id into v_existing
  from public.household_members
  where user_id = v_uid
  limit 1;

  if v_existing is not null then
    return v_existing;
  end if;

  v_clean := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  if length(v_clean) <> 12 then
    raise exception 'Código de convite inválido. Use o formato XXXX-XXXX-XXXX.';
  end if;
  v_clean := substr(v_clean, 1, 4) || '-' || substr(v_clean, 5, 4) || '-' || substr(v_clean, 9, 4);

  select * into v_inv
  from public.household_invites
  where code = v_clean
    and revoked = false
    and expires_at > now()
  limit 1;

  if not found then
    raise exception 'Convite inválido, expirado ou já revogado. Peça um novo código.';
  end if;

  select
    coalesce(u.email, ''),
    coalesce(nullif(trim(p_display_name), ''), nullif(trim(u.raw_user_meta_data->>'display_name'), ''), split_part(coalesce(u.email, 'Membro'), '@', 1))
  into v_email, v_name
  from auth.users u
  where u.id = v_uid;

  insert into public.household_members (household_id, user_id, display_name, email, role)
  values (v_inv.household_id, v_uid, coalesce(nullif(v_name, ''), 'Membro'), coalesce(v_email, ''), 'member');

  return v_inv.household_id;
end;
$$;

revoke all on function public.join_household_by_code(text, text) from public;
grant execute on function public.join_household_by_code(text, text) to authenticated;

create or replace function public.remove_household_member(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_hid uuid := public.my_household_id();
  v_role text;
begin
  if v_uid is null or v_hid is null then
    raise exception 'Sem permissão.';
  end if;

  select role into v_role
  from public.household_members
  where household_id = v_hid and user_id = v_uid;

  if v_role <> 'owner' then
    raise exception 'Apenas o administrador da família pode remover membros.';
  end if;

  if p_user_id = v_uid then
    raise exception 'O administrador não pode remover a própria conta.';
  end if;

  delete from public.household_members
  where household_id = v_hid and user_id = p_user_id;
end;
$$;

revoke all on function public.remove_household_member(uuid) from public;
grant execute on function public.remove_household_member(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- 5. STORAGE PRIVADO PARA COMPROVANTES (limite 5 MB por arquivo)
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('comprovantes', 'comprovantes', false, 5242880)
on conflict (id) do update
  set public = false,
      file_size_limit = 5242880;

drop policy if exists "comprovantes_select_own" on storage.objects;
create policy "comprovantes_select_own" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'comprovantes'
    and (storage.foldername(name))[1] = public.my_household_id()::text
  );

drop policy if exists "comprovantes_insert_own" on storage.objects;
create policy "comprovantes_insert_own" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'comprovantes'
    and (storage.foldername(name))[1] = public.my_household_id()::text
  );

drop policy if exists "comprovantes_delete_own" on storage.objects;
create policy "comprovantes_delete_own" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'comprovantes'
    and (storage.foldername(name))[1] = public.my_household_id()::text
  );

-- -----------------------------------------------------------------------------
-- 6. REALTIME (sincronização automática entre os celulares)
-- -----------------------------------------------------------------------------
do $$
declare
  t text;
  tables text[] := array['households', 'household_members', 'cards', 'categories', 'transactions', 'installments'];
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array tables loop
      if not exists (
        select 1
        from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = t
      ) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end;
$$;
