#!/usr/bin/env bash
# Normalizes `pg_dump -s` output (stdin -> stdout) so two databases can be compared and the
# 0_baseline migration is deterministic (plan D6 / iteration-3 normalizer):
#  - drops comments, blank lines, SET / set_config lines and pg_dump's \restrict/\unrestrict
#    meta-commands (random per run);
#  - drops the dump's own CREATE SCHEMA extensions|public, CREATE EXTENSION, COMMENT ON
#    EXTENSION and COMMENT ON SCHEMA public (the baseline header creates them IF NOT EXISTS);
#  - _prisma_migrations is excluded at pg_dump time (-T).
set -euo pipefail
sed -e 's/\r$//' \
  | grep -vE '^--' \
  | grep -vE '^[[:space:]]*$' \
  | grep -vE '^SET [a-z_]+ = ' \
  | grep -vE '^SELECT pg_catalog\.set_config\(' \
  | grep -vE '^[\](restrict|unrestrict)( |$)' \
  | grep -vE '^CREATE SCHEMA (extensions|public);$' \
  | grep -vE '^CREATE EXTENSION ' \
  | grep -vE '^COMMENT ON EXTENSION ' \
  | grep -vE '^COMMENT ON SCHEMA public IS ' \
  || true
