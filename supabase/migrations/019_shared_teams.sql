-- Let more than one account follow the same league team. Run after 018_team_link_guard.sql, before deploying `api`.
-- Before this, the first account to claim a team locked everyone else out, and in public leagues anyone could be first.
-- To undo: drop the new index and recreate user_teams_league_team_uniq from 007 (fails if two accounts share a team by then).
create unique index if not exists user_teams_user_league_team_uniq on public.user_teams (user_id, league_team_id) where league_team_id is not null;
create index if not exists user_teams_league_team_idx on public.user_teams (league_team_id) where league_team_id is not null;
drop index if exists public.user_teams_league_team_uniq;
