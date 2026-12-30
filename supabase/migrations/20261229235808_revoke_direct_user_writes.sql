-- Profile, role and subscription changes must go through the app server (service_role).
revoke insert, update, delete, truncate on table public."User" from anon, authenticated;
-- This view is auto-updatable and runs as its owner, so writes to it bypass RLS on "User".
revoke insert, update, delete, truncate on table public.public_profiles from anon, authenticated;
