-- Roles now live in public.user_roles (20261226080000_add_user_roles.sql).
--
-- DEPLOY ORDER: apply after the deploy is live. Older server code still reads
-- profiles.user_role.

ALTER TABLE public.profiles DROP COLUMN user_role;
