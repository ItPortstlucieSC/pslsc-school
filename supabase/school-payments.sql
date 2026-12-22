-- PSLSC Soccer School · inscripciones y pagos (PayPal). Base Supabase "pslsc".
-- Se puede correr más de una vez (idempotente). Ver docs/payments.md.
--
-- Seguridad:
--   - Todas las tablas con RLS activo y SIN policies, y sin permisos para anon/authenticated: la clave pública no
--     puede leer ni escribir nada. Solo el servidor (service_role) accede.
--   - Las funciones que cambian estados de pago son atómicas (bloquean la fila) y solo las ejecuta service_role.
--   - Datos de menores: guardar lo mínimo necesario (nombre y fecha de nacimiento).

-- 1) Inscripciones ----------------------------------------------------------------------------------------------
create table if not exists public.school_registrations (
  id                uuid primary key default gen_random_uuid(),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  status            text not null default 'pending'
                    check (status in ('pending', 'paid', 'failed', 'expired', 'review', 'refunded', 'reversed')),
  product           text not null check (length(product) <= 60),
  amount_cents      integer not null check (amount_cents > 0 and amount_cents <= 1000000),
  currency          text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  parent_first_name text not null check (length(parent_first_name) between 1 and 60),
  parent_last_name  text not null check (length(parent_last_name) between 1 and 60),
  parent_email      text not null check (length(parent_email) <= 254 and parent_email = lower(parent_email)),
  parent_phone      text check (parent_phone is null or parent_phone ~ '^\+?[0-9]{10,15}$'),
  zip               text not null check (zip ~ '^[0-9]{5}$'),
  children          jsonb not null check (jsonb_typeof(children) = 'array' and jsonb_array_length(children) between 1 and 10),
  consent           jsonb not null,
  marketing         boolean not null default false,
  utm               jsonb not null default '{}'::jsonb,
  client_ip         text,
  user_agent        text,
  paypal_order_id   text unique,
  paypal_capture_id text unique,
  paid_at           timestamptz
);
create index if not exists school_registrations_status_created on public.school_registrations (status, created_at);
create index if not exists school_registrations_email on public.school_registrations (parent_email);

-- 2) Historial de cada cambio de estado de pago (auditoría) -------------------------------------------------------
create table if not exists public.school_payment_events (
  id              bigint generated always as identity primary key,
  created_at      timestamptz not null default now(),
  registration_id uuid not null references public.school_registrations (id) on delete cascade,
  source          text not null,           -- create | capture | webhook | reconcile
  from_status     text,
  to_status       text,
  result          text not null,
  payload         jsonb
);
create index if not exists school_payment_events_reg on public.school_payment_events (registration_id, created_at);

-- 3) Webhooks procesados (idempotencia) ------------------------------------------------------------------------
create table if not exists public.school_webhook_events (
  event_id     text primary key,
  event_type   text not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  attempts     integer not null default 1
);

-- 4) Rate limit (ventana fija por clave) -----------------------------------------------------------------------
create table if not exists public.school_rate_limits (
  key          text not null,
  window_start timestamptz not null,
  hits         integer not null default 0,
  primary key (key, window_start)
);

-- Cerrar todo a la clave pública
alter table public.school_registrations  enable row level security;
alter table public.school_payment_events enable row level security;
alter table public.school_webhook_events enable row level security;
alter table public.school_rate_limits    enable row level security;
revoke all on public.school_registrations, public.school_payment_events, public.school_webhook_events,
              public.school_rate_limits from anon, authenticated;

-- updated_at automático
create or replace function public.school_touch_updated_at() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists school_registrations_touch on public.school_registrations;
create trigger school_registrations_touch before update on public.school_registrations
  for each row execute function public.school_touch_updated_at();

-- Funciones ----------------------------------------------------------------------------------------------------

-- Marca pagada de forma atómica. Reglas:
--   - Solo desde 'pending' (o 'expired', por si PayPal cobró tarde algo que la conciliación ya había vencido).
--   - El order ID tiene que coincidir con el guardado, y el monto/moneda con lo cotizado.
--   - Idempotente: si ya está pagada con la MISMA captura devuelve 'already_paid'; con otra captura, 'conflict'.
create or replace function public.school_mark_paid(
  p_registration_id uuid, p_order_id text, p_capture_id text, p_amount_cents integer, p_currency text,
  p_source text, p_payload jsonb default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r public.school_registrations%rowtype;
  v_result text;
begin
  select * into r from public.school_registrations where id = p_registration_id for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;

  if r.status = 'paid' then
    v_result := case when r.paypal_capture_id = p_capture_id then 'already_paid' else 'conflict' end;
  elsif r.status not in ('pending', 'expired') then
    v_result := 'conflict';
  elsif r.paypal_order_id is distinct from p_order_id then
    v_result := 'conflict';
  elsif r.amount_cents <> p_amount_cents or r.currency <> p_currency then
    v_result := 'amount_mismatch';
  else
    update public.school_registrations
       set status = 'paid', paypal_capture_id = p_capture_id, paid_at = now()
     where id = p_registration_id;
    v_result := 'paid';
  end if;

  insert into public.school_payment_events (registration_id, source, from_status, to_status, result, payload)
  values (p_registration_id, left(p_source, 20), r.status, case when v_result = 'paid' then 'paid' else r.status end, v_result, p_payload);
  return jsonb_build_object('result', v_result);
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
  if p_to not in ('failed', 'expired', 'review', 'refunded', 'reversed') then
    raise exception 'transición no permitida: %', p_to;   -- 'paid' solo por school_mark_paid
  end if;
  select status into v_old from public.school_registrations where id = p_registration_id for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if v_old = any (p_from) then
    update public.school_registrations set status = p_to where id = p_registration_id;
    v_result := 'updated';
  else
    v_result := 'unchanged';
  end if;
  insert into public.school_payment_events (registration_id, source, from_status, to_status, result, payload)
  values (p_registration_id, left(p_source, 20), v_old, case when v_result = 'updated' then p_to else v_old end, v_result, p_payload);
  return jsonb_build_object('result', v_result);
end $$;

-- Webhooks: 'new' la primera vez, 'retry' si llegó antes y no terminó, 'done' si ya se procesó.
create or replace function public.school_webhook_begin(p_event_id text, p_event_type text) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_processed timestamptz;
begin
  insert into public.school_webhook_events (event_id, event_type) values (left(p_event_id, 100), left(p_event_type, 100))
  on conflict (event_id) do update set attempts = school_webhook_events.attempts + 1
  returning processed_at into v_processed;
  if v_processed is not null then return 'done'; end if;
  return case when (select attempts from public.school_webhook_events where event_id = left(p_event_id, 100)) > 1
              then 'retry' else 'new' end;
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
revoke all on function public.school_mark_paid(uuid, text, text, integer, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.school_set_status(uuid, text[], text, text, jsonb) from public, anon, authenticated;
revoke all on function public.school_webhook_begin(text, text) from public, anon, authenticated;
revoke all on function public.school_webhook_done(text) from public, anon, authenticated;
revoke all on function public.school_rate_limit(text, integer, integer) from public, anon, authenticated;
revoke all on function public.school_touch_updated_at() from public, anon, authenticated;
grant execute on function public.school_mark_paid(uuid, text, text, integer, text, text, jsonb) to service_role;
grant execute on function public.school_set_status(uuid, text[], text, text, jsonb) to service_role;
grant execute on function public.school_webhook_begin(text, text) to service_role;
grant execute on function public.school_webhook_done(text) to service_role;
grant execute on function public.school_rate_limit(text, integer, integer) to service_role;
grant all on public.school_registrations, public.school_payment_events, public.school_webhook_events,
             public.school_rate_limits to service_role;
