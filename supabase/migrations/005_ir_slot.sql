-- Fantasy Injury Tracker: IR lineup slot.
-- Run after 004_lineup.sql (SQL Editor > New query > paste > Run).
-- The original file was missing from this repo. This one was rebuilt on Dec 26, 2026 from the live database.
-- IR counts as bench for the alert engine, like BN.

alter table public.roster drop constraint if exists roster_lineup_slot_check;
alter table public.roster add constraint roster_lineup_slot_check
  check (lineup_slot in ('QB','RB','WR','TE','FLEX','SFLEX','DST','K','IDP','BN','IR'));

create or replace function public.roster_sync_slot() returns trigger
language plpgsql as $$
begin
  new.slot := case when new.lineup_slot in ('BN','IR') then 'bench' else 'start' end;
  return new;
end $$;

-- Links to a teammate, next to QB, handcuff and custom links.
alter table public.links drop constraint if exists links_kind_check;
alter table public.links add constraint links_kind_check check (kind in ('qb','handcuff','teammate','custom'));
