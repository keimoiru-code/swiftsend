create table if not exists public.platform_apis (
  id text primary key,
  type text not null check (type in ('sms', 'whatsapp')),
  provider text not null,
  name text not null,
  enabled boolean not null default true,
  cfg text not null,
  created bigint not null
);

create index if not exists platform_apis_type_enabled_idx
  on public.platform_apis (type, enabled);

alter table public.platform_apis enable row level security;
revoke all on public.platform_apis from anon, authenticated;
grant all on public.platform_apis to service_role;
