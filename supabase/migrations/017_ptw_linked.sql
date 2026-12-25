-- Points to Win from linked leagues. Run after 016_points_to_win.sql.
-- { auto, tie, close, skip: [target ids] }. Empty means off: nobody gets these until they switch it on in Points to Win.
alter table public.user_settings add column if not exists ptw jsonb not null default '{}';
