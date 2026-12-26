-- server_health() also notices when the problem watcher stops. Run after 020_server_health.sql.
-- Same as 020 plus the "watcher" lines. Nothing is reported until the watcher has been set up (supabase/watch-cron.sql).
create or replace function public.server_health() returns jsonb
language sql stable security definer set search_path = '' as $$
  with limits(key, mins, tries) as (values
    ('injuries', 60, 3), ('schedule', 720, 3), ('players', 2880, 2), ('leagues', 720, 3), ('held', 15, 3), ('ptw', 15, 3),
    ('pregame', 15, 3), ('practice', 180, 3), ('weekly', 120, 3), ('bye', 180, 3), ('cleanup', 1440, 3)),
  beat as (select floor(extract(epoch from now() - max(ran_at)) / 60)::int as mins from public.job_state where key = 'held'),
  jobs as (
    select l.key, floor(extract(epoch from now() - (j.info->>'bad_since')::timestamptz) / 60)::int as mins
    from limits l join public.job_state j on j.key = l.key
    where (j.info->>'bad_since')::timestamptz < now() - make_interval(mins => l.mins) and coalesce((j.info->>'tries')::int, 0) >= l.tries),
  watcher as (select floor(extract(epoch from now() - ran_at) / 60)::int as mins from public.job_state where key = 'watch'),
  lg as (select count(*) as n, count(*) filter (where status = 'error') as bad from public.leagues where platform <> 'yahoo'),
  problems as (
    select 'The backend has not run for ' || coalesce(mins::text || ' minutes', 'an unknown time') as p from beat where mins is null or mins > 10
    union all select 'Job "' || key || '" has been failing for ' || mins || ' minutes' from jobs
    union all select 'The problem watcher has not run for ' || mins || ' minutes' from watcher where mins > 20
    union all select bad || ' of ' || n || ' linked leagues are failing to sync' from lg where bad >= 3 and bad * 2 >= n)
  select jsonb_build_object('ok', not exists (select 1 from problems), 'minutes_since_run', (select mins from beat),
    'problems', coalesce((select jsonb_agg(p) from problems), '[]'::jsonb));
$$;
revoke all on function public.server_health() from public;
grant execute on function public.server_health() to anon, authenticated;
