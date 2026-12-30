-- The policy returned whole rows, including email and Stripe IDs, for any public
-- profile. Public reads go through the app server or the public_profiles view,
-- which has no private columns. Users can still read their own row.
drop policy if exists "Users can view own or public profiles" on public."User";
