create schema if not exists extensions;
create schema if not exists vault;
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
create extension if not exists supabase_vault with schema vault;

create table if not exists public.swiftreach_runtime_settings (
  singleton boolean primary key default true check (singleton),
  settings jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.swiftreach_optouts (
  phone text primary key,
  created_at timestamptz not null default now()
);

create table if not exists public.swiftreach_routes (
  phone text primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  updated_at timestamptz not null default now()
);

create table if not exists public.swiftreach_messages (
  id text primary key,
  ts bigint not null,
  user_id uuid not null references public.profiles(id) on delete cascade,
  api_id text,
  channel text not null check (channel in ('sms', 'whatsapp')),
  phone text not null,
  direction text not null check (direction in ('in', 'out')),
  text text,
  media_url text,
  provider_id text,
  status text not null,
  error text,
  job_id text,
  auto boolean not null default false,
  agent boolean not null default false
);
create index if not exists swiftreach_messages_user_channel_ts_idx
  on public.swiftreach_messages (user_id, channel, ts desc);
create index if not exists swiftreach_messages_provider_idx
  on public.swiftreach_messages (api_id, provider_id) where provider_id is not null;

create table if not exists public.swiftreach_conversations (
  user_id uuid not null references public.profiles(id) on delete cascade,
  phone text not null,
  channel text not null check (channel in ('sms', 'whatsapp')),
  handover boolean not null default false,
  read_ts bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, phone, channel)
);

create table if not exists public.swiftreach_logs (
  id text primary key,
  t bigint not null,
  user_id uuid references public.profiles(id) on delete set null,
  st text,
  ch text,
  data jsonb not null
);
create index if not exists swiftreach_logs_user_time_idx
  on public.swiftreach_logs (user_id, t desc);
create index if not exists swiftreach_logs_time_idx
  on public.swiftreach_logs (t desc);

create table if not exists public.swiftreach_webhook_events (
  id text primary key,
  t bigint not null,
  api_id text,
  provider text not null,
  status text not null,
  attempts integer not null default 0,
  next_at bigint,
  lease_token uuid,
  lease_until bigint,
  data jsonb not null
);
create index if not exists swiftreach_webhook_events_pending_idx
  on public.swiftreach_webhook_events (status, next_at);

create table if not exists public.swiftreach_webhook_dedupes (
  event_key text primary key,
  created_at timestamptz not null default now()
);

create table if not exists public.swiftreach_jobs (
  id text primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  status text not null check (status in ('scheduled', 'running', 'paused', 'cancelling', 'cancelled', 'completed')),
  send_at bigint not null default 0,
  payload jsonb not null,
  lease_token uuid,
  lease_until bigint,
  created bigint not null,
  updated bigint not null
);
create index if not exists swiftreach_jobs_ready_idx
  on public.swiftreach_jobs (status, send_at, lease_until, created);
create index if not exists swiftreach_jobs_user_created_idx
  on public.swiftreach_jobs (user_id, created desc);

create table if not exists public.swiftreach_audit (
  id text primary key,
  t bigint not null,
  actor text not null,
  method text not null,
  path text not null,
  status integer not null
);
create index if not exists swiftreach_audit_time_idx
  on public.swiftreach_audit (t desc);

alter table public.swiftreach_runtime_settings enable row level security;
alter table public.swiftreach_optouts enable row level security;
alter table public.swiftreach_routes enable row level security;
alter table public.swiftreach_messages enable row level security;
alter table public.swiftreach_conversations enable row level security;
alter table public.swiftreach_logs enable row level security;
alter table public.swiftreach_webhook_events enable row level security;
alter table public.swiftreach_webhook_dedupes enable row level security;
alter table public.swiftreach_jobs enable row level security;
alter table public.swiftreach_audit enable row level security;

revoke all on public.swiftreach_runtime_settings, public.swiftreach_optouts,
  public.swiftreach_routes, public.swiftreach_messages, public.swiftreach_conversations,
  public.swiftreach_logs, public.swiftreach_webhook_events, public.swiftreach_webhook_dedupes,
  public.swiftreach_jobs, public.swiftreach_audit from anon, authenticated;
grant all on public.swiftreach_runtime_settings, public.swiftreach_optouts,
  public.swiftreach_routes, public.swiftreach_messages, public.swiftreach_conversations,
  public.swiftreach_logs, public.swiftreach_webhook_events, public.swiftreach_webhook_dedupes,
  public.swiftreach_jobs, public.swiftreach_audit to service_role;

create or replace function public.enqueue_swiftreach_job(
  p_job_id text,
  p_user_id uuid,
  p_cost integer,
  p_status text,
  p_send_at bigint,
  p_payload jsonb,
  p_created bigint
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  remaining_credits integer;
begin
  if p_cost < 0 or p_status not in ('running', 'scheduled') then
    raise exception 'Invalid message job';
  end if;

  update public.profiles
  set credits = credits - p_cost
  where id = p_user_id and credits >= p_cost
  returning credits into remaining_credits;
  if not found then
    raise exception 'INSUFFICIENT_CREDITS';
  end if;

  insert into public.swiftreach_jobs (id, user_id, status, send_at, payload, created, updated)
  values (p_job_id, p_user_id, p_status, p_send_at, p_payload, p_created, p_created);

  insert into public.swiftreach_routes (phone, user_id)
  select distinct recipient->>'phone', p_user_id
  from jsonb_array_elements(coalesce(p_payload->'recipients', '[]'::jsonb)) as recipient
  where nullif(recipient->>'phone', '') is not null
  on conflict (phone) do update
  set user_id = excluded.user_id, updated_at = now();

  return remaining_credits;
end;
$$;

create or replace function public.claim_swiftreach_job(p_now bigint, p_lease_ms bigint)
returns table (job_id text, token uuid, job_status text, job_payload jsonb)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  candidate_id text;
  claim_token uuid := gen_random_uuid();
begin
  select j.id into candidate_id
  from public.swiftreach_jobs as j
  where (
    j.status = 'cancelling'
    or (j.status in ('scheduled', 'running') and j.send_at <= p_now)
  )
    and (j.lease_until is null or j.lease_until <= p_now)
  order by case when j.status = 'cancelling' then 0 else 1 end, j.send_at, j.created
    limit 1
    for update skip locked;

  if candidate_id is null then
    return;
  end if;

  return query
  update public.swiftreach_jobs as j
  set status = case when j.status = 'scheduled' then 'running' else j.status end,
      lease_token = claim_token,
      lease_until = p_now + greatest(p_lease_ms, 1000),
      updated = p_now
  where j.id = candidate_id
  returning j.id, j.lease_token, j.status, j.payload;
end;
$$;

create or replace function public.claim_swiftreach_webhook_event(p_now bigint, p_lease_ms bigint)
returns table (id text, t bigint, api_id text, provider text, status text, attempts integer,
  next_at bigint, lease_token uuid, lease_until bigint, data jsonb)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  candidate_id text;
  claim_token uuid := gen_random_uuid();
begin
  select event.id into candidate_id
  from public.swiftreach_webhook_events as event
  where event.status in ('queued', 'failed')
    and event.attempts < 5
    and event.next_at <= p_now
    and event.data ? 'ev'
    and (event.lease_until is null or event.lease_until <= p_now)
  order by event.next_at, event.t
  limit 1
  for update skip locked;

  if candidate_id is null then
    return;
  end if;

  return query
  update public.swiftreach_webhook_events as event
  set attempts = event.attempts + 1,
      lease_token = claim_token,
      lease_until = p_now + greatest(p_lease_ms, 1000)
  where event.id = candidate_id
  returning event.id, event.t, event.api_id, event.provider, event.status, event.attempts,
    event.next_at, event.lease_token, event.lease_until, event.data;
end;
$$;

create or replace function public.finish_swiftreach_webhook_event(
  p_event_id text,
  p_token uuid,
  p_status text,
  p_attempts integer,
  p_next_at bigint,
  p_data jsonb
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.swiftreach_webhook_events
  set status = p_status, attempts = p_attempts, next_at = p_next_at,
      lease_token = null, lease_until = null, data = p_data
  where id = p_event_id and lease_token = p_token;
  return found;
end;
$$;

create or replace function public.retry_swiftreach_webhook_event(p_event_id text, p_now bigint)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.swiftreach_webhook_events
  set status = 'queued', attempts = 0, next_at = p_now,
      lease_token = null, lease_until = null,
      data = jsonb_set(
        jsonb_set(
          jsonb_set(
            jsonb_set(data, '{status}', '"queued"'::jsonb),
            '{attempts}', '0'::jsonb
          ),
          '{nextAt}', to_jsonb(p_now)
        ),
        '{error}', '""'::jsonb
      )
  where id = p_event_id and status = 'failed' and data ? 'ev'
    and (lease_until is null or lease_until <= p_now);
  return found;
end;
$$;

create or replace function public.save_swiftreach_job_progress(
  p_job_id text,
  p_token uuid,
  p_payload jsonb,
  p_now bigint,
  p_lease_ms bigint
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  current_status text;
begin
  update public.swiftreach_jobs
  set payload = p_payload,
      lease_until = p_now + greatest(p_lease_ms, 1000),
      updated = p_now
  where id = p_job_id and lease_token = p_token
  returning status into current_status;
  return current_status;
end;
$$;

create or replace function public.release_swiftreach_job(p_job_id text, p_token uuid, p_now bigint)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.swiftreach_jobs
  set lease_token = null, lease_until = null, updated = p_now
  where id = p_job_id and lease_token = p_token;
$$;

create or replace function public.refund_swiftreach_credits(p_user_id uuid, p_amount integer)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.profiles
  set credits = greatest(0, credits + greatest(p_amount, 0))
  where id = p_user_id;
$$;

create or replace function public.charge_swiftreach_credits(p_user_id uuid, p_amount integer)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  remaining_credits integer;
begin
  if p_amount < 0 then
    raise exception 'Invalid credit charge';
  end if;
  update public.profiles
  set credits = credits - p_amount
  where id = p_user_id and credits >= p_amount
  returning credits into remaining_credits;
  if not found then
    raise exception 'INSUFFICIENT_CREDITS';
  end if;
  return remaining_credits;
end;
$$;

create or replace function public.act_swiftreach_job(
  p_job_id text,
  p_user_id uuid,
  p_action text,
  p_now bigint
)
returns table (job_status text, job_payload jsonb)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  current_job public.swiftreach_jobs%rowtype;
  refund integer;
begin
  select * into current_job
  from public.swiftreach_jobs
  where id = p_job_id and user_id = p_user_id
  for update;
  if not found then
    return;
  end if;

  if current_job.status in ('completed', 'cancelled') then
    return query select current_job.status, current_job.payload;
    return;
  end if;

  if p_action = 'pause' then
    update public.swiftreach_jobs set status = 'paused', updated = p_now
    where id = p_job_id and user_id = p_user_id;
  elsif p_action = 'resume' then
    update public.swiftreach_jobs set status = 'running', send_at = p_now, updated = p_now
    where id = p_job_id and user_id = p_user_id;
  elsif p_action = 'cancel' then
    if current_job.lease_until is not null and current_job.lease_until > p_now then
      update public.swiftreach_jobs set status = 'cancelling', updated = p_now
      where id = p_job_id and user_id = p_user_id;
    else
      refund := greatest(0,
        ((coalesce((current_job.payload->>'total')::integer, 0) -
          coalesce((current_job.payload->>'done')::integer, 0)) *
         jsonb_array_length(coalesce(current_job.payload->'channels', '[]'::jsonb)) -
         coalesce((current_job.payload->>'channelIndex')::integer, 0)) *
        coalesce((current_job.payload->>'seg')::integer, 1));
      update public.profiles set credits = credits + refund where id = p_user_id;
      update public.swiftreach_jobs
      set status = 'cancelled', lease_token = null, lease_until = null, updated = p_now
      where id = p_job_id and user_id = p_user_id;
    end if;
  else
    raise exception 'Unknown message job action';
  end if;

  return query
  select j.status, j.payload from public.swiftreach_jobs as j where j.id = p_job_id;
end;
$$;

create or replace function public.finish_swiftreach_job(p_job_id text, p_token uuid, p_payload jsonb, p_now bigint)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  current_job public.swiftreach_jobs%rowtype;
  refund integer;
  final_status text;
begin
  select * into current_job
  from public.swiftreach_jobs
  where id = p_job_id and lease_token = p_token
  for update;
  if not found then
    return null;
  end if;

  update public.swiftreach_jobs
  set payload = p_payload, updated = p_now
  where id = p_job_id and lease_token = p_token;

  if current_job.status = 'cancelling' then
    refund := greatest(0,
      ((coalesce((p_payload->>'total')::integer, 0) -
        coalesce((p_payload->>'done')::integer, 0)) *
       jsonb_array_length(coalesce(p_payload->'channels', '[]'::jsonb)) -
       coalesce((p_payload->>'channelIndex')::integer, 0)) *
      coalesce((p_payload->>'seg')::integer, 1));
    update public.profiles set credits = credits + refund where id = current_job.user_id;
    final_status := 'cancelled';
  elsif coalesce((p_payload->>'done')::integer, 0) >= coalesce((p_payload->>'total')::integer, 0) then
    final_status := 'completed';
  else
    final_status := current_job.status;
  end if;

  update public.swiftreach_jobs
  set status = final_status, lease_token = null, lease_until = null, updated = p_now
  where id = p_job_id and lease_token = p_token;
  return final_status;
end;
$$;

create or replace function public.swiftreach_admin_stats()
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'users', (select count(*) from public.profiles where role = 'user'),
    'active', (select count(*) from public.profiles where role = 'user' and status = 'active'),
    'credits', (select coalesce(sum(credits), 0) from public.profiles where role = 'user'),
    'optouts', (select count(*) from public.swiftreach_optouts),
    'sent', (select count(*) from public.swiftreach_logs where st = 'sent'),
    'failed', (select count(*) from public.swiftreach_logs where st = 'failed'),
    'delivered', (select count(*) from public.swiftreach_logs where st in ('delivered', 'read')),
    'replies', (select count(*) from public.swiftreach_logs where st = 'inbound'),
    'sms', (select count(*) from public.swiftreach_logs where st = 'sent' and ch = 'sms'),
    'whatsapp', (select count(*) from public.swiftreach_logs where st = 'sent' and ch = 'whatsapp'),
    'perUser', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'email', profile.email,
        'sent', (select count(*) from public.swiftreach_logs where user_id = profile.id and st = 'sent'),
        'failed', (select count(*) from public.swiftreach_logs where user_id = profile.id and st = 'failed')
      ) order by profile.created_at), '[]'::jsonb)
      from public.profiles as profile where profile.role = 'user'
    )
  );
$$;

create or replace function public.swiftreach_user_sent_counts()
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_object_agg(user_id::text, sent_count), '{}'::jsonb)
  from (
    select user_id, count(*) as sent_count
    from public.swiftreach_logs
    where st = 'sent' and user_id is not null
    group by user_id
  ) as totals;
$$;

create or replace function public.invoke_swiftreach_worker()
returns void
language plpgsql
security definer
set search_path = public, extensions, vault, pg_temp
as $$
declare
  worker_url text;
  worker_secret text;
begin
  select decrypted_secret into worker_url
  from vault.decrypted_secrets where name = 'swiftreach_worker_url';
  select decrypted_secret into worker_secret
  from vault.decrypted_secrets where name = 'swiftreach_worker_secret';
  if nullif(worker_url, '') is null or nullif(worker_secret, '') is null then
    raise exception 'Store swiftreach_worker_url and swiftreach_worker_secret in Supabase Vault before scheduling the worker';
  end if;
  perform net.http_post(
    url := worker_url,
    headers := jsonb_build_object('Authorization', 'Bearer ' || worker_secret, 'Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 9000
  );
end;
$$;

revoke all on function public.enqueue_swiftreach_job(text, uuid, integer, text, bigint, jsonb, bigint) from public, anon, authenticated;
revoke all on function public.claim_swiftreach_job(bigint, bigint) from public, anon, authenticated;
revoke all on function public.claim_swiftreach_webhook_event(bigint, bigint) from public, anon, authenticated;
revoke all on function public.finish_swiftreach_webhook_event(text, uuid, text, integer, bigint, jsonb) from public, anon, authenticated;
revoke all on function public.retry_swiftreach_webhook_event(text, bigint) from public, anon, authenticated;
revoke all on function public.save_swiftreach_job_progress(text, uuid, jsonb, bigint, bigint) from public, anon, authenticated;
revoke all on function public.release_swiftreach_job(text, uuid, bigint) from public, anon, authenticated;
revoke all on function public.refund_swiftreach_credits(uuid, integer) from public, anon, authenticated;
revoke all on function public.charge_swiftreach_credits(uuid, integer) from public, anon, authenticated;
revoke all on function public.act_swiftreach_job(text, uuid, text, bigint) from public, anon, authenticated;
revoke all on function public.finish_swiftreach_job(text, uuid, jsonb, bigint) from public, anon, authenticated;
revoke all on function public.swiftreach_admin_stats() from public, anon, authenticated;
revoke all on function public.swiftreach_user_sent_counts() from public, anon, authenticated;
revoke all on function public.invoke_swiftreach_worker() from public, anon, authenticated;
grant execute on function public.enqueue_swiftreach_job(text, uuid, integer, text, bigint, jsonb, bigint) to service_role;
grant execute on function public.claim_swiftreach_job(bigint, bigint) to service_role;
grant execute on function public.claim_swiftreach_webhook_event(bigint, bigint) to service_role;
grant execute on function public.finish_swiftreach_webhook_event(text, uuid, text, integer, bigint, jsonb) to service_role;
grant execute on function public.retry_swiftreach_webhook_event(text, bigint) to service_role;
grant execute on function public.save_swiftreach_job_progress(text, uuid, jsonb, bigint, bigint) to service_role;
grant execute on function public.release_swiftreach_job(text, uuid, bigint) to service_role;
grant execute on function public.refund_swiftreach_credits(uuid, integer) to service_role;
grant execute on function public.charge_swiftreach_credits(uuid, integer) to service_role;
grant execute on function public.act_swiftreach_job(text, uuid, text, bigint) to service_role;
grant execute on function public.finish_swiftreach_job(text, uuid, jsonb, bigint) to service_role;
grant execute on function public.swiftreach_admin_stats() to service_role;
grant execute on function public.swiftreach_user_sent_counts() to service_role;
grant execute on function public.invoke_swiftreach_worker() to service_role;
