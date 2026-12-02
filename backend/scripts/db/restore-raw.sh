#!/usr/bin/env bash
# Step 1.1 — restore the prod pg_dump (-Fc, schemas public+auth+extensions) into giapha_raw.
#   usage: restore-raw.sh [dump-file]   (default: $GIAPHA_DUMP from backend/.env)
# The dump is never modified. giapha_raw = prod as-is, minus `search_persons_fuzzy` (no caller
# on giapha-os or rag `main`), plus exactly one patch (f_unaccent schema-qualified body) so
# the generated persons.name_search column computes during the data section.
# `documents`, `match_documents` and the `vector` extension ARE restored (AI spec v2).
source "$(dirname "${BASH_SOURCE[0]}")/_lib.sh"

DUMP="${1:-${GIAPHA_DUMP:-}}"
[[ -n "$DUMP" && -f "$DUMP" ]] || die "dump file not found: '${DUMP}' (pass a path or set GIAPHA_DUMP)"
DUMP_SHA=$(sha256sum "$DUMP" | cut -d' ' -f1)
DUMP_SIZE=$(wc -c <"$DUMP" | tr -d ' ')
log "dump: $(basename "$DUMP") ($DUMP_SIZE bytes, sha256 $DUMP_SHA)"
C_DUMP="$(container_dump_path "$DUMP")"
log "dump in container: $C_DUMP"

# ---------------------------------------------------------------- TOC + exclusion filter
in_container pg_restore -l "$C_DUMP" >"$TMP_DIR/toc.full.txt" || die "pg_restore -l failed (corrupt dump?)"
EXCLUDE_RE='search_persons_fuzzy'
grep -E  "$EXCLUDE_RE" "$TMP_DIR/toc.full.txt" | grep -v '^;' >"$TMP_DIR/toc.excluded.txt" || true
grep -vE "$EXCLUDE_RE" "$TMP_DIR/toc.full.txt" >"$TMP_DIR/toc.list"
log "TOC: $(grep -vc '^;' "$TMP_DIR/toc.full.txt") entries, excluded $(wc -l <"$TMP_DIR/toc.excluded.txt" | tr -d ' ') (search_persons_fuzzy)"
grep -q 'TABLE DATA public documents' "$TMP_DIR/toc.list" || die "TOC has no documents data entry"
# f_unaccent is created up front with the patched body (below), because PG16 already inlines
# it while creating the persons.name_search generated column in pre-data.
F_UNACCENT_RE=' FUNCTION public f_unaccent\(text\) '
grep -qE "$F_UNACCENT_RE" "$TMP_DIR/toc.list" || die "TOC has no public.f_unaccent(text) entry"
grep -vE "$F_UNACCENT_RE" "$TMP_DIR/toc.list" >"$TMP_DIR/toc.list.tmp" && mv "$TMP_DIR/toc.list.tmp" "$TMP_DIR/toc.list"
to_container "$TMP_DIR/toc.list" "$C_WORK/toc.list"

# Row counts straight from the dump's COPY blocks (source of truth for row-counts.ts).
in_container sh -c "pg_restore -a -L '$C_WORK/toc.list' -f - '$C_DUMP' | awk '
  /^COPY / { t=\$2; n=0; inb=1; next }
  inb && /^\\\\\\.\$/ { print t\" \"n; inb=0; next }
  inb { n++ }'" >"$TMP_DIR/dump-counts.txt"
DUMP_DOCS=$(awk '$1=="public.documents"{print $2}' "$TMP_DIR/dump-counts.txt")
[[ -n "$DUMP_DOCS" ]] || die "could not count public.documents rows in the dump"
log "dump COPY counts: $(wc -l <"$TMP_DIR/dump-counts.txt" | tr -d ' ') tables, documents=$DUMP_DOCS"

# ---------------------------------------------------------------- recreate giapha_raw
# Stub Supabase roles (policies reference them; restore runs --no-owner --no-acl).
psql_db postgres <<'SQL'
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','supabase_admin',
                           'authenticator','supabase_auth_admin'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', r);
    END IF;
  END LOOP;
END $$;
SQL
recreate_db giapha_raw
# D11 prod placement: pg_trgm/unaccent/vector in public (prod DDL references
# public.gin_trgm_ops, public.vector, public.vector_cosine_ops), pgcrypto in extensions
# (prod function bodies call extensions.crypt/gen_salt).
create_prod_extensions giapha_raw
psql_db giapha_raw -c 'CREATE SCHEMA auth;'
log "patch: f_unaccent (schema-qualified, search_path-independent; D11) before pre-data"
psql_db giapha_raw <<'SQL'
CREATE FUNCTION public.f_unaccent(text) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $$;
SQL

# ---------------------------------------------------------------- pre-check
# (a) objects dumped in schema `extensions` are outside the restore scope (-n public -n auth).
#     Known Supabase platform event-trigger helpers are reported; anything else aborts.
# schema entry / schema ACL / default ACLs are not objects and are not restored.
ALLOWED_EXT_OBJS='SCHEMA - extensions|ACL - SCHEMA extensions|DEFAULT ACL extensions|grant_pg_cron_access|grant_pg_graphql_access|grant_pg_net_access|pgrst_ddl_watch|pgrst_drop_watch|set_graphql_placeholder'
EXT_ENTRIES=$(grep -v '^;' "$TMP_DIR/toc.full.txt" | grep -E ' extensions ' || true)
UNKNOWN_EXT=$(printf '%s\n' "$EXT_ENTRIES" | grep -v '^$' | grep -vE "$ALLOWED_EXT_OBJS" || true)
[[ -z "$UNKNOWN_EXT" ]] || die "dump contains extensions.* objects not provided locally:
$UNKNOWN_EXT"
log "pre-check: $(printf '%s\n' "$EXT_ENTRIES" | grep -c . || true) extensions.* TOC entries skipped (Supabase platform helpers, unreferenced)"

# (b) every schema-qualified reference from restored public/auth DDL to extensions.* or to a
#     public.* object NOT defined by the dump itself must be provided by a local extension.
in_container pg_restore -s -L "$C_WORK/toc.list" -n public -n auth -f - "$C_DUMP" >"$TMP_DIR/raw-ddl.sql"
grep -oE 'extensions\.[a-z_0-9]+' "$TMP_DIR/raw-ddl.sql" | sort -u | cut -d. -f2 >"$TMP_DIR/ref-ext.txt" || true
grep -oE 'public\.[a-z_0-9]+' "$TMP_DIR/raw-ddl.sql" | sort -u | cut -d. -f2 >"$TMP_DIR/ref-public.txt" || true
grep -oE '^CREATE [A-Z ]*public\.[a-z_0-9]+' "$TMP_DIR/raw-ddl.sql" | sed 's/.*public\.//' | sort -u >"$TMP_DIR/defined-public.txt"
MISSING=""
check_provided() { # schema name
  psql_val giapha_raw "SELECT EXISTS (
     SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='$1' AND p.proname='$2'
     UNION ALL SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='$1' AND t.typname='$2'
     UNION ALL SELECT 1 FROM pg_opclass o JOIN pg_namespace n ON n.oid=o.opcnamespace WHERE n.nspname='$1' AND o.opcname='$2'
     UNION ALL SELECT 1 FROM pg_ts_dict d JOIN pg_namespace n ON n.oid=d.dictnamespace WHERE n.nspname='$1' AND d.dictname='$2')"
}
while read -r name; do
  [[ -z "$name" ]] && continue
  [[ "$(check_provided extensions "$name")" == t ]] || MISSING+="extensions.$name "
done <"$TMP_DIR/ref-ext.txt"
while read -r name; do
  [[ -z "$name" ]] && continue
  [[ "$(check_provided public "$name")" == t ]] || MISSING+="public.$name "
done < <(comm -23 "$TMP_DIR/ref-public.txt" "$TMP_DIR/defined-public.txt")
[[ -z "$MISSING" ]] || die "restored DDL references objects no local extension provides: $MISSING"
log "pre-check: extension refs OK (extensions.{$(paste -sd, "$TMP_DIR/ref-ext.txt")}; public.{$(comm -23 "$TMP_DIR/ref-public.txt" "$TMP_DIR/defined-public.txt" | paste -sd,)})"

# ---------------------------------------------------------------- sectioned restore
PR=(pg_restore --exit-on-error --no-owner --no-acl -n public -n auth -L "$C_WORK/toc.list" -U postgres -d giapha_raw)
log "restore: pre-data"
in_container "${PR[@]}" --section=pre-data "$C_DUMP"
log "restore: data"
in_container "${PR[@]}" --section=data "$C_DUMP"
log "restore: post-data (GIN + HNSW indexes)"
in_container "${PR[@]}" --section=post-data "$C_DUMP"

# ---------------------------------------------------------------- post-restore assertions
FUZZY=$(psql_val giapha_raw "SELECT count(*) FROM pg_proc WHERE proname='search_persons_fuzzy'")
DOCS_REL=$(psql_val giapha_raw "SELECT to_regclass('public.documents') IS NOT NULL")
DOCS=$(psql_val giapha_raw "SELECT count(*) FROM public.documents")
MATCH=$(psql_val giapha_raw "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='match_documents'")
VEC_TYPE=$(psql_val giapha_raw "SELECT to_regtype('public.vector') IS NOT NULL")
[[ "$FUZZY" == 0 && "$DOCS_REL" == t && "$DOCS" == "$DUMP_DOCS" && "$MATCH" == 1 && "$VEC_TYPE" == t ]] \
  || die "post-restore assertion failed (search_persons_fuzzy=$FUZZY documents_exists=$DOCS_REL documents=$DOCS/$DUMP_DOCS match_documents=$MATCH vector_type=$VEC_TYPE)"
# every dumped table restored completely
while read -r tbl n; do
  got=$(psql_val giapha_raw "SELECT count(*) FROM $tbl")
  [[ "$got" == "$n" ]] || die "row count mismatch for $tbl: dump=$n restored=$got"
done <"$TMP_DIR/dump-counts.txt"
UNACCENT=$(psql_val giapha_raw "SELECT public.f_unaccent('Phạm')")
[[ "$UNACCENT" == "Pham" ]] || die "f_unaccent('Phạm') returned '$UNACCENT'"

HAS_NS=$(psql_val giapha_raw "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='persons' AND column_name='name_search')")
VEC_SCHEMA=$(psql_val giapha_raw "SELECT extnamespace::regnamespace::text FROM pg_extension WHERE extname='vector'")
VEC_VERSION=$(psql_val giapha_raw "SELECT extversion FROM pg_extension WHERE extname='vector'")
VEC_OP_SCHEMA=$(psql_val giapha_raw "SELECT n.nspname FROM pg_operator o JOIN pg_namespace n ON n.oid=o.oprnamespace WHERE o.oprname='<=>' AND o.oprleft='public.vector'::regtype AND o.oprright='public.vector'::regtype")
PERSONS=$(psql_val giapha_raw "SELECT count(*) FROM public.persons")
USERS=$(psql_val giapha_raw "SELECT count(*) FROM auth.users")
log "post-restore OK: persons=$PERSONS auth.users=$USERS documents=$DOCS has_name_search=$HAS_NS vector=$VEC_SCHEMA@$VEC_VERSION"

# ---------------------------------------------------------------- .db-state.json (fresh)
EXCL_JSON=$(node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").split(/\r?\n/).filter(Boolean);
  process.stdout.write(JSON.stringify(lines.map(l => l.split(/\s+/).slice(3).join(" "))));
' "$TMP_DIR/toc.excluded.txt")
COUNTS_JSON=$(node -e '
  const o = {};
  for (const l of require("fs").readFileSync(process.argv[1], "utf8").split(/\r?\n/).filter(Boolean)) {
    const [t, n] = l.split(" "); o[t] = Number(n);
  }
  process.stdout.write(JSON.stringify(o));
' "$TMP_DIR/dump-counts.txt")
rm -f "$STATE_FILE"
state_merge "$(cat <<JSON
{
  "restored_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "dump_file": "$(basename "$DUMP")",
  "dump_sha256": "$DUMP_SHA",
  "dump_size_bytes": $DUMP_SIZE,
  "has_name_search": $([[ "$HAS_NS" == t ]] && echo true || echo false),
  "search_path": "public, extensions",
  "vector_schema": "$VEC_SCHEMA",
  "vector_version": "$VEC_VERSION",
  "vector_operator_schema": "$VEC_OP_SCHEMA",
  "vector_distance_operator": "OPERATOR($VEC_OP_SCHEMA.<=>)",
  "dump_counts": $COUNTS_JSON,
  "toc_excluded": $EXCL_JSON
}
JSON
)"
log "wrote .db-state.json; done"
