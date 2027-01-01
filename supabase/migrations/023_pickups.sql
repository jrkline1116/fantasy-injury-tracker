-- Free agent pickup alerts: a top 10 running back is hurt and his backup is unclaimed in your linked league.
-- Run after 022_ask.sql and before deploying tick or publishing the site. Off until someone turns it on.
alter table public.user_settings add column if not exists pickups boolean not null default false;
