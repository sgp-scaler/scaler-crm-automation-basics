-- =========================================================
-- crm_usage_log: one row per automation action, per person.
-- Safe to run more than once. Does NOT touch click_events or feature_events.
-- Run in: Supabase dashboard → SQL Editor → New query → paste → Run
-- =========================================================

create table if not exists public.crm_usage_log (
    id              bigint generated always as identity primary key,
    created_at      timestamptz not null default now(),          -- set by Supabase, stored in UTC
    action          text not null,                               -- DNP | CALL_LEAD | OTG | WHATSAPP_DNP
    detail          text,                                        -- which button: 'DNP 2x', 'Busy 1x', 'SWO', 'Student', ...
    status          text not null default 'ok'
                    check (status in ('ok', 'failed')),
    error           text,                                        -- only when status = 'failed'
    bda_name        text not null default 'unknown',            -- from the CRM avatar menu
    bda_email       text,                                        -- from the CRM avatar menu
    script_version  text                                         -- e.g. '5.4'
);

create index if not exists crm_usage_log_created_at_idx on public.crm_usage_log (created_at desc);
create index if not exists crm_usage_log_email_idx      on public.crm_usage_log (bda_email, created_at desc);
create index if not exists crm_usage_log_action_idx     on public.crm_usage_log (action, detail);

-- Lock the table: nobody can read or write it with the public (anon) key.
-- The log-activity edge function writes with the service role, which bypasses this.
-- You still see everything in the dashboard and SQL editor.
alter table public.crm_usage_log enable row level security;
