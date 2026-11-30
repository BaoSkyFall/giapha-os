-- Runs once, on the first start of an EMPTY postgres_data volume, against POSTGRES_DB.
-- Same placement as prod / the 0_baseline header (D11): pg_trgm, unaccent, vector in `public`,
-- pgcrypto in `extensions`; plus the iteration-7 database search_path (plpgsql bodies such as
-- match_documents use unqualified operators). The 0_baseline header repeats these statements
-- idempotently. Scripts that DROP/CREATE the database (restore-postgres.sh, seed-from-dump.sh)
-- re-apply the search_path themselves (database settings are not part of a pg_dump archive).
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

DO $$ BEGIN
  EXECUTE format('ALTER DATABASE %I SET search_path = public, extensions', current_database());
END $$;
