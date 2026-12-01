-- Uses the EXISTING public.projects table + existing jsonb "access" column.
-- Does NOT create the table. Run this once in the Supabase SQL editor.

-- 1) Email → user id (for Share access search)
CREATE OR REPLACE FUNCTION public.lookup_user_id_by_email(p_email text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid;
BEGIN
  IF p_email IS NULL OR length(trim(p_email)) = 0 THEN
    RETURN NULL;
  END IF;

  SELECT id
  INTO uid
  FROM auth.users
  WHERE lower(email) = lower(trim(p_email))
  LIMIT 1;

  RETURN uid;
END;
$$;

REVOKE ALL ON FUNCTION public.lookup_user_id_by_email(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_user_id_by_email(text) TO authenticated;

-- 2) User ids → emails (share list UI)
CREATE OR REPLACE FUNCTION public.lookup_user_emails(p_user_ids text[])
RETURNS TABLE(user_id uuid, email text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  SELECT u.id, u.email::text
  FROM auth.users u
  WHERE u.id = ANY (
    SELECT NULLIF(trim(x), '')::uuid
    FROM unnest(COALESCE(p_user_ids, ARRAY[]::text[])) AS x
    WHERE NULLIF(trim(x), '') IS NOT NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION public.lookup_user_emails(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_user_emails(text[]) TO authenticated;

-- 2b) Autocomplete: partial email search over existing users
CREATE OR REPLACE FUNCTION public.search_users_by_email(p_query text, p_limit int DEFAULT 8)
RETURNS TABLE(user_id uuid, email text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  q text := lower(trim(COALESCE(p_query, '')));
  lim int := LEAST(GREATEST(COALESCE(p_limit, 8), 1), 20);
BEGIN
  IF length(q) < 2 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT u.id, u.email::text
  FROM auth.users u
  WHERE u.email IS NOT NULL
    AND lower(u.email) LIKE '%' || q || '%'
    AND u.id <> auth.uid()
  ORDER BY
    CASE WHEN lower(u.email) LIKE q || '%' THEN 0 ELSE 1 END,
    lower(u.email)
  LIMIT lim;
END;
$$;

REVOKE ALL ON FUNCTION public.search_users_by_email(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.search_users_by_email(text, int) TO authenticated;

-- 3) Helper: auth.uid() is inside projects.access jsonb array?
CREATE OR REPLACE FUNCTION public.project_access_includes(access jsonb, uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT
    access IS NOT NULL
    AND jsonb_typeof(access) = 'array'
    AND access @> to_jsonb(ARRAY[uid::text]);
$$;

-- 4) RLS on existing projects table: owner OR listed in access can SELECT
DROP POLICY IF EXISTS "Users can view own projects" ON public.projects;
DROP POLICY IF EXISTS "Users can view own or shared projects" ON public.projects;

CREATE POLICY "Users can view own or shared projects"
ON public.projects
FOR SELECT
TO authenticated
USING (
  auth.uid() = user_id
  OR public.project_access_includes(access, auth.uid())
);

-- Owner-only UPDATE (so only owner can grant/revoke access)
DROP POLICY IF EXISTS "Owners can update own projects" ON public.projects;

CREATE POLICY "Owners can update own projects"
ON public.projects
FOR UPDATE
TO authenticated
USING (auth.uid() = user_id)
WITH CHECK (auth.uid() = user_id);
