-- Legacy Supabase function bodies captured VERBATIM from the prod schema-only dump
-- (giapha-20261127-1623-schema.sql, pg_dump of Postgres 15.8 / supabase/postgres:15.8.1.085)
-- before transform.sql drops them (plan step 1.2). Reference only: NOT executed by any script.
-- Port target: backend/src/users (UsersService).

CREATE TYPE public.admin_user_data AS (
	id uuid,
	email text,
	role public.user_role_enum,
	created_at timestamp with time zone,
	is_active boolean
);

CREATE FUNCTION public.get_admin_users() RETURNS SETOF public.admin_user_data
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'auth'
    AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin') THEN
        RAISE EXCEPTION 'Access denied.';
    END IF;
    RETURN QUERY
    SELECT au.id, au.email::text, p.role, au.created_at, p.is_active
    FROM auth.users au
    LEFT JOIN public.profiles p ON au.id = p.id
    ORDER BY au.created_at DESC;
END;
$$;
