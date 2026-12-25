-- Points to Win: targets people set, checked every minute during games.
-- Run after 015_player_detail.sql (SQL Editor > New query > paste > Run). Adds one table and changes nothing else.

create table if not exists public.ptw_targets (
  id          uuid primary key,
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  data        jsonb not null check (jsonb_typeof(data) = 'object' and pg_column_size(data) < 8000),  -- { side, name, need, players, rules, opts }
  sent        jsonb not null default '{}',   -- which alerts already went out (written by the backend)
  done        boolean not null default false,
  created_at  timestamptz not null default now()
);
create index if not exists ptw_targets_active_idx on public.ptw_targets (created_at) where not done;
create index if not exists ptw_targets_user_idx on public.ptw_targets (user_id);

alter table public.ptw_targets enable row level security;
create policy "own ptw targets" on public.ptw_targets for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
-- people can add, read and delete their own targets; an edit is a delete plus an add
revoke update on public.ptw_targets from authenticated, anon;
