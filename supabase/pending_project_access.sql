-- Claim pending project shares stored as emails inside projects.access jsonb.
-- access holds user uuids (active) and emails (invited, no account yet).
-- On signup/login, replace matching email entries with the new user id.
-- Run in Supabase SQL editor (projects table already exists).

CREATE OR REPLACE FUNCTION public.claim_pending_project_access_for(
  p_user_id uuid,
  p_email text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  email_key text := lower(trim(COALESCE(p_email, '')));
  updated_count integer := 0;
BEGIN
  IF p_user_id IS NULL OR email_key = '' THEN
    RETURN 0;
  END IF;

  WITH touched AS (
    UPDATE public.projects p
    SET access = (
      SELECT COALESCE(jsonb_agg(to_jsonb(x)), '[]'::jsonb)
      FROM (
        SELECT DISTINCT lower(trim(v)) AS x
        FROM jsonb_array_elements_text(COALESCE(p.access, '[]'::jsonb)) AS v
        WHERE NULLIF(trim(v), '') IS NOT NULL
          AND lower(trim(v)) <> email_key
        UNION
        SELECT lower(p_user_id::text)
      ) s
      WHERE x <> lower(p.user_id::text)
    )
    WHERE COALESCE(p.access, '[]'::jsonb) @> jsonb_build_array(email_key)
    RETURNING 1
  )
  SELECT count(*)::integer INTO updated_count FROM touched;

  RETURN updated_count;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_pending_project_access_for(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_pending_project_access_for(uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.claim_pending_project_access()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
  mail text;
BEGIN
  IF uid IS NULL THEN
    RETURN 0;
  END IF;

  SELECT email::text INTO mail FROM auth.users WHERE id = uid;
  RETURN public.claim_pending_project_access_for(uid, mail);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_pending_project_access() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_pending_project_access() TO authenticated;

CREATE OR REPLACE FUNCTION public.handle_new_user_claim_project_access()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.claim_pending_project_access_for(NEW.id, NEW.email::text);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created_claim_project_access ON auth.users;
CREATE TRIGGER on_auth_user_created_claim_project_access
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user_claim_project_access();
