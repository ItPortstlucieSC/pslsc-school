-- PSLSC Soccer School · inscripciones y pagos (PayPal). Base Supabase "pslsc".
-- Se puede correr más de una vez, también si ya se había corrido la primera versión (nov 2026). Ver docs/payments.md.
--
-- Seguridad:
--   - Todas las tablas con RLS activo y SIN policies, y sin permisos para anon/authenticated: la clave pública no
--     puede leer ni escribir nada. Solo el servidor (service_role) accede.
--   - Un pago solo se registra por school_record_payment: bloquea la fila, valida el monto y es idempotente.

-- 1) Inscripciones ----------------------------------------------------------------------------------------------
-- status: pending   formulario completo, todavía sin pagar
--         active    matrícula cobrada, faltan cuotas        paid      todo cobrado
--         past_due  falló una cuota                         cancelled el padre cortó los pagos antes de terminar
--         failed · expired (nunca pagó) · review (algo no coincidió: mirar a mano) · refunded · reversed (contracargo)
create table if not exists public.school_registrations (
  id                uuid primary key default gen_random_uuid(),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  status            text not null default 'pending',
  parent_first_name text not null check (length(parent_first_name) between 1 and 60),
  parent_last_name  text not null check (length(parent_last_name) between 1 and 60),
  parent_email      text not null check (length(parent_email) <= 254 and parent_email = lower(parent_email)),
  parent_phone      text check (parent_phone is null or parent_phone ~ '^\+?[0-9]{10,15}$'),
  zip               text not null check (zip ~ '^[0-9]{5}$'),
  children          jsonb not null check (jsonb_typeof(children) = 'array' and jsonb_array_length(children) between 1 and 10),
  consent           jsonb not null,
  utm               jsonb not null default '{}'::jsonb,
  client_ip         text,
  user_agent        text,
  paypal_order_id   text unique,
  paid_at           timestamptz
);
alter table public.school_registrations
  add column if not exists program                text not null default 'soccer-school-2027',
  add column if not exists plan                   text check (plan in ('full', 'installments', 'month')),
  add column if not exists amount_cents           integer,   -- lo que se cobra hoy (total o matrícula)
  add column if not exists total_cents            integer,
  add column if not exists installment_cents      integer not null default 0,
  add column if not exists installment_count      integer not null default 0,
  add column if not exists paid_cents             integer not null default 0,
  add column if not exists currency               text not null default 'USD',
  add column if not exists paypal_subscription_id text unique,
  add column if not exists ac_synced_status       text;       -- último estado que llegó a ActiveCampaign
-- Restos de la primera versión
alter table public.school_registrations
  alter column amount_cents drop not null,
  drop column if exists product, drop column if exists marketing, drop column if exists paypal_capture_id;
alter table public.school_registrations drop constraint if exists school_registrations_plan_check;
alter table public.school_registrations add constraint school_registrations_plan_check check (plan in ('full', 'installments', 'month'));
alter table public.school_registrations drop constraint if exists school_registrations_status_check;
alter table public.school_registrations add constraint school_registrations_status_check
  check (status in ('pending', 'active', 'paid', 'past_due', 'cancelled', 'failed', 'expired', 'review', 'refunded', 'reversed'));
create index if not exists school_registrations_status_created on public.school_registrations (status, created_at);
create index if not exists school_registrations_email on public.school_registrations (parent_email);

-- 2) Cobros: uno por cada pago que confirmó PayPal (el ID de PayPal evita contarlo dos veces) ---------------------
create table if not exists public.school_payments (
  paypal_id       text primary key,
  created_at      timestamptz not null default now(),
  registration_id uuid not null references public.school_registrations (id) on delete restrict,
  amount_cents    integer not null,
  currency        text not null,
  status          text not null check (status in ('completed', 'mismatch', 'refunded', 'reversed')),
  source          text not null
);
create index if not exists school_payments_reg on public.school_payments (registration_id);

-- 3) Historial (auditoría) ---------------------------------------------------------------------------------------
create table if not exists public.school_payment_events (
  id              bigint generated always as identity primary key,
  created_at      timestamptz not null default now(),
  registration_id uuid not null references public.school_registrations (id) on delete cascade,
  source          text not null,           -- create | confirm | webhook | reconcile
  from_status     text,
  to_status       text,
  result          text not null,
  payload         jsonb
);
create index if not exists school_payment_events_reg on public.school_payment_events (registration_id, created_at);

-- 4) Webhooks procesados, rate limit y ajustes (ID del plan de PayPal) ---------------------------------------------
create table if not exists public.school_webhook_events (
  event_id     text primary key,
  event_type   text not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  attempts     integer not null default 1
);
create table if not exists public.school_rate_limits (
  key          text not null,
  window_start timestamptz not null,
  hits         integer not null default 0,
  primary key (key, window_start)
);
create table if not exists public.school_settings (
  key   text primary key,
  value text not null
);

-- Cerrar todo a la clave pública
alter table public.school_registrations  enable row level security;
alter table public.school_payments       enable row level security;
alter table public.school_payment_events enable row level security;
alter table public.school_webhook_events enable row level security;
alter table public.school_rate_limits    enable row level security;
alter table public.school_settings       enable row level security;
revoke all on public.school_registrations, public.school_payments, public.school_payment_events,
              public.school_webhook_events, public.school_rate_limits, public.school_settings from anon, authenticated;

create or replace function public.school_touch_updated_at() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists school_registrations_touch on public.school_registrations;
create trigger school_registrations_touch before update on public.school_registrations
  for each row execute function public.school_touch_updated_at();

-- Funciones ----------------------------------------------------------------------------------------------------

drop function if exists public.school_mark_paid(uuid, text, text, integer, text, text, jsonb);

-- Registra un cobro confirmado por PayPal y actualiza la inscripción, todo junto.
--   recorded   cobro nuevo    duplicate  ya estaba (no suma)    mismatch  monto o moneda que no corresponde
--   conflict   ese cobro es de otra inscripción                 not_found
create or replace function public.school_record_payment(
  p_registration_id uuid, p_paypal_id text, p_amount_cents integer, p_currency text, p_source text
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r public.school_registrations%rowtype;
  v_owner uuid;
  v_result text;
  v_status text;
  v_paid integer;
begin
  select * into r from public.school_registrations where id = p_registration_id for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  v_status := r.status;

  select registration_id into v_owner from public.school_payments where paypal_id = p_paypal_id;
  if found then
    v_result := case when v_owner = r.id then 'duplicate' else 'conflict' end;
    return jsonb_build_object('result', v_result, 'status', r.status);
  end if;

  if r.plan is null or p_currency <> r.currency
     or r.paid_cents + p_amount_cents > r.total_cents
     or p_amount_cents <> (case when r.paid_cents = 0 then r.amount_cents else r.installment_cents end) then
    -- La plata entró pero no coincide con lo cotizado: queda para revisar a mano, nunca se da por pagado.
    v_result := 'mismatch';
    if r.status not in ('refunded', 'reversed') then v_status := 'review'; end if;
    insert into public.school_payments (paypal_id, registration_id, amount_cents, currency, status, source)
    values (p_paypal_id, r.id, p_amount_cents, p_currency, 'mismatch', left(p_source, 20));
  else
    v_result := 'recorded';
    v_paid := r.paid_cents + p_amount_cents;
    if r.status not in ('review', 'refunded', 'reversed') then
      v_status := case when v_paid >= r.total_cents then 'paid' else 'active' end;
    end if;
    insert into public.school_payments (paypal_id, registration_id, amount_cents, currency, status, source)
    values (p_paypal_id, r.id, p_amount_cents, p_currency, 'completed', left(p_source, 20));
    update public.school_registrations
       set paid_cents = v_paid, paid_at = case when v_paid >= r.total_cents then now() else paid_at end
     where id = r.id;
  end if;

  update public.school_registrations set status = v_status where id = r.id;
  insert into public.school_payment_events (registration_id, source, from_status, to_status, result, payload)
  values (r.id, left(p_source, 20), r.status, v_status, v_result, jsonb_build_object('paypal_id', p_paypal_id, 'amount_cents', p_amount_cents));
  return jsonb_build_object('result', v_result, 'status', v_status);
end $$;

-- Reembolso o contracargo. Pago único devuelto entero -> refunded/reversed; cualquier otro caso -> review.
create or replace function public.school_reverse_payment(p_paypal_id text, p_to text, p_amount_cents integer, p_source text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  p public.school_payments%rowtype;
  r public.school_registrations%rowtype;
  v_status text;
begin
  if p_to not in ('refunded', 'reversed') then raise exception 'estado no permitido: %', p_to; end if;
  select * into p from public.school_payments where paypal_id = p_paypal_id;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  select * into r from public.school_registrations where id = p.registration_id for update;
  v_status := case when r.installment_count = 0 and coalesce(p_amount_cents, p.amount_cents) >= p.amount_cents then p_to else 'review' end;
  update public.school_payments set status = p_to where paypal_id = p_paypal_id;
  update public.school_registrations set status = v_status where id = r.id;
  insert into public.school_payment_events (registration_id, source, from_status, to_status, result, payload)
  values (r.id, left(p_source, 20), r.status, v_status, p_to, jsonb_build_object('paypal_id', p_paypal_id, 'amount_cents', p_amount_cents));
  return jsonb_build_object('result', 'updated', 'registration_id', r.id, 'status', v_status);
end $$;

-- Cambia el estado solo si el actual está en p_from (transiciones controladas).
create or replace function public.school_set_status(
  p_registration_id uuid, p_from text[], p_to text, p_source text, p_payload jsonb default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_old text;
  v_result text;
begin
  if p_to not in ('failed', 'expired', 'review', 'past_due', 'cancelled') then
    raise exception 'transición no permitida: %', p_to;   -- active / paid solo por school_record_payment
  end if;
  select status into v_old from public.school_registrations where id = p_registration_id for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if v_old <> all (p_from) then return jsonb_build_object('result', 'unchanged', 'status', v_old); end if;
  update public.school_registrations set status = p_to where id = p_registration_id;
  insert into public.school_payment_events (registration_id, source, from_status, to_status, result, payload)
  values (p_registration_id, left(p_source, 20), v_old, p_to, 'updated', p_payload);
  return jsonb_build_object('result', 'updated', 'status', p_to);
end $$;

-- Webhooks: 'new' la primera vez, 'retry' si llegó antes y no terminó, 'done' si ya se procesó.
create or replace function public.school_webhook_begin(p_event_id text, p_event_type text) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_processed timestamptz; v_attempts integer;
begin
  insert into public.school_webhook_events (event_id, event_type) values (left(p_event_id, 100), left(p_event_type, 100))
  on conflict (event_id) do update set attempts = school_webhook_events.attempts + 1
  returning processed_at, attempts into v_processed, v_attempts;
  if v_processed is not null then return 'done'; end if;
  return case when v_attempts > 1 then 'retry' else 'new' end;
end $$;

create or replace function public.school_webhook_done(p_event_id text) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.school_webhook_events set processed_at = now() where event_id = left(p_event_id, 100) and processed_at is null
$$;

-- Rate limit de ventana fija. true = permitido. Limpia ventanas viejas de a poco.
create or replace function public.school_rate_limit(p_key text, p_limit integer, p_window_seconds integer) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_window timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  v_hits integer;
begin
  insert into public.school_rate_limits (key, window_start, hits) values (left(p_key, 300), v_window, 1)
  on conflict (key, window_start) do update set hits = school_rate_limits.hits + 1
  returning hits into v_hits;
  if random() < 0.01 then
    delete from public.school_rate_limits where window_start < now() - interval '1 day';
  end if;
  return v_hits <= p_limit;
end $$;

-- Solo el servidor (service_role) puede ejecutar estas funciones.
do $$
declare f text;
begin
  foreach f in array array[
    'school_record_payment(uuid, text, integer, text, text)',
    'school_reverse_payment(text, text, integer, text)',
    'school_set_status(uuid, text[], text, text, jsonb)',
    'school_webhook_begin(text, text)',
    'school_webhook_done(text)',
    'school_rate_limit(text, integer, integer)',
    'school_touch_updated_at()'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
grant all on public.school_registrations, public.school_payments, public.school_payment_events,
             public.school_webhook_events, public.school_rate_limits, public.school_settings to service_role;
