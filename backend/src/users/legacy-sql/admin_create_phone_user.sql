-- Legacy Supabase function bodies captured VERBATIM from the prod schema-only dump
-- (giapha-20261127-1623-schema.sql, pg_dump of Postgres 15.8 / supabase/postgres:15.8.1.085)
-- before transform.sql drops them (plan step 1.2). Reference only: NOT executed by any script.
-- Port target: backend/src/users (UsersService).

CREATE FUNCTION public.admin_create_phone_user(new_phone_number text, new_role text, new_active boolean, profile_mode text DEFAULT 'basic'::text, new_full_name text DEFAULT NULL::text, new_birth_year integer DEFAULT NULL::integer, new_birth_month integer DEFAULT NULL::integer, new_birth_day integer DEFAULT NULL::integer, new_branch text DEFAULT NULL::text, new_generation integer DEFAULT NULL::integer, new_address text DEFAULT NULL::text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'auth', 'extensions'
    AS $_$
declare
  new_id uuid;
  phone_digits text;
  login_email text;
  normalized_mode text;
begin
  if not exists (
    select 1 from public.profiles where id = auth.uid() and role = 'admin'
  ) then
    raise exception 'Access denied.';
  end if;

  normalized_mode := lower(coalesce(profile_mode, 'basic'));
  if normalized_mode not in ('basic', 'advanced') then
    raise exception 'Che do tao tai khoan khong hop le.';
  end if;

  if new_phone_number is null or btrim(new_phone_number) = '' then
    raise exception 'So dien thoai la bat buoc.';
  end if;

  if new_phone_number !~ '^\+84[0-9]{9,10}$' then
    raise exception 'So dien thoai phai theo dinh dang +84xxxxxxxxx.';
  end if;

  if normalized_mode = 'advanced' then
    if new_full_name is null or btrim(new_full_name) = '' then
      raise exception 'Ho va ten la bat buoc o che do nang cao.';
    end if;

    if new_birth_year is null or new_birth_year < 1900 or new_birth_year > 2100 then
      raise exception 'Nam sinh khong hop le (1900-2100).';
    end if;

    if new_birth_month is not null and (new_birth_month < 1 or new_birth_month > 12) then
      raise exception 'Thang sinh khong hop le (1-12).';
    end if;

    if new_birth_day is not null and new_birth_month is null then
      raise exception 'Can nhap thang neu co ngay sinh.';
    end if;

    if new_birth_day is not null and (new_birth_day < 1 or new_birth_day > 31) then
      raise exception 'Ngay sinh khong hop le (1-31).';
    end if;

    if new_branch is null or btrim(new_branch) = '' then
      raise exception 'Nhanh la bat buoc o che do nang cao.';
    end if;

    if btrim(new_branch) not in (
      'Phái Nhất - Chi Nhất',
      'Phái Nhất - Chi Hai',
      'Phái Nhất - Chi Ba',
      'Phái Nhất - Chi Tư',
      'Phái Nhất - Chi Năm',
      'Phái Nhì - Chi Nhất',
      'Phái Nhì - Chi Hai',
      'Phái Nhì - Chi Ba',
      'Phái Nhì - Chi Tư',
      'Phái Nhì - Chi Năm',
      'Phái Ba'
    ) then
      raise exception 'Nhanh khong hop le.';
    end if;

    if new_generation is null or new_generation < 1 or new_generation > 15 then
      raise exception 'Doi thu khong hop le (1-15).';
    end if;
  end if;

  if exists (select 1 from public.profiles where phone_number = new_phone_number) then
    raise exception 'So dien thoai da ton tai.';
  end if;

  phone_digits := regexp_replace(new_phone_number, '[^0-9]', '', 'g');
  login_email := format('member-%s@otp.giapha.local', phone_digits);

  if exists (select 1 from auth.users where email = login_email) then
    raise exception 'Tai khoan voi so dien thoai nay da ton tai.';
  end if;

  new_id := gen_random_uuid();

  insert into auth.users (
    id, instance_id, aud, role, email, encrypted_password,
    email_confirmed_at,
    confirmation_token,
    recovery_token,
    email_change_token_new,
    email_change_token_current,
    reauthentication_token,
    email_change,
    phone_change,
    phone_change_token,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at
  )
  values (
    new_id,
    '00000000-0000-0000-0000-000000000000',
    'authenticated',
    'authenticated',
    login_email,
    extensions.crypt('000000', extensions.gen_salt('bf')),
    now(),
    '', '', '', '', '', '', '', '',
    '{"provider":"email","providers":["email"]}',
    jsonb_build_object('phone_number', new_phone_number, 'auth_method', 'phone_password'),
    now(),
    now()
  );

  insert into public.profiles (
    id,
    role,
    is_active,
    phone_number,
    phone_auth_expires_at,
    full_name,
    birth_year,
    birth_month,
    birth_day,
    branch,
    generation,
    address,
    profile_completed_at,
    created_at,
    updated_at
  )
  values (
    new_id,
    new_role::public.user_role_enum,
    coalesce(new_active, true),
    new_phone_number,
    null,
    case when normalized_mode = 'advanced' then btrim(new_full_name) else null end,
    case when normalized_mode = 'advanced' then new_birth_year else null end,
    case when normalized_mode = 'advanced' then new_birth_month else null end,
    case when normalized_mode = 'advanced' then new_birth_day else null end,
    case when normalized_mode = 'advanced' then btrim(new_branch) else null end,
    case when normalized_mode = 'advanced' then new_generation else null end,
    case when normalized_mode = 'advanced' then nullif(btrim(coalesce(new_address, '')), '') else null end,
    case when normalized_mode = 'advanced' then now() else null end,
    now(),
    now()
  )
  on conflict (id) do update set
    role = excluded.role,
    is_active = excluded.is_active,
    phone_number = excluded.phone_number,
    phone_auth_expires_at = excluded.phone_auth_expires_at,
    full_name = excluded.full_name,
    birth_year = excluded.birth_year,
    birth_month = excluded.birth_month,
    birth_day = excluded.birth_day,
    branch = excluded.branch,
    generation = excluded.generation,
    address = excluded.address,
    profile_completed_at = excluded.profile_completed_at,
    updated_at = now();

  return new_id;
end;
$_$;


