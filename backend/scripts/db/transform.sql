-- Step 1.2 + 1.3 — transform the restored prod schema (giapha = TEMPLATE giapha_raw) into the
-- NestJS-owned schema. ONE transaction: any failed guard (incl. the G-PW password gate) rolls
-- everything back. Run via scripts/db/transform.sh (never against giapha_raw).
--
-- Password rule (G-PW, HARD): public.users.password_hash = NULLIF(auth.users.encrypted_password,'')
-- with NO other expression; the gate below aborts unless count, per-id equality and the
-- id||hash checksum all match.
\set ON_ERROR_STOP on
BEGIN;

-- ------------------------------------------------------------------ 0. preconditions
DO $$
BEGIN
  IF current_database() = 'giapha_raw' THEN
    RAISE EXCEPTION 'transform.sql must not run on giapha_raw';
  END IF;
  IF to_regclass('auth.users') IS NULL THEN
    RAISE EXCEPTION 'auth.users missing: run db:restore first';
  END IF;
  IF to_regclass('public.users') IS NOT NULL THEN
    RAISE EXCEPTION 'public.users already exists: transform already applied';
  END IF;
END $$;

-- ------------------------------------------------------------------ 1. users (from auth.users)
CREATE TABLE public.users (
  id                 uuid        NOT NULL DEFAULT gen_random_uuid(),
  email              text        NOT NULL,
  password_hash      text,
  phone              text,
  email_confirmed_at timestamptz,
  last_sign_in_at    timestamptz,
  user_metadata      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_pkey PRIMARY KEY (id),
  CONSTRAINT users_email_key UNIQUE (email)
);

INSERT INTO public.users (id, email, password_hash, phone, email_confirmed_at, last_sign_in_at,
                          user_metadata, created_at, updated_at)
SELECT a.id,
       a.email,
       NULLIF(a.encrypted_password, ''),          -- the ONLY allowed change: '' -> NULL
       a.phone,
       a.email_confirmed_at,
       a.last_sign_in_at,
       COALESCE(a.raw_user_meta_data, '{}'::jsonb),
       COALESCE(a.created_at, now()),
       COALESCE(a.updated_at, a.created_at, now())
FROM auth.users a;

CREATE TRIGGER tr_users_updated_at BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ------------------------------------------------------------------ 2. G-PW password gate (1.3)
DO $$
DECLARE
  n_auth bigint; n_users bigint; n_mismatch bigint; c_auth text; c_users text;
BEGIN
  SELECT count(*) INTO n_auth FROM auth.users;
  SELECT count(*) INTO n_users FROM public.users;
  SELECT count(*) INTO n_mismatch
  FROM auth.users a FULL JOIN public.users u ON u.id = a.id
  WHERE a.id IS NULL OR u.id IS NULL
     OR u.password_hash IS DISTINCT FROM NULLIF(a.encrypted_password, '');
  SELECT md5(string_agg(id::text || ':' || coalesce(NULLIF(encrypted_password, ''), ''), ',' ORDER BY id))
    INTO c_auth FROM auth.users;
  SELECT md5(string_agg(id::text || ':' || coalesce(password_hash, ''), ',' ORDER BY id))
    INTO c_users FROM public.users;
  IF n_auth <> n_users OR n_mismatch <> 0 OR c_auth IS DISTINCT FROM c_users THEN
    RAISE EXCEPTION 'G-PW FAILED: auth.users=% users=% mismatches=% checksum_equal=%',
      n_auth, n_users, n_mismatch, (c_auth = c_users);
  END IF;
  RAISE NOTICE 'G-PW PASS: users=% mismatches=0 checksum=%', n_users, c_users;
END $$;

-- ------------------------------------------------------------------ 3. re-point FKs auth.users -> users
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.conname, c.conrelid::regclass AS tbl, pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c
    WHERE c.contype = 'f' AND c.confrelid = 'auth.users'::regclass
      AND c.connamespace <> 'auth'::regnamespace
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s', r.tbl, r.conname,
                   replace(r.def, 'REFERENCES auth.users(id)', 'REFERENCES public.users(id)'));
    RAISE NOTICE 'FK % on % re-pointed to public.users', r.conname, r.tbl;
  END LOOP;
END $$;

-- services set creator ids explicitly now
ALTER TABLE public.custom_events ALTER COLUMN created_by DROP DEFAULT;

-- ------------------------------------------------------------------ 4. RLS + policies
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT policyname, schemaname, tablename FROM pg_policies WHERE schemaname = 'public' LOOP
    EXECUTE format('DROP POLICY %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
  END LOOP;
  FOR r IN SELECT c.oid::regclass AS tbl FROM pg_class c
           WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p')
             AND (c.relrowsecurity OR c.relforcerowsecurity) LOOP
    EXECUTE format('ALTER TABLE %s NO FORCE ROW LEVEL SECURITY, DISABLE ROW LEVEL SECURITY', r.tbl);
  END LOOP;
END $$;

-- ------------------------------------------------------------------ 5. drop ported / auth-bound functions
-- Bodies saved beforehand in scripts/db/legacy-functions.sql and src/users/legacy-sql/.
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
DROP FUNCTION public.handle_new_user();
DROP FUNCTION public.handle_first_user_confirmation();
DROP FUNCTION public.is_admin();
DROP FUNCTION public.set_user_role(uuid, text);
DROP FUNCTION public.delete_user(uuid);
DROP FUNCTION public.admin_create_user(text, text, text, boolean);
DROP FUNCTION public.admin_create_phone_user(text, text, boolean, text, text, integer, integer,
                                             integer, text, integer, text);
DROP FUNCTION public.set_user_active_status(uuid, boolean);
DROP FUNCTION public.admin_reset_user_password(uuid, text);
DROP FUNCTION public.get_admin_users();
DROP FUNCTION public.increment_blog_views(uuid);
DROP TYPE public.admin_user_data;
-- kept: handle_updated_at, handle_blog_publish, f_unaccent, f_name_search_norm,
--       auth_consume_rate_limit, auth_consume_otp_attempt, match_documents

-- ------------------------------------------------------------------ 6. members search (conditional)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'persons' AND column_name = 'name_search') THEN
    EXECUTE $f$
      CREATE OR REPLACE FUNCTION public.f_name_search_norm(input text) RETURNS text
        LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $b$
        SELECT btrim(regexp_replace(regexp_replace(
          translate(public.f_unaccent(lower(COALESCE(input, ''))), 'đ', 'd'),
          '[^a-z0-9]+', ' ', 'g'), '\s+', ' ', 'g'));
      $b$ $f$;
    EXECUTE $f$
      ALTER TABLE public.persons ADD COLUMN name_search text GENERATED ALWAYS AS (
        public.f_name_search_norm(full_name || ' ' || COALESCE(birth_year::text, '')
                                  || ' ' || COALESCE(generation::text, ''))) STORED $f$;
    EXECUTE 'CREATE INDEX idx_persons_name_search_trgm ON public.persons USING gin (name_search public.gin_trgm_ops)';
    RAISE NOTICE 'members search: name_search column + index created';
  ELSE
    RAISE NOTICE 'members search: name_search already present (prod), unchanged';
  END IF;
END $$;

-- ------------------------------------------------------------------ 7. refresh_tokens
CREATE TABLE public.refresh_tokens (
  id             uuid        NOT NULL DEFAULT gen_random_uuid(),
  user_id        uuid        NOT NULL,
  family_id      uuid        NOT NULL,
  token_hash     text        NOT NULL,
  parent_id      uuid,
  replaced_by_id uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  rotated_at     timestamptz,
  revoked_at     timestamptz,
  revoked_reason text,
  user_agent     text,
  ip             text,
  CONSTRAINT refresh_tokens_pkey PRIMARY KEY (id),
  CONSTRAINT refresh_tokens_token_hash_key UNIQUE (token_hash),
  CONSTRAINT refresh_tokens_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES public.users(id) ON DELETE CASCADE
);
CREATE INDEX idx_refresh_tokens_user_id ON public.refresh_tokens USING btree (user_id);
CREATE INDEX idx_refresh_tokens_family_id ON public.refresh_tokens USING btree (family_id);

-- ------------------------------------------------------------------ 8. documents: source_key + content_hash
-- content_hash = sha256 hex of the UTF-8 content; source_key = <metadata.source>#<content_hash>
-- (order-independent; ingest.py builds the identical key, iteration 7).
ALTER TABLE public.documents ADD COLUMN source_key text, ADD COLUMN content_hash text;
UPDATE public.documents
   SET content_hash = encode(extensions.digest(convert_to(content, 'UTF8'), 'sha256'), 'hex');
UPDATE public.documents SET source_key = (metadata->>'source') || '#' || content_hash;
DO $$
DECLARE n_dup bigint;
BEGIN
  SELECT count(*) - count(DISTINCT source_key) INTO n_dup FROM public.documents WHERE source_key IS NOT NULL;
  IF n_dup > 0 THEN
    RAISE WARNING 'documents: % duplicate (source, content) rows removed (lowest id kept)', n_dup;
    DELETE FROM public.documents d
     USING public.documents k
     WHERE d.source_key = k.source_key AND d.id::text > k.id::text;
  ELSE
    RAISE NOTICE 'documents: 0 duplicate (source, content) rows';
  END IF;
END $$;
CREATE UNIQUE INDEX documents_source_key_key ON public.documents USING btree (source_key);
CREATE INDEX idx_documents_metadata_type ON public.documents USING btree ((metadata->>'type'));

-- ------------------------------------------------------------------ 9. guards (auth still exists)
DO $$
DECLARE n bigint; detail text;
BEGIN
  -- pg_proc: no remaining non-auth function references auth.* in its body or search_path
  SELECT count(*), string_agg(p.oid::regprocedure::text, ', ') INTO n, detail
  FROM pg_proc p
  WHERE p.pronamespace NOT IN ('auth'::regnamespace, 'pg_catalog'::regnamespace,
                               'information_schema'::regnamespace)
    AND (p.prosrc ~ '\mauth\.' OR array_to_string(p.proconfig, ',') ~ '\mauth\M');
  IF n > 0 THEN RAISE EXCEPTION 'guard pg_proc: functions still reference auth: %', detail; END IF;

  -- pg_attrdef: no column default references auth.*
  SELECT count(*), string_agg(d.adrelid::regclass::text, ', ') INTO n, detail
  FROM pg_attrdef d JOIN pg_class c ON c.oid = d.adrelid
  WHERE c.relnamespace <> 'auth'::regnamespace AND pg_get_expr(d.adbin, d.adrelid) ~ '\mauth\.';
  IF n > 0 THEN RAISE EXCEPTION 'guard pg_attrdef: defaults reference auth: %', detail; END IF;

  -- pg_views: no view outside auth references auth.*
  SELECT count(*), string_agg(schemaname || '.' || viewname, ', ') INTO n, detail
  FROM pg_views WHERE schemaname NOT IN ('auth', 'pg_catalog', 'information_schema')
    AND definition ~ '\mauth\.';
  IF n > 0 THEN RAISE EXCEPTION 'guard pg_views: views reference auth: %', detail; END IF;

  -- pg_policy: none left in public
  SELECT count(*) INTO n FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
  WHERE c.relnamespace = 'public'::regnamespace;
  IF n > 0 THEN RAISE EXCEPTION 'guard pg_policy: % policies left in public', n; END IF;

  -- pg_depend: nothing outside auth depends on an object inside auth. Sub-objects (column
  -- defaults, triggers, constraints, rules, policies) are attributed to their table's schema;
  -- toast tables are ignored; any unclassified dependent object counts as a violation.
  WITH dep AS (
    SELECT d.*,
      CASE d.classid
        WHEN 'pg_class'::regclass      THEN (SELECT relnamespace FROM pg_class WHERE oid = d.objid)
        WHEN 'pg_proc'::regclass       THEN (SELECT pronamespace FROM pg_proc WHERE oid = d.objid)
        WHEN 'pg_type'::regclass       THEN (SELECT typnamespace FROM pg_type WHERE oid = d.objid)
        WHEN 'pg_constraint'::regclass THEN (SELECT connamespace FROM pg_constraint WHERE oid = d.objid)
        WHEN 'pg_trigger'::regclass    THEN (SELECT c.relnamespace FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.oid = d.objid)
        WHEN 'pg_attrdef'::regclass    THEN (SELECT c.relnamespace FROM pg_attrdef a JOIN pg_class c ON c.oid = a.adrelid WHERE a.oid = d.objid)
        WHEN 'pg_rewrite'::regclass    THEN (SELECT c.relnamespace FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class WHERE r.oid = d.objid)
        WHEN 'pg_policy'::regclass     THEN (SELECT c.relnamespace FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE p.oid = d.objid)
        WHEN 'pg_index'::regclass      THEN (SELECT relnamespace FROM pg_class WHERE oid = d.objid)
      END AS obj_ns,
      CASE d.refclassid
        WHEN 'pg_class'::regclass     THEN (SELECT relnamespace FROM pg_class WHERE oid = d.refobjid)
        WHEN 'pg_proc'::regclass      THEN (SELECT pronamespace FROM pg_proc WHERE oid = d.refobjid)
        WHEN 'pg_type'::regclass      THEN (SELECT typnamespace FROM pg_type WHERE oid = d.refobjid)
        WHEN 'pg_constraint'::regclass THEN (SELECT connamespace FROM pg_constraint WHERE oid = d.refobjid)
        WHEN 'pg_namespace'::regclass THEN d.refobjid
      END AS ref_ns
    FROM pg_depend d
    WHERE d.deptype <> 'e'
  )
  SELECT count(*), string_agg(pg_describe_object(classid, objid, objsubid) || ' -> '
                              || pg_describe_object(refclassid, refobjid, refobjsubid), '; ')
    INTO n, detail
  FROM dep
  WHERE ref_ns = 'auth'::regnamespace
    AND (obj_ns IS NULL OR obj_ns NOT IN ('auth'::regnamespace, 'pg_toast'::regnamespace));
  IF n > 0 THEN RAISE EXCEPTION 'guard pg_depend: cross-schema dependencies on auth: %', detail; END IF;

  RAISE NOTICE 'guards OK: no references to auth outside auth';
END $$;

-- ------------------------------------------------------------------ 10. drop auth (+ storage)
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.oid::regclass AS obj FROM pg_class c
           WHERE c.relnamespace = 'auth'::regnamespace AND c.relkind IN ('r','p','v','m','f') LOOP
    EXECUTE format('DROP TABLE IF EXISTS %s CASCADE', r.obj);   -- deps proven auth-internal above
  END LOOP;
  FOR r IN SELECT c.oid::regclass AS obj FROM pg_class c
           WHERE c.relnamespace = 'auth'::regnamespace AND c.relkind = 'S' LOOP
    EXECUTE format('DROP SEQUENCE IF EXISTS %s', r.obj);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS obj FROM pg_proc p WHERE p.pronamespace = 'auth'::regnamespace LOOP
    EXECUTE format('DROP FUNCTION %s', r.obj);
  END LOOP;
  FOR r IN SELECT t.oid::regtype AS obj FROM pg_type t
           WHERE t.typnamespace = 'auth'::regnamespace AND t.typtype IN ('e','c','d','r','m')
             AND t.typrelid = 0 LOOP
    EXECUTE format('DROP TYPE %s', r.obj);
  END LOOP;
END $$;
DROP SCHEMA auth RESTRICT;
DROP SCHEMA IF EXISTS storage RESTRICT;

-- ------------------------------------------------------------------ 11. post-asserts
DO $$
DECLARE n bigint; detail text;
BEGIN
  -- D11 extension placement (prod parity)
  SELECT count(*) INTO n FROM pg_extension e
  WHERE (e.extname IN ('pg_trgm','unaccent','vector') AND e.extnamespace = 'public'::regnamespace)
     OR (e.extname = 'pgcrypto' AND e.extnamespace = 'extensions'::regnamespace);
  IF n <> 4 THEN RAISE EXCEPTION 'extension placement mismatch (% of 4 in prod schemas)', n; END IF;

  -- the 17 expected public tables (15 prod + users + refresh_tokens)
  SELECT count(*), string_agg(table_name, ',' ORDER BY table_name) INTO n, detail
  FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';
  IF detail IS DISTINCT FROM 'additional_data_requests,auth_rate_limits,blog_categories,blog_post_categories,blog_post_tags,blog_posts,blog_tags,chat_sessions,custom_events,documents,person_details_private,persons,phone_otp_requests,profiles,refresh_tokens,relationships,users' THEN
    RAISE EXCEPTION 'unexpected public tables (%): %', n, detail;
  END IF;

  IF public.f_unaccent('Phạm') <> 'Pham' THEN RAISE EXCEPTION 'f_unaccent broken'; END IF;
  IF to_regprocedure('public.match_documents(public.vector,integer,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'match_documents missing';
  END IF;
  SELECT count(*) INTO n FROM public.documents WHERE content_hash IS NULL OR source_key IS NULL;
  IF n > 0 THEN RAISE EXCEPTION 'documents: % rows without content_hash/source_key', n; END IF;
END $$;

-- iteration 7: every local DB resolves public, then extensions
DO $$ BEGIN
  EXECUTE format('ALTER DATABASE %I SET search_path = public, extensions', current_database());
END $$;

COMMIT;
