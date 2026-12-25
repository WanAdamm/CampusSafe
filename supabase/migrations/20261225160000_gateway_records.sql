-- Repository-managed migration. Only the gateway's service role may access these records.
create table if not exists public.gateway_records (
    kind text not null,
    key text not null,
    data jsonb not null,
    updated_at timestamptz not null,
    primary key (kind, key)
);

alter table public.gateway_records enable row level security;
revoke all on public.gateway_records from anon, authenticated;
grant select, insert, update, delete on public.gateway_records to service_role;

-- After assignment evaluation, remove test data in the Supabase SQL editor:
-- delete from public.gateway_records;
