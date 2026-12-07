-- =========================================================
-- Report views for crm_usage_log (all dates/times in IST).
-- Run once in the SQL Editor after 1_create_crm_usage_log.sql.
-- Then open them under Table Editor → (views), or query them, e.g.
--   select * from crm_usage_daily where day = current_date;
-- "security_invoker" keeps the table's lock in place: the views can't be
-- read with the public key either.
-- =========================================================

-- 1. Per person, per day, per button
create or replace view public.crm_usage_daily with (security_invoker = on) as
select
    (created_at at time zone 'Asia/Kolkata')::date             as day,
    bda_name,
    bda_email,
    action,
    detail,
    count(*) filter (where status = 'ok')                       as uses,
    count(*) filter (where status = 'failed')                   as failures
from public.crm_usage_log
group by 1, 2, 3, 4, 5
order by day desc, bda_name, action, detail;

-- 2. Which buttons are used most
create or replace view public.crm_button_ranking with (security_invoker = on) as
select
    action,
    detail,
    count(*) filter (where created_at >= now() - interval '7 days')   as uses_last_7_days,
    count(*) filter (where created_at >= now() - interval '30 days')  as uses_last_30_days,
    count(*)                                                          as uses_all_time,
    count(distinct coalesce(bda_email, bda_name))                     as people_using_it
from public.crm_usage_log
where status = 'ok'
group by action, detail
order by uses_last_7_days desc, uses_all_time desc;

-- 3. Adoption per person: who uses it, how much, last seen
create or replace view public.crm_bda_adoption with (security_invoker = on) as
select
    bda_name,
    bda_email,
    count(*) filter (where (created_at at time zone 'Asia/Kolkata')::date
                           = (now() at time zone 'Asia/Kolkata')::date)          as uses_today,
    count(*) filter (where created_at >= now() - interval '7 days')               as uses_last_7_days,
    count(*)                                                                      as uses_all_time,
    count(distinct (created_at at time zone 'Asia/Kolkata')::date)                as active_days,
    min(created_at at time zone 'Asia/Kolkata')                                   as first_used_ist,
    max(created_at at time zone 'Asia/Kolkata')                                   as last_used_ist,
    max(script_version)                                                           as latest_version_seen
from public.crm_usage_log
where status = 'ok'
group by bda_name, bda_email
order by uses_last_7_days desc;

-- 4. Busiest hours (last 30 days)
create or replace view public.crm_usage_by_hour with (security_invoker = on) as
select
    extract(hour from created_at at time zone 'Asia/Kolkata')::int   as hour_ist,
    action,
    count(*)                                                         as uses
from public.crm_usage_log
where status = 'ok' and created_at >= now() - interval '30 days'
group by 1, 2
order by hour_ist, action;

-- 5. Failures: what broke, for whom
create or replace view public.crm_failures with (security_invoker = on) as
select
    created_at at time zone 'Asia/Kolkata'   as at_ist,
    bda_name,
    action,
    detail,
    error,
    script_version
from public.crm_usage_log
where status = 'failed'
order by created_at desc;

-- 6. All-time totals: old tables + new table, without double counting.
--    Old rows count only up to the first row in crm_usage_log (while 5.4 sends
--    to both, the old tables get the same clicks again after that point).
--    Assumes click_events / feature_events have a created_at column.
create or replace view public.crm_all_time_totals with (security_invoker = on) as
with cutover as (
    select coalesce(min(created_at), 'infinity'::timestamptz) as at from public.crm_usage_log
),
old_rows as (
    select action_name as action, created_at from public.click_events
    union all
    select case when action_name = 'OTG_BUTTON' then 'OTG' else action_name end, created_at
    from public.feature_events
)
select
    action,
    count(*) filter (where source = 'old')   as before_5_4,
    count(*) filter (where source = 'new')   as since_5_4,
    count(*)                                 as total
from (
    select o.action, 'old' as source from old_rows o, cutover c where o.created_at < c.at
    union all
    select action, 'new' from public.crm_usage_log where status = 'ok'
) all_rows
group by action
order by total desc;
