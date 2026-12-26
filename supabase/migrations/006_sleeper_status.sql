-- Fantasy Injury Tracker: Sleeper's own status for each player.
-- Run after 005_ir_slot.sql (SQL Editor > New query > paste > Run).
-- The original file was missing from this repo. This one was rebuilt on Dec 26, 2026 from the live database.

alter table public.nfl_players add column if not exists sleeper_status text;
create index if not exists nfl_players_sleeper_status_idx on public.nfl_players (sleeper_status) where sleeper_status is not null;
