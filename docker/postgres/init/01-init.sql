-- Runs once on first container start (empty volume). Plan §4 / step 0.3.
-- Creates only the five local databases. Extensions are NOT created here: they are created
-- per database, in their prod schemas (D11: pg_trgm/unaccent/vector in `public`, pgcrypto in
-- `extensions`), by backend/scripts/db/restore-raw.sh, the 0_baseline header and seed-test.
--
-- search_path = public, extensions (iteration 7): plpgsql bodies such as match_documents use
-- unqualified operators/relations, and Prisma $queryRaw must resolve them wherever the
-- extension lives. Scripts that DROP/CREATE a database re-apply this setting (it is not
-- inherited from a template).
CREATE DATABASE giapha;
CREATE DATABASE giapha_raw;
CREATE DATABASE giapha_test;
CREATE DATABASE giapha_e2e;
CREATE DATABASE giapha_empty;

ALTER DATABASE giapha       SET search_path = public, extensions;
ALTER DATABASE giapha_raw   SET search_path = public, extensions;
ALTER DATABASE giapha_test  SET search_path = public, extensions;
ALTER DATABASE giapha_e2e   SET search_path = public, extensions;
ALTER DATABASE giapha_empty SET search_path = public, extensions;
