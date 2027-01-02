-- Sign-in email watch: lets the "watch" function count sign-in emails and hear about ones that failed to send.
-- Run after 023_pickups.sql and before deploying watch or publishing the site.

-- How many sign-in emails went out between two times. Supabase stamps the account only after the email is accepted.
-- It keeps one stamp of each kind per account, so the watcher asks every 5 minutes and adds the answers up.
create or replace function public.signin_emails_sent(p_from timestamptz, p_to timestamptz) returns integer
language sql stable security definer set search_path = '' as $$
  select (count(*) filter (where recovery_sent_at >= p_from and recovery_sent_at < p_to)
        + count(*) filter (where confirmation_sent_at >= p_from and confirmation_sent_at < p_to))::int
  from auth.users;
$$;
revoke all on function public.signin_emails_sent(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.signin_emails_sent(timestamptz, timestamptz) to service_role;

-- The sign-in form calls this when an email couldn't be sent. True means today's limit is the likely cause, so the form can say
-- when to try again. Anyone can call it, so it takes no input and writes at most once a minute. The worst a prankster can do
-- is cause one false alert every 6 hours. Resend's day starts at midnight UTC. 80 matches WARN in _shared/mail-rules.js.
create or replace function public.signin_email_failed() returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare
  today timestamptz := date_trunc('day', now(), 'UTC');
  mail jsonb := (select info->'mail' from public.job_state where key = 'watch');
  upto timestamptz := (mail->>'upto')::timestamptz;
  counted int := case when upto >= today then coalesce((mail->>'total')::int, 0) else 0 end;
  capped boolean := counted + public.signin_emails_sent(greatest(upto, today), now()) >= 80;
begin
  insert into public.job_state as j (key, ran_at, info) values ('signin_mail', now(), jsonb_build_object('failed_at', now(), 'capped', capped))
  on conflict (key) do update set ran_at = excluded.ran_at, info = excluded.info
  where j.ran_at is null or j.ran_at < now() - interval '1 minute';
  return capped;
end $$;
revoke all on function public.signin_email_failed() from public;
grant execute on function public.signin_email_failed() to anon, authenticated;
