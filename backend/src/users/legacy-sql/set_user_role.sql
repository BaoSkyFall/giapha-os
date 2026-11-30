-- Legacy Supabase function bodies captured VERBATIM from the prod schema-only dump
-- (giapha-20261127-1623-schema.sql, pg_dump of Postgres 15.8 / supabase/postgres:15.8.1.085)
-- before transform.sql drops them (plan step 1.2). Reference only: NOT executed by any script.
-- Port target: backend/src/users (UsersService).

CREATE FUNCTION public.set_user_role(target_user_id uuid, new_role text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'auth'
    AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin') THEN
        RAISE EXCEPTION 'Access denied.';
    END IF;
    UPDATE public.profiles SET role = new_role::public.user_role_enum WHERE id = target_user_id;
END;
$$;
