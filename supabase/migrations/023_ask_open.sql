-- Opens Ask to everyone who is signed in, free, with a small daily limit. Run after 022_ask.sql.
-- Running this changes nothing for anyone: it stays closed until you switch it on.
--   Open:   update public.ask_settings set open = true;
--   Close:  update public.ask_settings set open = false;   (people with a row in ask_access keep it)
-- The monthly cap for everyone together and the off switch from 022 still apply. A row in ask_access
-- overrides open_daily_limit for one person; daily_limit 0 blocks someone.

alter table public.ask_settings add column if not exists open boolean not null default false;
alter table public.ask_settings add column if not exists open_daily_limit int not null default 10 check (open_daily_limit >= 0);

-- What was spent each month, kept apart from the questions. Questions are deleted with the account that asked them;
-- the money isn't un-spent, so the cap counts this table instead.
create table if not exists public.ask_spend (
  month     date primary key,                          -- first day of the month, Arizona time
  cost_usd  numeric(12,6) not null default 0
);
alter table public.ask_spend enable row level security;
revoke all on public.ask_spend from anon, authenticated;
grant select on public.ask_spend to service_role;

create or replace function public.ask_count_spend() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.ask_spend as t (month, cost_usd)
    values (date_trunc('month', new.created_at at time zone 'America/Phoenix')::date, new.cost_usd - case when tg_op = 'UPDATE' then old.cost_usd else 0 end)
    on conflict (month) do update set cost_usd = t.cost_usd + excluded.cost_usd;
  return null;
end $$;
revoke all on function public.ask_count_spend() from public, anon, authenticated;

-- Fill it from what's already saved, once. The lock stops a question landing between the count and the trigger.
begin;
lock table public.ask_questions in share row exclusive mode;
insert into public.ask_spend (month, cost_usd)
  select date_trunc('month', created_at at time zone 'America/Phoenix')::date, sum(cost_usd) from public.ask_questions group by 1
  on conflict (month) do nothing;
drop trigger if exists ask_questions_spend on public.ask_questions;
create trigger ask_questions_spend after insert or update of cost_usd on public.ask_questions
  for each row execute function public.ask_count_spend();
commit;

-- Same as 022, except that a person without a row in ask_access gets open_daily_limit while Ask is open.
create or replace function public.ask_begin(p_user uuid, p_question text, p_model text, p_reserve numeric) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s public.ask_settings; lim int; used int; spent numeric; qid uuid;
begin
  perform pg_advisory_xact_lock(hashtext('ask_begin'));
  select * into s from public.ask_settings where id;
  if s is null or not s.enabled then return jsonb_build_object('ok', false, 'code', 'off'); end if;
  select daily_limit into lim from public.ask_access where user_id = p_user;
  if lim is null and s.open then lim := s.open_daily_limit; end if;
  if lim is null then return jsonb_build_object('ok', false, 'code', 'no_access'); end if;
  select count(*) into used from public.ask_questions
    where user_id = p_user and status <> 'error'
      and created_at >= date_trunc('day', now() at time zone 'America/Phoenix') at time zone 'America/Phoenix';
  if used >= lim then return jsonb_build_object('ok', false, 'code', 'daily_limit', 'limit', lim); end if;
  select coalesce(sum(cost_usd), 0) into spent from public.ask_spend
    where month = date_trunc('month', now() at time zone 'America/Phoenix')::date;
  if spent + p_reserve > s.monthly_cap_usd then return jsonb_build_object('ok', false, 'code', 'monthly_cap'); end if;
  insert into public.ask_questions (user_id, question, model, cost_usd) values (p_user, left(p_question, 300), p_model, p_reserve) returning id into qid;
  return jsonb_build_object('ok', true, 'id', qid, 'left', lim - used - 1);
end $$;
revoke all on function public.ask_begin(uuid, text, text, numeric) from public, anon, authenticated;
grant execute on function public.ask_begin(uuid, text, text, numeric) to service_role;
