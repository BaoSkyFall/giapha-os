-- Legacy Supabase function bodies captured VERBATIM from the prod schema-only dump
-- (giapha-20261127-1623-schema.sql, pg_dump of Postgres 15.8 / supabase/postgres:15.8.1.085)
-- before transform.sql drops them (plan step 1.2). Reference only: NOT executed by any script.
-- Port target: backend/src/users (UsersService).

CREATE FUNCTION public.admin_reset_user_password(target_user_id uuid, reset_password text DEFAULT '000000'::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'auth', 'extensions'
    AS $$
begin
  if not exists (
    select 1 from public.profiles where id = auth.uid() and role = 'admin'
  ) then
    raise exception 'Access denied.';
  end if;

  if auth.uid() = target_user_id then
    raise exception 'Cannot reset your own password.';
  end if;

  update auth.users
  set encrypted_password = extensions.crypt(reset_password, extensions.gen_salt('bf')),
      updated_at = now(),
      confirmation_token = '',
      recovery_token = '',
      email_change_token_new = '',
      email_change_token_current = '',
      reauthentication_token = '',
      email_change = '',
      phone_change = '',
      phone_change_token = ''
  where id = target_user_id;

  if not found then
    raise exception 'User not found.';
  end if;
end;
$$;
