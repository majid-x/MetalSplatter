-- Run this in Supabase SQL editor (table already exists).
-- Autocomplete: search existing auth users by partial email.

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
