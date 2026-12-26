CREATE OR REPLACE FUNCTION private.is_admin()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, private
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM user_roles r
    WHERE r.user_id = auth.uid()
    AND r.role = 'admin'
  );
$$;