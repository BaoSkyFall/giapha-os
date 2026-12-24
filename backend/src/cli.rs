//! Command-line tools of the backend binary (everything except serving HTTP):
//!
//! - `migrate deploy` / `migrate status`: applies the SQL migrations in `prisma/migrations`
//!   and records them in `_prisma_migrations` exactly like `prisma migrate deploy` did, so a
//!   database migrated by Prisma keeps its history and new migrations continue from it.
//! - `seed-test`, `seed-e2e`, `seed-e2e-persons`: the test / Playwright databases.
//! - `ops check-phone-readiness | apply-phone-mapping | migrate-default-password`.
//!
//! All of them connect with DATABASE_URL (`.env` is loaded without overriding the environment).

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::postgres::{PgConnectOptions, PgConnection};
use sqlx::{AssertSqlSafe, ConnectOptions, Connection, Row};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use uuid::Uuid;

type CliResult<T = ()> = Result<T, String>;

const DEFAULT_DATABASE_URL: &str = "postgresql://postgres:postgres@localhost:5434/giapha";
const CONFIRM_TOKEN: &str = "YES_I_UNDERSTAND";
const DEFAULT_PIN: &str = "000000";
const E2E_DB: &str = "giapha_e2e";
/// The lock `prisma migrate` takes, so the two tools never migrate concurrently.
const MIGRATE_ADVISORY_LOCK: i64 = 72707369;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn database_url() -> String {
    std::env::var("DATABASE_URL").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| DEFAULT_DATABASE_URL.to_string())
}

/// Connection options for DATABASE_URL, optionally pointed at another database of that server.
fn connect_options(database: Option<&str>) -> CliResult<PgConnectOptions> {
    // no statement logging: a slow migration would otherwise be logged with its whole SQL text
    let options = crate::pool_options(&database_url())?.1.disable_statement_logging();
    Ok(match database {
        Some(db) => options.database(db),
        None => options,
    })
}

async fn connect(database: Option<&str>) -> CliResult<PgConnection> {
    connect_options(database)?.connect().await.map_err(err)
}

fn database_name(options: &PgConnectOptions) -> String {
    options.get_database().unwrap_or("giapha").to_string()
}

fn dir_from_env(var: &str, default: &str) -> PathBuf {
    std::env::var(var).ok().filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(default))
}

fn migrations_dir() -> PathBuf {
    dir_from_env("MIGRATIONS_DIR", "prisma/migrations")
}

fn fixture(name: &str) -> CliResult<Value> {
    let path = dir_from_env("FIXTURES_DIR", "test/fixtures").join("db").join(name);
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
}

fn bcrypt_2a(pin: &str) -> CliResult<String> {
    bcrypt::hash_with_result(pin, 10).map(|parts| parts.format_for_version(bcrypt::Version::TwoA)).map_err(err)
}

// ---------------------------------------------------------------- arguments

struct Args(Vec<String>);

impl Args {
    /// `--name` -> `Some("")`, `--name=value` -> `Some(value)`.
    fn value(&self, name: &str) -> Option<String> {
        let bare = format!("--{name}");
        let prefix = format!("--{name}=");
        self.0.iter().find_map(|a| if *a == bare { Some(String::new()) } else { a.strip_prefix(&prefix).map(str::to_string) })
    }
    fn flag(&self, name: &str) -> bool {
        self.value(name).is_some()
    }
}

// ---------------------------------------------------------------- migrations

struct Migration {
    name: String,
    sql: String,
}

fn local_migrations(dir: &Path) -> CliResult<Vec<Migration>> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))? {
        let entry = entry.map_err(err)?;
        let file = entry.path().join("migration.sql");
        if file.is_file() {
            let sql = std::fs::read_to_string(&file).map_err(|e| format!("{}: {e}", file.display()))?;
            out.push(Migration { name: entry.file_name().to_string_lossy().into_owned(), sql });
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// sha256 of the file, as stored in `_prisma_migrations.checksum`.
pub fn checksum(sql: &str) -> String {
    hex::encode(Sha256::digest(sql.as_bytes()))
}

struct History {
    applied: HashSet<String>,
    failed: Vec<String>,
}

async fn history(conn: &mut PgConnection, create: bool) -> CliResult<History> {
    if create {
        let ddl = "CREATE TABLE IF NOT EXISTS _prisma_migrations (
            id                      VARCHAR(36) PRIMARY KEY NOT NULL,
            checksum                VARCHAR(64) NOT NULL,
            finished_at             TIMESTAMPTZ,
            migration_name          VARCHAR(255) NOT NULL,
            logs                    TEXT,
            rolled_back_at          TIMESTAMPTZ,
            started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
            applied_steps_count     INTEGER NOT NULL DEFAULT 0
        )";
        sqlx::query(ddl).execute(&mut *conn).await.map_err(err)?;
    } else {
        let exists: bool = sqlx::query_scalar("SELECT to_regclass('_prisma_migrations') IS NOT NULL").fetch_one(&mut *conn).await.map_err(err)?;
        if !exists {
            return Ok(History { applied: HashSet::new(), failed: vec![] });
        }
    }
    let rows =
        sqlx::query("SELECT migration_name, finished_at IS NOT NULL AS finished FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY started_at")
            .fetch_all(&mut *conn)
            .await
            .map_err(err)?;
    let mut h = History { applied: HashSet::new(), failed: vec![] };
    for r in rows {
        let name: String = r.try_get("migration_name").map_err(err)?;
        if r.try_get::<bool, _>("finished").map_err(err)? {
            h.applied.insert(name);
        } else {
            h.failed.push(name);
        }
    }
    h.failed.retain(|n| !h.applied.contains(n));
    Ok(h)
}

/// Applies every pending migration in name order; returns the names applied. A migration that
/// failed earlier (started, never finished, not marked rolled back) blocks the deploy, like Prisma.
pub async fn migrate_deploy(conn: &mut PgConnection, dir: &Path) -> CliResult<Vec<String>> {
    let migrations = local_migrations(dir)?;
    sqlx::query("SELECT pg_advisory_lock($1)").bind(MIGRATE_ADVISORY_LOCK).execute(&mut *conn).await.map_err(err)?;
    let result = apply_pending(conn, &migrations).await;
    sqlx::query("SELECT pg_advisory_unlock($1)").bind(MIGRATE_ADVISORY_LOCK).execute(&mut *conn).await.map_err(err)?;
    result
}

async fn apply_pending(conn: &mut PgConnection, migrations: &[Migration]) -> CliResult<Vec<String>> {
    let h = history(conn, true).await?;
    if !h.failed.is_empty() {
        return Err(format!("migrate found failed migrations in the target database, new migrations will not be applied: {}", h.failed.join(", ")));
    }
    let mut applied = Vec::new();
    for m in migrations.iter().filter(|m| !h.applied.contains(&m.name)) {
        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at) VALUES ($1, $2, $3, now())")
            .bind(&id)
            .bind(checksum(&m.sql))
            .bind(&m.name)
            .execute(&mut *conn)
            .await
            .map_err(err)?;
        // the whole file as one simple-protocol query, exactly how Prisma sent it
        if let Err(e) = sqlx::raw_sql(AssertSqlSafe(m.sql.clone())).execute(&mut *conn).await {
            let _ = sqlx::query("UPDATE _prisma_migrations SET logs = $2 WHERE id = $1").bind(&id).bind(e.to_string()).execute(&mut *conn).await;
            return Err(format!("migration {} failed: {e}", m.name));
        }
        sqlx::query("UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE id = $1")
            .bind(&id)
            .execute(&mut *conn)
            .await
            .map_err(err)?;
        applied.push(m.name.clone());
    }
    Ok(applied)
}

async fn migrate(args: &[String]) -> CliResult<i32> {
    let dir = migrations_dir();
    let mut conn = connect(None).await?;
    match args.first().map(String::as_str) {
        Some("deploy") => {
            let total = local_migrations(&dir)?.len();
            println!("{total} migration(s) found in {}", dir.display());
            let applied = migrate_deploy(&mut conn, &dir).await?;
            if applied.is_empty() {
                println!("No pending migrations to apply.");
            } else {
                for name in &applied {
                    println!("Applied migration {name}");
                }
                println!("All migrations have been successfully applied.");
            }
            Ok(0)
        }
        Some("status") => {
            let local = local_migrations(&dir)?;
            let h = history(&mut conn, false).await?;
            let pending: Vec<&str> = local.iter().filter(|m| !h.applied.contains(&m.name)).map(|m| m.name.as_str()).collect();
            println!("{} migration(s) found in {}", local.len(), dir.display());
            if !h.failed.is_empty() {
                println!("Failed migration(s): {}", h.failed.join(", "));
                return Ok(1);
            }
            if !pending.is_empty() {
                println!("Following migration(s) have not yet been applied:\n{}", pending.join("\n"));
                return Ok(1);
            }
            println!("Database schema is up to date!");
            Ok(0)
        }
        _ => Err("usage: giapha-backend migrate <deploy|status>".into()),
    }
}

// ---------------------------------------------------------------- seeds

/// Recreates database `db` (FORCE) with the `public, extensions` search_path.
async fn recreate_database(db: &str, template: Option<&str>) -> CliResult {
    let quoted = |name: &str| format!("\"{}\"", name.replace('"', "\"\""));
    let mut admin = connect(Some("postgres")).await?;
    let run = |sql: String| sqlx::raw_sql(AssertSqlSafe(sql));
    run(format!("DROP DATABASE IF EXISTS {} WITH (FORCE)", quoted(db))).execute(&mut admin).await.map_err(err)?;
    match template {
        Some(t) => {
            sqlx::query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()")
                .bind(t)
                .execute(&mut admin)
                .await
                .map_err(err)?;
            run(format!("CREATE DATABASE {} TEMPLATE {}", quoted(db), quoted(t))).execute(&mut admin).await.map_err(err)?;
        }
        None => {
            run(format!("CREATE DATABASE {}", quoted(db))).execute(&mut admin).await.map_err(err)?;
        }
    }
    run(format!("ALTER DATABASE {} SET search_path = public, extensions", quoted(db))).execute(&mut admin).await.map_err(err)?;
    admin.close().await.map_err(err)
}

/// Deterministic unit vector for fixture document `i`, as a pgvector text literal.
fn fixture_embedding(i: usize, dims: usize) -> String {
    let v: Vec<f64> = (0..dims).map(|j| (((i + 1) * (j + 1)) as f64 * 0.013).sin() + ((j + 3) as f64 * 0.07).cos()).collect();
    let norm = v.iter().map(|x| x * x).sum::<f64>().sqrt();
    let parts: Vec<String> = v.iter().map(|x| format!("{:.6}", x / norm).parse::<f64>().unwrap_or(0.0).to_string()).collect();
    format!("[{}]", parts.join(","))
}

/// Up to 3 real `$2a$` hashes of the documented default PIN from the local `giapha` copy,
/// re-keyed to anonymized fixture ids. Read-only; skipped when that database is absent.
async fn sample_real_hashes() -> Vec<String> {
    if std::env::var("SKIP_PROD_DB_TESTS").as_deref() == Ok("1") {
        return vec![];
    }
    let Ok(mut giapha) = connect(Some("giapha")).await else { return vec![] };
    let present: bool = sqlx::query_scalar("SELECT to_regclass('public.users') IS NOT NULL").fetch_one(&mut giapha).await.unwrap_or(false);
    if !present {
        return vec![];
    }
    let sql = "SELECT password_hash FROM public.users
                WHERE password_hash LIKE '$2a$%' AND extensions.crypt($1, password_hash) = password_hash
                ORDER BY md5(id::text) LIMIT 3";
    sqlx::query_scalar(sql).bind(DEFAULT_PIN).fetch_all(&mut giapha).await.unwrap_or_default()
}

fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v[key].as_str()
}

fn uuid_of(v: &Value, key: &str) -> CliResult<Uuid> {
    text(v, key).and_then(|s| Uuid::parse_str(s).ok()).ok_or_else(|| format!("fixture field {key} is not a uuid"))
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map(Vec::as_slice).unwrap_or_default()
}

async fn insert_user(tx: &mut PgConnection, u: &Value, hash: &str, confirmed: bool, phone_column: Option<&str>) -> CliResult {
    let phone = text(u, "phone");
    let metadata = match phone {
        Some(p) => json!({ "phone_number": p, "auth_method": "phone_password" }),
        None => json!({}),
    };
    sqlx::query(
        "INSERT INTO public.users (id, email, password_hash, phone, email_confirmed_at, user_metadata)
         VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() END, $6)",
    )
    .bind(uuid_of(u, "id")?)
    .bind(text(u, "email"))
    .bind(hash)
    .bind(phone_column)
    .bind(confirmed)
    .bind(metadata)
    .execute(&mut *tx)
    .await
    .map_err(err)?;
    Ok(())
}

/// `giapha_test` := fresh database + migrations + the synthetic fixtures of
/// `test/fixtures/db/seed-test.json`.
pub async fn seed_test() -> CliResult {
    let db = match std::env::var("DATABASE_URL_TEST").ok().filter(|v| !v.is_empty()) {
        Some(url) => database_name(&crate::pool_options(&url)?.1),
        None => "giapha_test".to_string(),
    };
    if ["giapha", "giapha_raw", "postgres", ""].contains(&db.as_str()) {
        return Err(format!("refusing to recreate database \"{db}\" (DATABASE_URL_TEST must name a scratch test DB)"));
    }
    let fx = fixture("seed-test.json")?;
    let sampled = sample_real_hashes().await;

    println!("[seed-test] recreate {db} + migrate deploy");
    recreate_database(&db, None).await?;
    let mut c = connect(Some(&db)).await?;
    migrate_deploy(&mut c, &migrations_dir()).await?;

    let mut tx = c.begin().await.map_err(err)?;
    let mut users: Vec<(Value, String)> = Vec::new();
    for u in list(&fx, "users") {
        users.push((u.clone(), bcrypt_2a(text(u, "pin").unwrap_or_default())?));
    }
    for (i, hash) in sampled.iter().enumerate() {
        let u = json!({
            "id": format!("00000000-0000-4000-8000-0000000001{:02}", i + 1), "email": format!("sampled-{}@fixture.test", i + 1),
            "role": "member", "is_active": true, "phone": null, "email_confirmed": true, "full_name": null,
        });
        users.push((u, hash.clone()));
    }
    for (u, hash) in &users {
        insert_user(&mut tx, u, hash, u["email_confirmed"] == json!(true), text(u, "phone")).await?;
        sqlx::query(
            "INSERT INTO public.profiles (id, role, is_active, phone_number, full_name, profile_completed_at)
             VALUES ($1, $2::public.user_role_enum, $3, $4, $5, CASE WHEN $5::text IS NOT NULL THEN now() END)",
        )
        .bind(uuid_of(u, "id")?)
        .bind(text(u, "role"))
        .bind(u["is_active"].as_bool())
        .bind(text(u, "phone"))
        .bind(text(u, "full_name"))
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    }
    for p in list(&fx, "persons") {
        sqlx::query(
            "INSERT INTO public.persons (id, full_name, gender, birth_year, generation, is_deceased, is_in_law, branch)
             VALUES ($1, $2, $3::public.gender_enum, $4, $5, $6, $7, $8)",
        )
        .bind(uuid_of(p, "id")?)
        .bind(text(p, "full_name"))
        .bind(text(p, "gender"))
        .bind(p["birth_year"].as_i64().map(|n| n as i32))
        .bind(p["generation"].as_i64().map(|n| n as i32))
        .bind(p["is_deceased"].as_bool())
        .bind(p["is_in_law"].as_bool().unwrap_or(false))
        .bind(text(p, "branch"))
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    }
    for r in list(&fx, "relationships") {
        sqlx::query("INSERT INTO public.relationships (type, person_a, person_b) VALUES ($1::public.relationship_type_enum, $2, $3)")
            .bind(text(r, "type"))
            .bind(uuid_of(r, "person_a")?)
            .bind(uuid_of(r, "person_b")?)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
    }
    for d in list(&fx, "person_details_private") {
        sqlx::query("INSERT INTO public.person_details_private (person_id, phone_number, occupation, current_residence) VALUES ($1, $2, $3, $4)")
            .bind(uuid_of(d, "person_id")?)
            .bind(text(d, "phone_number"))
            .bind(text(d, "occupation"))
            .bind(text(d, "current_residence"))
            .execute(&mut *tx)
            .await
            .map_err(err)?;
    }
    for e in list(&fx, "custom_events") {
        sqlx::query("INSERT INTO public.custom_events (id, name, event_date, status, created_by) VALUES ($1, $2, $3::date, $4, $5)")
            .bind(uuid_of(e, "id")?)
            .bind(text(e, "name"))
            .bind(text(e, "event_date"))
            .bind(text(e, "status"))
            .bind(uuid_of(e, "created_by")?)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
    }
    let blog = &fx["blog"];
    for k in list(blog, "categories") {
        sqlx::query("INSERT INTO public.blog_categories (id, name, slug) VALUES ($1, $2, $3)")
            .bind(uuid_of(k, "id")?)
            .bind(text(k, "name"))
            .bind(text(k, "slug"))
            .execute(&mut *tx)
            .await
            .map_err(err)?;
    }
    for t in list(blog, "tags") {
        sqlx::query("INSERT INTO public.blog_tags (id, name) VALUES ($1, $2)")
            .bind(uuid_of(t, "id")?)
            .bind(text(t, "name"))
            .execute(&mut *tx)
            .await
            .map_err(err)?;
    }
    for b in list(blog, "posts") {
        let id = uuid_of(b, "id")?;
        sqlx::query(
            "INSERT INTO public.blog_posts (id, title, slug, content, status, author_id)
             VALUES ($1, $2, $3, $2, $4::public.blog_post_status, $5)",
        )
        .bind(id)
        .bind(text(b, "title"))
        .bind(text(b, "slug"))
        .bind(text(b, "status"))
        .bind(uuid_of(b, "author_id")?)
        .execute(&mut *tx)
        .await
        .map_err(err)?;
        sqlx::query("INSERT INTO public.blog_post_categories (post_id, category_id) VALUES ($1, $2)")
            .bind(id)
            .bind(uuid_of(&blog["categories"][0], "id")?)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        sqlx::query("INSERT INTO public.blog_post_tags (post_id, tag_id) VALUES ($1, $2)")
            .bind(id)
            .bind(uuid_of(&blog["tags"][0], "id")?)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
    }
    let types = ["person", "relationship", "blog_post"];
    let count = fx["documents"]["count"].as_u64().unwrap_or(0) as usize;
    let dims = fx["documents"]["dimensions"].as_u64().unwrap_or(0) as usize;
    for i in 0..count {
        let kind = types[i % types.len()];
        let source = format!("fixture/{kind}/{i}");
        let content = format!("Tài liệu kiểm thử số {i} ({kind})");
        let hash = checksum(&content);
        sqlx::query(
            "INSERT INTO public.documents (content, metadata, embedding, content_hash, source_key)
             VALUES ($1, $2, $3::public.vector, $4, $5)",
        )
        .bind(&content)
        .bind(json!({ "source": source, "type": kind }))
        .bind(fixture_embedding(i, dims))
        .bind(&hash)
        .bind(format!("{source}#{hash}"))
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    }
    tx.commit().await.map_err(err)?;

    // post-seed assertions
    let broken: i32 = sqlx::query_scalar(
        "SELECT count(*)::int FROM public.documents
          WHERE content_hash <> encode(extensions.digest(convert_to(content, 'UTF8'), 'sha256'), 'hex')
             OR source_key <> (metadata->>'source') || '#' || content_hash",
    )
    .fetch_one(&mut c)
    .await
    .map_err(err)?;
    if broken != 0 {
        return Err(format!("{broken} documents violate the content_hash/source_key rule"));
    }
    let top = sqlx::query("SELECT id::text AS id FROM match_documents((SELECT embedding FROM public.documents ORDER BY source_key LIMIT 1), 3, '{}')")
        .fetch_all(&mut c)
        .await
        .map_err(err)?;
    if top.len() != 3 {
        return Err(format!("match_documents returned no rows on {db}"));
    }
    let counts = sqlx::query(
        "SELECT 'users' t, count(*)::int n FROM public.users UNION ALL
         SELECT 'persons', count(*)::int FROM public.persons UNION ALL
         SELECT 'relationships', count(*)::int FROM public.relationships UNION ALL
         SELECT 'documents', count(*)::int FROM public.documents",
    )
    .fetch_all(&mut c)
    .await
    .map_err(err)?;
    let summary: Vec<String> = counts.iter().map(|r| format!("{}={}", r.get::<String, _>("t"), r.get::<i32, _>("n"))).collect();
    println!("[seed-test] seeded {} (sampled real $2a$ hashes: {})", summary.join(" "), sampled.len());
    c.close().await.map_err(err)
}

/// Lunar day/month a few days after `today` (a date in Asia/Ho_Chi_Minh), kept inside the current
/// lunar month ("tháng này có giỗ ai").
fn gio_thu_lunar_date(today: chrono::NaiveDate) -> (i32, i32) {
    use chrono::Datelike;
    let t = crate::amlich::solar_to_lunar(today.day() as i32, today.month() as i32, today.year());
    (if t.day + 3 <= 29 { t.day + 3 } else { t.day }, t.month)
}

/// Upserts the synthetic AI-advisor persons into `giapha_e2e` only. Idempotent.
async fn seed_e2e_persons(c: &mut PgConnection, db: &str) -> CliResult<usize> {
    if db != E2E_DB {
        return Err(format!("refusing to seed synthetic persons into \"{db}\" (only {E2E_DB})"));
    }
    let fx = fixture("e2e-ai-persons.json")?;
    let (gio_day, gio_month) = gio_thu_lunar_date((chrono::Utc::now() + chrono::Duration::hours(7)).date_naive());
    let int = |p: &Value, key: &str| p[key].as_i64().map(|n| n as i32);
    let mut tx = c.begin().await.map_err(err)?;
    for p in list(&fx, "persons") {
        let id = text(p, "id").unwrap_or_default();
        if !id.starts_with("e2e00000-") {
            return Err(format!("fixture person id must start with e2e00000-: {id}"));
        }
        let seeded = text(p, "death_lunar") == Some("seed:today+3");
        sqlx::query(
            "INSERT INTO public.persons (id, full_name, gender, generation, branch, birth_year, birth_order,
                                         death_year, death_day, death_month, death_date_text, is_deceased,
                                         other_names, note)
             VALUES ($1, $2, $3::public.gender_enum, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
             ON CONFLICT (id) DO UPDATE SET
               full_name = EXCLUDED.full_name, gender = EXCLUDED.gender, generation = EXCLUDED.generation,
               branch = EXCLUDED.branch, birth_year = EXCLUDED.birth_year, birth_order = EXCLUDED.birth_order,
               death_year = EXCLUDED.death_year, death_day = EXCLUDED.death_day, death_month = EXCLUDED.death_month,
               death_date_text = EXCLUDED.death_date_text, is_deceased = EXCLUDED.is_deceased,
               other_names = EXCLUDED.other_names, note = EXCLUDED.note",
        )
        .bind(uuid_of(p, "id")?)
        .bind(text(p, "full_name"))
        .bind(text(p, "gender"))
        .bind(int(p, "generation"))
        .bind(text(p, "branch"))
        .bind(int(p, "birth_year"))
        .bind(int(p, "birth_order"))
        .bind(int(p, "death_year"))
        .bind(if seeded { Some(gio_day) } else { int(p, "death_day") })
        .bind(if seeded { Some(gio_month) } else { int(p, "death_month") })
        .bind(text(p, "death_date_text"))
        .bind(p["is_deceased"].as_bool())
        .bind(text(p, "other_names"))
        .bind(text(p, "note"))
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    }
    for r in list(&fx, "relationships") {
        sqlx::query(
            "INSERT INTO public.relationships (type, person_a, person_b)
             VALUES ($1::public.relationship_type_enum, $2, $3)
             ON CONFLICT (person_a, person_b, type) DO NOTHING",
        )
        .bind(text(r, "type"))
        .bind(uuid_of(r, "person_a")?)
        .bind(uuid_of(r, "person_b")?)
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    }
    tx.commit().await.map_err(err)?;
    let n = list(&fx, "persons").len();
    println!("[seed-e2e-persons] {db}: upserted {n} synthetic AI persons (giỗ thử = {gio_day}/{gio_month} âm)");
    Ok(n)
}

const USERS_CHECKSUM: &str = "SELECT md5(string_agg(id::text || ':' || coalesce(password_hash, ''), ',' ORDER BY id)) FROM public.users";

/// `giapha_e2e` := TEMPLATE giapha (the local transformed copy) + the synthetic e2e accounts.
/// Existing users and their hashes are never modified; the checksum is re-verified.
async fn seed_e2e() -> CliResult {
    let users = fixture("e2e-users.json")?;
    let users = list(&users, "users").to_vec();
    println!("[seed-e2e] recreate {E2E_DB} from template giapha");
    recreate_database(E2E_DB, Some("giapha")).await?;
    println!("[seed-e2e] migrate deploy on {E2E_DB}");
    let mut c = connect(Some(E2E_DB)).await?;
    migrate_deploy(&mut c, &migrations_dir()).await?;

    let before: Option<String> = sqlx::query_scalar(USERS_CHECKSUM).fetch_one(&mut c).await.map_err(err)?;
    let stored = std::fs::read_to_string(".db-state.json")
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|s| s["password_checksum"].as_str().map(str::to_string));
    if stored.is_some() && stored != before {
        return Err(format!("{E2E_DB} copy does not match the G-PW checksum of giapha"));
    }
    let mut ids = Vec::new();
    let mut tx = c.begin().await.map_err(err)?;
    for u in &users {
        let id = uuid_of(u, "id")?;
        ids.push(id);
        let clash: i32 = sqlx::query_scalar(
            "SELECT count(*)::int FROM public.users u LEFT JOIN public.profiles p ON p.id = u.id
              WHERE u.id = $1 OR u.email = $2 OR ($3::text IS NOT NULL AND p.phone_number = $3)",
        )
        .bind(id)
        .bind(text(u, "email"))
        .bind(text(u, "phone"))
        .fetch_one(&mut *tx)
        .await
        .map_err(err)?;
        if clash > 0 {
            return Err(format!("e2e fixture user collides with an existing user ({})", text(u, "role").unwrap_or_default()));
        }
        insert_user(&mut tx, u, &bcrypt_2a(text(u, "pin").unwrap_or_default())?, true, None).await?;
        sqlx::query(
            "INSERT INTO public.profiles (id, role, is_active, phone_number, full_name, profile_completed_at)
             VALUES ($1, $2::public.user_role_enum, true, $3, $4, now())",
        )
        .bind(id)
        .bind(text(u, "role"))
        .bind(text(u, "phone"))
        .bind(text(u, "full_name"))
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    }
    tx.commit().await.map_err(err)?;
    let after: Option<String> =
        sqlx::query_scalar(AssertSqlSafe(format!("{USERS_CHECKSUM} WHERE id <> ALL($1)"))).bind(&ids).fetch_one(&mut c).await.map_err(err)?;
    if after != before {
        return Err(format!("existing user hashes changed on {E2E_DB}"));
    }
    seed_e2e_persons(&mut c, E2E_DB).await?;
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM public.users").fetch_one(&mut c).await.map_err(err)?;
    println!("[seed-e2e] {E2E_DB} ready: users={n} (+{} e2e accounts); prod hashes unchanged", users.len());
    c.close().await.map_err(err)
}

// ---------------------------------------------------------------- ops

struct Profile {
    id: String,
    role: String,
    is_active: bool,
    phone_number: Option<String>,
}

fn has_phone(p: &Profile) -> bool {
    p.phone_number.as_deref().is_some_and(|n| !n.is_empty())
}

struct AuthUser {
    email: Option<String>,
    phone: Option<String>,
    metadata: Value,
}

async fn open_db(args: &Args) -> CliResult<(String, PgConnection)> {
    let named = args.value("db").filter(|d| !d.is_empty());
    let options = connect_options(named.as_deref())?;
    let db = database_name(&options);
    Ok((db, options.connect().await.map_err(err)?))
}

async fn profiles(c: &mut PgConnection) -> CliResult<Vec<Profile>> {
    let rows = sqlx::query("SELECT id::text AS id, role::text AS role, is_active, phone_number FROM public.profiles").fetch_all(c).await.map_err(err)?;
    Ok(rows.iter().map(|r| Profile { id: r.get("id"), role: r.get("role"), is_active: r.get("is_active"), phone_number: r.get("phone_number") }).collect())
}

async fn auth_users(c: &mut PgConnection, ids: &[String]) -> CliResult<HashMap<String, AuthUser>> {
    let rows = sqlx::query("SELECT id::text AS id, email, phone, user_metadata FROM public.users WHERE id::text = ANY($1)")
        .bind(ids)
        .fetch_all(c)
        .await
        .map_err(err)?;
    Ok(rows
        .iter()
        .map(|r| {
            (
                r.get("id"),
                AuthUser {
                    email: r.get("email"),
                    phone: r.get("phone"),
                    metadata: r.try_get::<Option<Value>, _>("user_metadata").ok().flatten().unwrap_or(Value::Null),
                },
            )
        })
        .collect())
}

/// GoTrue parity: users.phone, then user_metadata.phone_number / phone.
fn auth_phone_of(u: Option<&AuthUser>) -> String {
    let Some(u) = u else { return String::new() };
    let from_meta = u.metadata["phone_number"].as_str().or(u.metadata["phone"].as_str()).unwrap_or("");
    u.phone.as_deref().filter(|p| !p.is_empty()).unwrap_or(from_meta).to_string()
}

/// Phone numbers are personal data: ops output only shows a masked form.
fn mask(phone: &str) -> String {
    if phone.is_empty() { String::new() } else { crate::auth::mask_phone_number(phone) }
}

/// READ-ONLY: reports active profiles without phone_number and duplicate phone numbers.
/// Exit 0; with `--strict`, 2 when issues are found.
async fn check_phone_readiness(args: &Args) -> CliResult<i32> {
    let (db, mut c) = open_db(args).await?;
    let list = profiles(&mut c).await?;
    let active: Vec<&Profile> = list.iter().filter(|p| p.is_active).collect();
    let missing: Vec<&Profile> = active.iter().copied().filter(|p| !has_phone(p)).collect();
    let mut counts: Vec<(String, usize)> = Vec::new();
    for p in active.iter().filter(|p| has_phone(p)) {
        let phone = p.phone_number.clone().unwrap_or_default();
        match counts.iter_mut().find(|(k, _)| *k == phone) {
            Some((_, n)) => *n += 1,
            None => counts.push((phone, 1)),
        }
    }
    let duplicates: Vec<&(String, usize)> = counts.iter().filter(|(_, n)| *n > 1).collect();

    println!("Database: {db}");
    println!("Total profiles: {}", list.len());
    println!("Active profiles: {}", active.len());
    println!("Active profiles missing phone_number: {}", missing.len());
    println!("Duplicate phone_number values among active profiles: {}", duplicates.len());
    if !missing.is_empty() {
        let ids: Vec<String> = missing.iter().map(|p| p.id.clone()).collect();
        let users = auth_users(&mut c, &ids).await?;
        println!("Missing active profile phone_number details:");
        for p in &missing {
            let u = users.get(&p.id);
            println!(
                "{}",
                json!({
                    "id": p.id, "role": p.role, "email": u.and_then(|u| u.email.clone()).unwrap_or_default(),
                    "auth_phone": mask(&auth_phone_of(u)), "auth_error": if u.is_some() { "" } else { "User not found" },
                })
            );
        }
    }
    if !duplicates.is_empty() {
        println!("Duplicate phone_number values among active profiles:");
        for (phone, count) in &duplicates {
            println!("{}", json!({ "phone_number": mask(phone), "count": count }));
        }
    }
    let has_issues = !missing.is_empty() || !duplicates.is_empty();
    Ok(if has_issues && args.flag("strict") { 2 } else { 0 })
}

/// Default (or `--dry-run`): READ-ONLY on the DB; writes a mapping template for active profiles
/// missing phone_number to `--file` (default `.reports/phone-mapping.json`).
/// `--execute --confirm=YES_I_UNDERSTAND`: validates the filled file and sets profiles.phone_number.
async fn apply_phone_mapping(args: &Args) -> CliResult<i32> {
    let execute = args.flag("execute") && !args.flag("dry-run");
    let file = PathBuf::from(args.value("file").filter(|f| !f.is_empty()).unwrap_or_else(|| ".reports/phone-mapping.json".into()));
    let (db, mut c) = open_db(args).await?;
    println!("Database: {db}{}", if execute { "" } else { " (dry-run: no database writes)" });

    let all = profiles(&mut c).await?;
    let active: Vec<&Profile> = all.iter().filter(|p| p.is_active).collect();
    let missing: Vec<&Profile> = active.iter().copied().filter(|p| !has_phone(p)).collect();
    if missing.is_empty() {
        println!("No active profiles are missing phone_number. Nothing to map.");
        return Ok(0);
    }
    let ids: Vec<String> = missing.iter().map(|p| p.id.clone()).collect();
    let users = auth_users(&mut c, &ids).await?;
    let email_of = |id: &str| users.get(id).and_then(|u| u.email.clone()).unwrap_or_default();

    if !execute {
        let template: Vec<Value> =
            missing.iter().map(|p| json!({ "id": p.id, "role": p.role, "email": email_of(&p.id), "phone_number": auth_phone_of(users.get(&p.id)) })).collect();
        if let Some(parent) = file.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(err)?;
        }
        std::fs::write(&file, format!("{}\n", serde_json::to_string_pretty(&template).map_err(err)?)).map_err(err)?;
        println!("Wrote mapping template for {} profiles to: {}", template.len(), file.display());
        println!("Fill missing phone_number values, then run:");
        println!("giapha-backend ops apply-phone-mapping --execute --file={} --confirm={CONFIRM_TOKEN}", file.display());
        return Ok(0);
    }

    if args.value("confirm").as_deref() != Some(CONFIRM_TOKEN) {
        eprintln!("Missing required --confirm={CONFIRM_TOKEN} safety confirmation.");
        return Ok(1);
    }
    let Ok(raw_text) = std::fs::read_to_string(&file) else {
        eprintln!("Mapping file not found: {}", file.display());
        return Ok(1);
    };
    let raw: Value = match serde_json::from_str(&raw_text) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("Failed to parse mapping JSON file: {e}");
            return Ok(1);
        }
    };
    let Some(entries) = raw.as_array().or_else(|| raw["mappings"].as_array()) else {
        eprintln!("Mapping file must be an array or an object with `mappings`.");
        return Ok(1);
    };

    let missing_ids: Vec<&str> = missing.iter().map(|p| p.id.as_str()).collect();
    let mut normalized: Vec<(String, String)> = Vec::new();
    let mut parse_errors: Vec<(String, String)> = Vec::new();
    for item in entries {
        let id = crate::util::js_trim(&crate::util::js_to_string_or_undefined(item.get("id").filter(|v| !v.is_null()))).to_string();
        let phone = match item.get("phone_number") {
            Some(Value::String(s)) if !s.is_empty() => s.clone(),
            Some(Value::Number(n)) if n.as_f64() != Some(0.0) => n.to_string(),
            _ => continue,
        };
        if id.is_empty() || id == "undefined" || !missing_ids.contains(&id.as_str()) {
            continue;
        }
        match crate::auth::normalize_vietnam_phone(&phone) {
            Ok(p) => {
                normalized.retain(|(k, _)| *k != id);
                normalized.push((id, p));
            }
            Err(reason) => parse_errors.push((id, reason)),
        }
    }
    if !parse_errors.is_empty() {
        eprintln!("Invalid phone numbers detected in mapping file:");
        for (id, reason) in &parse_errors {
            eprintln!("- {id}: {reason}");
        }
        return Ok(1);
    }
    let unmapped: Vec<&&Profile> = missing.iter().filter(|p| !normalized.iter().any(|(id, _)| *id == p.id)).collect();
    if !unmapped.is_empty() {
        eprintln!("Mapping file is incomplete. Missing {} active profile(s):", unmapped.len());
        for p in unmapped {
            let (role, email) = (if p.role.is_empty() { "unknown" } else { &p.role }, email_of(&p.id));
            eprintln!("- {} role={role} email={}", p.id, if email.is_empty() { "unknown" } else { &email });
        }
        return Ok(1);
    }
    let mut seen: HashMap<&str, &str> = HashMap::new();
    for (id, phone) in &normalized {
        if let Some(prev) = seen.insert(phone, id).filter(|prev| prev != id) {
            eprintln!("Duplicate phone_number in mapping file: used by {prev} and {id}");
            return Ok(1);
        }
    }
    for (id, phone) in &normalized {
        if let Some(other) = active.iter().find(|p| p.id != *id && p.phone_number.as_deref() == Some(phone.as_str())) {
            eprintln!("Conflict with existing profile phone_number already assigned to {}", other.id);
            return Ok(1);
        }
    }
    let (mut success, mut failed) = (0, 0);
    for (id, phone) in &normalized {
        match sqlx::query("UPDATE public.profiles SET phone_number = $2 WHERE id::text = $1").bind(id).bind(phone).execute(&mut c).await {
            Ok(_) => success += 1,
            Err(e) => {
                failed += 1;
                eprintln!("Failed to update {id}: {e}");
            }
        }
    }
    println!("Phone mapping complete. Updated: {success}, Failed: {failed}");
    Ok(if failed > 0 { 2 } else { 0 })
}

/// DANGER: resets EVERY non-admin user's PIN to "000000". Excluded from every runbook. Defaults
/// to DRY-RUN and performs ZERO writes unless ALL of `--execute`, `--confirm=YES_I_UNDERSTAND`
/// and env `ALLOW_PASSWORD_RESET=1` are given (plus `--allow-prod` when NODE_ENV=production).
async fn migrate_default_password(args: &Args) -> CliResult<i32> {
    let (db, mut c) = open_db(args).await?;
    let users: Vec<Profile> = profiles(&mut c).await?.into_iter().filter(|p| p.role != "admin").collect();
    println!("Database: {db}");
    println!("Found {} non-admin users.", users.len());
    if !args.flag("execute") {
        println!(
            "Dry-run only. Writes: 0. Re-run with --execute --confirm={CONFIRM_TOKEN} and ALLOW_PASSWORD_RESET=1 to set password {DEFAULT_PIN} for all non-admin users."
        );
        return Ok(0);
    }
    let missing = users.iter().filter(|u| !has_phone(u)).count();
    if missing > 0 {
        eprintln!("Aborting. {missing} non-admin users do not have phone_number mapped. Writes: 0.");
        return Ok(1);
    }
    if users.iter().map(|u| u.phone_number.as_deref()).collect::<HashSet<_>>().len() != users.len() {
        eprintln!("Aborting. Duplicate phone_number detected among non-admin users. Writes: 0.");
        return Ok(1);
    }
    if args.value("confirm").as_deref() != Some(CONFIRM_TOKEN) {
        eprintln!("Missing required --confirm={CONFIRM_TOKEN} safety confirmation. Writes: 0.");
        return Ok(1);
    }
    if std::env::var("ALLOW_PASSWORD_RESET").as_deref() != Ok("1") {
        eprintln!("Refusing: ALLOW_PASSWORD_RESET=1 is not set in the environment. Writes: 0.");
        return Ok(1);
    }
    if std::env::var("NODE_ENV").as_deref() == Ok("production") && !args.flag("allow-prod") {
        eprintln!("Refusing to run in production without --allow-prod. Writes: 0.");
        return Ok(1);
    }
    let (mut writes, mut failed) = (0, 0);
    for u in &users {
        let hash = bcrypt_2a(DEFAULT_PIN)?;
        match sqlx::query("UPDATE public.users SET password_hash = $2, updated_at = now() WHERE id::text = $1").bind(&u.id).bind(hash).execute(&mut c).await {
            Ok(r) if r.rows_affected() == 1 => writes += 1,
            Ok(_) => {
                failed += 1;
                eprintln!("Failed for user {}: no such user", u.id);
            }
            Err(e) => {
                failed += 1;
                eprintln!("Failed for user {}: {e}", u.id);
            }
        }
    }
    println!("Migration complete. Updated: {writes}, Failed: {failed}");
    Ok(if failed > 0 { 2 } else { 0 })
}

// ---------------------------------------------------------------- dispatch

pub const USAGE: &str = "usage: giapha-backend [serve]
       giapha-backend migrate <deploy|status>
       giapha-backend seed-test | seed-e2e | seed-e2e-persons
       giapha-backend ops <check-phone-readiness|apply-phone-mapping|migrate-default-password> [--db=<name>] [options]";

/// Runs a tool command; `None` when `args` is not one (the caller serves HTTP).
pub async fn run(args: &[String]) -> Option<i32> {
    let command = args.first().map(String::as_str)?;
    if command == "serve" {
        return None;
    }
    let rest = &args[1..];
    let result: CliResult<i32> = match command {
        "migrate" => migrate(rest).await,
        "seed-test" => seed_test().await.map(|_| 0),
        "seed-e2e" => seed_e2e().await.map(|_| 0),
        "seed-e2e-persons" => match connect(Some(E2E_DB)).await {
            Ok(mut c) => seed_e2e_persons(&mut c, E2E_DB).await.map(|_| 0),
            Err(e) => Err(e),
        },
        "ops" => {
            let ops_args = Args(rest.get(1..).unwrap_or_default().to_vec());
            match rest.first().map(String::as_str) {
                Some("check-phone-readiness") => check_phone_readiness(&ops_args).await,
                Some("apply-phone-mapping") => apply_phone_mapping(&ops_args).await,
                Some("migrate-default-password") => migrate_default_password(&ops_args).await,
                _ => Err(USAGE.to_string()),
            }
        }
        _ => Err(USAGE.to_string()),
    };
    Some(result.unwrap_or_else(|e| {
        eprintln!("{command} failed: {e}");
        1
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_read_flags_and_values() {
        let a = Args(vec!["--execute".into(), "--file=a b.json".into(), "--confirm=YES_I_UNDERSTAND".into()]);
        assert!(a.flag("execute"));
        assert!(!a.flag("dry-run"));
        assert_eq!(a.value("file").as_deref(), Some("a b.json"));
        assert_eq!(a.value("confirm").as_deref(), Some(CONFIRM_TOKEN));
        assert_eq!(a.value("execute").as_deref(), Some(""));
    }

    #[test]
    fn checksum_is_the_sha256_prisma_stored() {
        assert_eq!(checksum("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(checksum(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    }

    #[test]
    fn fixture_embedding_is_a_unit_vector_literal() {
        let lit = fixture_embedding(0, 8);
        let v: Vec<f64> = lit.trim_matches(['[', ']']).split(',').map(|x| x.parse().unwrap()).collect();
        assert_eq!(v.len(), 8);
        assert!((v.iter().map(|x| x * x).sum::<f64>() - 1.0).abs() < 1e-5);
    }

    #[test]
    fn auth_phone_prefers_the_column_then_metadata() {
        let u = |phone: Option<&str>, metadata: Value| AuthUser { email: None, phone: phone.map(str::to_string), metadata };
        assert_eq!(auth_phone_of(Some(&u(Some("+84900000001"), json!({ "phone_number": "x" })))), "+84900000001");
        assert_eq!(auth_phone_of(Some(&u(None, json!({ "phone_number": "0900000002" })))), "0900000002");
        assert_eq!(auth_phone_of(Some(&u(Some(""), json!({ "phone": "0900000003" })))), "0900000003");
        assert_eq!(auth_phone_of(None), "");
        assert_eq!(mask("+84900000123"), "+84 *** *** 123");
        assert_eq!(mask(""), "");
    }

    #[test]
    fn e2e_ai_persons_use_only_e2e_ids_and_reference_only_their_own_persons() {
        let fx = fixture("e2e-ai-persons.json").unwrap();
        let persons = fx["persons"].as_array().unwrap();
        let ids: std::collections::HashSet<&str> = persons.iter().map(|p| p["id"].as_str().unwrap()).collect();
        assert_eq!(ids.len(), persons.len());
        let id_format = regex::Regex::new("^e2e00000-0000-4000-8001-[0-9a-f]{12}$").unwrap();
        assert!(ids.iter().all(|id| id_format.is_match(id)));
        for r in fx["relationships"].as_array().unwrap() {
            assert!(ids.contains(r["person_a"].as_str().unwrap()) && ids.contains(r["person_b"].as_str().unwrap()));
        }
    }

    #[test]
    fn e2e_ai_persons_have_the_named_personas_the_playwright_spec_expects() {
        let fx = fixture("e2e-ai-persons.json").unwrap();
        let persons = fx["persons"].as_array().unwrap();
        let named = |name: &str| persons.iter().filter(|p| p["full_name"] == name).collect::<Vec<_>>();
        // Unique on purpose: the prod copy already has a real "Phạm Phú Thử" (đời 5), which made 3 candidates.
        assert_eq!(named("Phạm Phú Trùng Danh").len(), 2);
        for name in ["Phạm Phú Kiểm Cha", "Phạm Phú Kiểm A", "Phạm Phú Kiểm B", "Phạm Phú Thần Chủ Mẫu", "Phạm Phú Giỗ Thử", "Phạm Phú Còn Sống"]
        {
            assert_eq!(named(name).len(), 1, "{name}");
        }
        let tcm = named("Phạm Phú Thần Chủ Mẫu")[0];
        assert_eq!(tcm["is_deceased"], true);
        let note = tcm["note"].as_str().unwrap();
        assert!(regex::Regex::new("Thần chủ:.*Đệ cửu thế").unwrap().is_match(note));
        assert!(note.contains("Gò Mả"));
        assert!(note.contains("ngày 24 tháng 11 âm lịch"));
        assert_eq!(named("Phạm Phú Còn Sống")[0]["is_deceased"], false);
    }

    #[test]
    fn synthetic_gio_is_dated_inside_the_current_lunar_month_a_few_days_ahead() {
        let date = |d| chrono::NaiveDate::from_ymd_opt(2026, 12, d).unwrap();
        // 2026-12-02 = 24/10 âm -> 27/10; late in the month it clamps to today's lunar day (28/10).
        assert_eq!(gio_thu_lunar_date(date(2)), (27, 10));
        assert_eq!(gio_thu_lunar_date(date(6)), (28, 10));
    }
}
