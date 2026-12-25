-- Only the backend may connect a team to a league. Run after 017_ptw_linked.sql.
-- People can already edit just their own teams; this stops the browser from setting league_team_id directly,
-- which would skip the invite check in claimTeam.
create or replace function public.guard_league_team_id() returns trigger language plpgsql set search_path = '' as $$
begin
  if auth.role() in ('authenticated', 'anon') and new.league_team_id is not null
     and (tg_op = 'INSERT' or new.league_team_id is distinct from old.league_team_id) then
    raise exception 'Teams are linked through the app.';
  end if;
  return new;
end $$;
drop trigger if exists user_teams_league_guard on public.user_teams;
create trigger user_teams_league_guard before insert or update on public.user_teams
  for each row execute function public.guard_league_team_id();
