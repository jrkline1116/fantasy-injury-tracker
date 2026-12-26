-- Starts the problem watcher (supabase/functions/watch). Run once, after cron.sql, after migration 021 and after deploying the function
-- with JWT checks off, like tick. Replace OWNER_EMAIL with the account that should get the alerts.
insert into public.job_state (key, ran_at, info)
  select 'watch', now(), jsonb_build_object('owner', id) from auth.users where email = 'OWNER_EMAIL'
  on conflict (key) do update set info = public.job_state.info || excluded.info;

select cron.schedule('fit-watch', '2-59/5 * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'fit_project_url') || '/functions/v1/watch',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'fit_cron_secret')),
    body := '{}'::jsonb, timeout_milliseconds := 60000);
$$);
-- To stop it: select cron.unschedule('fit-watch'); delete from public.job_state where key = 'watch';
