-- AI for the Ask tab and the Analyze page (private beta). Both share one set of limits and one budget. Run after 021_watcher_health.sql. Adds three tables, one view and one function; changes nothing else.
-- Nobody can use the AI until they have a row in ask_access. To let one person in (with their email):
--   insert into public.ask_access (user_id, note) select id, 'owner' from auth.users where email = 'you@example.com';
-- To turn it off for everyone:  update public.ask_settings set enabled = false;

create table if not exists public.ask_settings (
  id               boolean primary key default true check (id),      -- only ever one row
  enabled          boolean not null default true,
  model            text not null default 'claude-haiku-5-5',
  monthly_cap_usd  numeric(8,2) not null default 3 check (monthly_cap_usd >= 0)   -- everyone together, Arizona calendar month
);
insert into public.ask_settings (id) values (true) on conflict do nothing;

create table if not exists public.ask_access (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  daily_limit  int not null default 10 check (daily_limit >= 0),
  note         text,
  created_at   timestamptz not null default now()
);

-- One row per question: who, what it cost, what was looked up.
create table if not exists public.ask_questions (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  created_at     timestamptz not null default now(),
  kind           text not null default 'ask' check (kind in ('ask','analyze')),
  question       text not null check (length(question) <= 300),
  status         text not null default 'started' check (status in ('started','answered','no_answer','error')),
  model          text not null,
  input_tokens   int not null default 0,
  output_tokens  int not null default 0,
  cost_usd       numeric(10,6) not null,       -- set to a safe high guess at the start, then to the real cost
  lookups        jsonb,
  answer         text,
  facts_hash     text,                         -- Analyze: the same facts get the saved answer instead of a new charge
  by_code        boolean,                      -- true when the AI's wording was replaced because a number didn't match
  error          text
);
create index if not exists ask_questions_user_idx on public.ask_questions (user_id, created_at);
create index if not exists ask_questions_facts_idx on public.ask_questions (user_id, facts_hash) where facts_hash is not null;
create index if not exists ask_questions_time_idx on public.ask_questions (created_at);

alter table public.ask_settings enable row level security;
alter table public.ask_access enable row level security;
alter table public.ask_questions enable row level security;
revoke all on public.ask_settings, public.ask_access, public.ask_questions from anon, authenticated;
grant select, insert, update, delete on public.ask_settings, public.ask_access, public.ask_questions to service_role;

-- Questions and cost per person per month. For the SQL editor and the server only.
create or replace view public.ask_usage with (security_invoker = on) as
  select user_id, to_char(created_at at time zone 'America/Phoenix', 'YYYY-MM') as month, count(*) as questions,
         count(*) filter (where status = 'answered') as answered, sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens, sum(cost_usd) as cost_usd
  from public.ask_questions group by 1, 2;
revoke all on public.ask_usage from anon, authenticated;
grant select on public.ask_usage to service_role;

-- Checks access, the daily limit and the monthly cap, then saves the question, all in one step so
-- several questions at once can't slip past a limit. p_reserve is the most this question could cost.
create or replace function public.ask_begin(p_user uuid, p_question text, p_model text, p_reserve numeric) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s public.ask_settings; a public.ask_access; used int; spent numeric; qid uuid;
begin
  perform pg_advisory_xact_lock(hashtext('ask_begin'));
  select * into s from public.ask_settings where id;
  if s is null or not s.enabled then return jsonb_build_object('ok', false, 'code', 'off'); end if;
  select * into a from public.ask_access where user_id = p_user;
  if a.user_id is null then return jsonb_build_object('ok', false, 'code', 'no_access'); end if;
  select count(*) into used from public.ask_questions
    where user_id = p_user and status <> 'error'
      and created_at >= date_trunc('day', now() at time zone 'America/Phoenix') at time zone 'America/Phoenix';
  if used >= a.daily_limit then return jsonb_build_object('ok', false, 'code', 'daily_limit', 'limit', a.daily_limit); end if;
  select coalesce(sum(cost_usd), 0) into spent from public.ask_questions
    where created_at >= date_trunc('month', now() at time zone 'America/Phoenix') at time zone 'America/Phoenix';
  if spent + p_reserve > s.monthly_cap_usd then return jsonb_build_object('ok', false, 'code', 'monthly_cap'); end if;
  insert into public.ask_questions (user_id, question, model, cost_usd) values (p_user, left(p_question, 300), p_model, p_reserve) returning id into qid;
  return jsonb_build_object('ok', true, 'id', qid, 'left', a.daily_limit - used - 1);
end $$;
revoke all on function public.ask_begin(uuid, text, text, numeric) from public, anon, authenticated;
grant execute on function public.ask_begin(uuid, text, text, numeric) to service_role;
