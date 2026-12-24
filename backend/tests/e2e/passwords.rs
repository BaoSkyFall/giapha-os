//! Password safety checks (ports of `test/db/password-compat.spec.ts` and
//! `test/db/ops-migrate-default-password.spec.ts`). Counts / exit codes only are printed, never
//! hashes or identities.

use std::process::Command;

use giapha_backend::users::verify_password;
use sqlx::{Connection, Row};

use crate::support::{App, env, fixture, test_database_url};

const DEFAULT_MIGRATED_PASSWORD: &str = "000000";

/// `DATABASE_URL` pointed at the dev copy of the family database (`giapha`), unless
/// `SKIP_PROD_DB_TESTS=1` (CI: no such copy exists).
fn family_database_url() -> Option<String> {
    let url = env("DATABASE_URL").filter(|_| env("SKIP_DB_TESTS").as_deref() != Some("1") && env("SKIP_PROD_DB_TESTS").as_deref() != Some("1"))?;
    let mut url = reqwest::Url::parse(&url).expect("DATABASE_URL");
    url.set_path("giapha");
    Some(url.to_string())
}

/// Read-only: (a) only bcrypt prefixes or NULL; (b) bcrypt verification agrees with pgcrypto
/// `extensions.crypt` for '000000' on every real hash ($2b$/$2y$ cannot be evaluated by pgcrypto).
#[tokio::test]
async fn real_hashes_are_bcrypt_and_verify_like_pgcrypto() {
    let Some(url) = family_database_url() else {
        eprintln!("skipped: SKIP_PROD_DB_TESTS=1 or DATABASE_URL not set; needs the local giapha database");
        return;
    };
    let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
    let census = sqlx::query("SELECT coalesce(substr(password_hash, 1, 4), 'NULL') AS p, count(*)::int AS n FROM public.users GROUP BY 1 ORDER BY 1")
        .fetch_all(&mut conn)
        .await
        .expect("census");
    assert!(!census.is_empty());
    let prefixes: Vec<String> = census.iter().map(|r| format!("{}={}", r.get::<String, _>("p"), r.get::<i32, _>("n"))).collect();
    println!("[password-compat] prefix census: {}", prefixes.join(" "));
    assert!(census.iter().all(|r| ["$2a$", "$2b$", "$2y$", "NULL"].contains(&r.get::<String, _>("p").as_str())));

    let rows = sqlx::query(
        "SELECT password_hash AS h, CASE WHEN password_hash LIKE '$2a$%' THEN extensions.crypt($1, password_hash) = password_hash END AS pg
           FROM public.users WHERE password_hash IS NOT NULL",
    )
    .bind(DEFAULT_MIGRATED_PASSWORD)
    .fetch_all(&mut conn)
    .await
    .expect("hashes");
    assert!(!rows.is_empty());
    let (mut agree, mut bcrypt_only, mut still_default) = (0, 0, 0);
    for r in &rows {
        let ours = verify_password(DEFAULT_MIGRATED_PASSWORD, Some(&r.get::<String, _>("h"))).await;
        still_default += usize::from(ours);
        match r.get::<Option<bool>, _>("pg") {
            None => {
                bcrypt_only += 1;
                agree += 1;
            }
            Some(pg) => agree += usize::from(pg == ours),
        }
    }
    println!("[password-compat] hashes={} agree={agree} bcrypt_only={bcrypt_only} still_default_pin={still_default}", rows.len());
    assert_eq!(agree, rows.len());
}

/// The seed-test `$2a$` fixtures (incl. sampled real hashes) verify with their known test PINs.
#[tokio::test]
async fn fixture_hashes_verify_with_their_known_test_pins() {
    let Some(app) = App::boot().await else { return };
    let seed = fixture("db/seed-test.json");
    let pin_of = |email: &str| {
        let known = seed["users"].as_array().expect("users").iter().find(|u| u["email"] == email).and_then(|u| u["pin"].as_str());
        known.or(email.starts_with("sampled-").then_some(DEFAULT_MIGRATED_PASSWORD)).map(str::to_string)
    };
    let rows = app.rows("SELECT email, password_hash AS h FROM public.users WHERE email LIKE '%fixture.test' OR email LIKE 'member-849000000%'").await;
    assert!(!rows.is_empty(), "the test database has no fixtures (run `giapha-backend seed-test`)");
    for r in &rows {
        let (email, hash) = (r["email"].as_str().expect("email"), r["h"].as_str().expect("hash"));
        assert!(hash.starts_with("$2a$"));
        let pin = pin_of(email).unwrap_or_else(|| panic!("no known PIN for a fixture user"));
        assert!(verify_password(&pin, Some(hash)).await);
        let pg: bool = sqlx::query("SELECT extensions.crypt($1, $2) = $2 AS ok").bind(&pin).bind(hash).fetch_one(&app.db).await.expect("pgcrypto").get("ok");
        assert!(pg);
    }
    println!("[password-compat] fixtures verified={}", rows.len());
}

/// `ops migrate-default-password` without flags is a dry-run that performs ZERO writes, and
/// `--execute` without the confirm token / ALLOW_PASSWORD_RESET refuses. Runs the real binary
/// against the test database and proves the checksum over id||password_hash is unchanged.
#[tokio::test]
async fn migrate_default_password_is_a_dry_run_unless_explicitly_confirmed() {
    let Some(app) = App::boot().await else { return };
    let url = reqwest::Url::parse(&test_database_url().expect("DATABASE_URL_TEST")).expect("url");
    let database = url.path().trim_start_matches('/').to_string();
    let run = |args: &[&str]| {
        let out = Command::new(env!("CARGO_BIN_EXE_giapha-backend"))
            .args(["ops", "migrate-default-password", &format!("--db={database}")])
            .args(args)
            .env("DATABASE_URL", url.as_str())
            .env_remove("ALLOW_PASSWORD_RESET") // the reset must never be enabled from this test
            .output()
            .expect("run giapha-backend");
        (out.status.code(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
    };
    let checksum = || app.scalar("SELECT md5(coalesce(string_agg(id::text || '|' || coalesce(password_hash, ''), ',' ORDER BY id), '')) FROM public.users");
    let before = checksum().await;

    // without flags: dry-run, exit 0, zero writes
    let (status, out) = run(&[]);
    assert_eq!(status, Some(0), "{out}");
    assert!(out.contains("Writes: 0"), "{out}");
    assert_eq!(checksum().await, before);

    // --execute without confirm / ALLOW_PASSWORD_RESET: refuses, zero writes
    assert_eq!(run(&["--execute"]).0, Some(1));
    assert_eq!(run(&["--execute", "--confirm=YES_I_UNDERSTAND"]).0, Some(1));
    assert_eq!(checksum().await, before);
}
