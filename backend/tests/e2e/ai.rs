//! /v1/ai/* service-key endpoints (port of `test/ai-endpoints.e2e-spec.ts`), plus a read-only
//! vector-search = match_documents parity check on the dev copy of the family database.
//! `documents` are captured first and restored afterwards (PUT is a full replace).

use std::io::{Read, Write};
use std::net::SocketAddr;

use chrono::Utc;
use giapha_backend::config::Config;
use giapha_backend::util::sha256_hex;
use serde_json::{Value, json};
use sqlx::Row;

use crate::support::{AI_KEY, App, Res, env, keys, sign_jwt};

const PRIVATE_ALLOW_LIST: [&str; 4] = ["person_id", "phone_number", "occupation", "current_residence"];
const DIM: usize = 384;

/// Deterministic PRNG so failures reproduce.
struct Rng(u32);

impl Rng {
    fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        f64::from(self.0) / 4_294_967_296.0 - 0.5
    }

    fn embedding(&mut self) -> Vec<f64> {
        (0..DIM).map(|_| (self.next() * 1e6).round() / 1e6).collect()
    }
}

fn vec_literal(e: &[f64]) -> String {
    format!("[{}]", e.iter().map(f64::to_string).collect::<Vec<_>>().join(","))
}

fn doc_row(source: &str, content: &str, rng: &mut Rng) -> Value {
    let hash = sha256_hex(content);
    json!({
        "source_key": format!("{source}#{hash}"),
        "content": content,
        "metadata": { "source": source, "type": source.split(':').next() },
        "embedding": rng.embedding(),
        "content_hash": hash,
    })
}

/// An HS256 access-token-shaped cookie: the AI endpoints must ignore user sessions.
fn user_cookie(cfg: &Config) -> String {
    let claims = json!({ "sub": "00000000-0000-0000-0000-000000000001", "role": "admin", "exp": Utc::now().timestamp() + 600 });
    format!("gp_at={}", sign_jwt(&cfg.jwt_access_secret, &claims))
}

async fn call(app: &App, method: &str, path: &str, body: Option<&Value>, headers: &[(&str, &str)]) -> Res {
    let mut req = app.request(method, path);
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    if let Some(body) = body {
        req = req.json(body);
    }
    Res::of(req.send().await.expect("request")).await
}

async fn with_key(app: &App, method: &str, path: &str, body: Option<&Value>) -> Res {
    call(app, method, path, body, &[("X-AI-Service-Key", AI_KEY)]).await
}

async fn index(app: &App) -> Vec<Value> {
    let r = with_key(app, "GET", "/v1/ai/documents/index", None).await;
    assert_eq!(r.status, 200, "{}", r.text);
    r.body.as_array().expect("index").clone()
}

fn by_source_key(mut rows: Vec<Value>) -> Vec<Value> {
    rows.sort_by(|a, b| a["source_key"].as_str().cmp(&b["source_key"].as_str()));
    rows
}

/// source_key -> (id, embedding) of every stored document.
async fn stored(app: &App) -> std::collections::BTreeMap<String, Value> {
    let rows = app.rows("SELECT source_key, id, embedding::text AS embedding FROM public.documents").await;
    rows.into_iter().map(|d| (d["source_key"].as_str().expect("source_key").to_string(), d)).collect()
}

#[tokio::test]
async fn ai_endpoints() {
    let Some(app) = App::boot().await else { return };
    let original = app.count("SELECT count(*) FROM public.documents").await;
    app.snapshot("e2e_snapshot_ai", &["documents"]).await;
    let result = std::panic::AssertUnwindSafe(suite(&app, original));
    let outcome = futures_catch(result).await;
    app.restore("e2e_snapshot_ai", &["documents"]).await;
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// Runs the suite so that `documents` are restored even when an assertion fails.
async fn futures_catch<F: Future<Output = ()>>(f: std::panic::AssertUnwindSafe<F>) -> Result<(), Box<dyn std::any::Any + Send>> {
    use std::pin::Pin;
    use std::task::{Context, Poll};
    struct Catch<F>(Pin<Box<F>>);
    impl<F: Future<Output = ()>> Future for Catch<F> {
        type Output = Result<(), Box<dyn std::any::Any + Send>>;
        fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.0.as_mut().poll(cx))) {
                Ok(Poll::Pending) => Poll::Pending,
                Ok(Poll::Ready(())) => Poll::Ready(Ok(())),
                Err(panic) => Poll::Ready(Err(panic)),
            }
        }
    }
    Catch(Box::pin(f.0)).await
}

async fn suite(app: &App, original: i64) {
    let cfg = app.cfg();
    let zero = json!({ "embedding": vec![0.01; DIM], "k": 3 });
    let routes: [(&str, &str, Option<Value>); 6] = [
        ("GET", "/v1/ai/graph-snapshot", None),
        ("GET", "/v1/ai/graph-snapshot?include=blog", None),
        ("POST", "/v1/ai/vector-search", Some(zero)),
        ("GET", "/v1/ai/documents/index", None),
        ("PUT", "/v1/ai/documents", Some(json!({ "documents": [] }))),
        ("PATCH", "/v1/ai/documents", Some(json!({ "upserts": [], "deletes": [] }))),
    ];

    // ---------------------------------------------------------------- auth: X-AI-Service-Key only
    let cookie = user_cookie(cfg);
    let same_length = format!("{}{}", &AI_KEY[..AI_KEY.len() - 1], if AI_KEY.ends_with('a') { 'b' } else { 'a' });
    for (method, url, body) in &routes {
        let denied: [&[(&str, &str)]; 5] = [
            &[],
            &[("X-AI-Service-Key", "wrong")],
            &[("X-AI-Service-Key", &same_length)],
            &[("Cookie", &cookie)],
            &[("Cookie", &cookie), ("Authorization", "Bearer x")],
        ];
        for headers in denied {
            assert_eq!(
                call(app, method, url, body.as_ref(), headers).await.status,
                401,
                "{method} {url} {:?}",
                headers.iter().map(|h| h.0).collect::<Vec<_>>()
            );
        }
        if *method != "PUT" {
            assert_eq!(with_key(app, method, url, body.as_ref()).await.status, 200, "{method} {url}");
        }
    }

    // ---------------------------------------------------------------- graph-snapshot
    // returns persons (no name_search), relationships, allow-listed private columns; gzip
    let res = app
        .request("GET", "/v1/ai/graph-snapshot?include=blog")
        .header("X-AI-Service-Key", AI_KEY)
        .header("Accept-Encoding", "gzip")
        .send()
        .await
        .expect("request");
    assert_eq!(res.status().as_u16(), 200);
    assert_eq!(res.headers()["content-encoding"], "gzip");
    let mut text = String::new();
    flate2::read::GzDecoder::new(&res.bytes().await.expect("body")[..]).read_to_string(&mut text).expect("gunzip");
    let body: Value = serde_json::from_str(&text).expect("json");
    let list = |name: &str| body[name].as_array().unwrap_or_else(|| panic!("no {name}")).clone();
    assert_eq!(list("persons").len() as i64, app.count("SELECT count(*) FROM public.persons").await);
    assert_eq!(list("relationships").len() as i64, app.count("SELECT count(*) FROM public.relationships").await);
    assert_eq!(list("person_details_private").len() as i64, app.count("SELECT count(*) FROM public.person_details_private").await);
    assert_eq!(list("blog_posts").len() as i64, app.count("SELECT count(*) FROM public.blog_posts WHERE status = 'published'").await);
    for p in list("persons") {
        assert!(p.get("name_search").is_none() && p.get("id").is_some() && p.get("full_name").is_some());
    }
    for r in list("relationships") {
        assert!(["id", "person_a", "person_b", "type", "note"].iter().all(|f| r.get(f).is_some()));
    }
    for row in list("person_details_private") {
        assert!(keys(&row).iter().all(|k| PRIVATE_ALLOW_LIST.contains(&k.as_str())), "{row}");
    }
    for post in list("blog_posts") {
        assert!(["id", "title", "excerpt", "content"].iter().all(|f| post.get(f).is_some()));
        for names in ["categories", "tags"] {
            assert!(post[names].as_array().is_some_and(|a| a.iter().all(Value::is_string)), "{names}: {post}");
        }
    }
    assert!(with_key(app, "GET", "/v1/ai/graph-snapshot", None).await.body.get("blog_posts").is_none());

    // ---------------------------------------------------------------- documents PUT / PATCH / index round-trip
    let mut rng = Rng(42);
    let persons: Vec<Value> = (0..40).map(|i| doc_row(&format!("person:p{i}"), &format!("Thành viên {i}"), &mut rng)).collect();
    let blogs: Vec<Value> = (0..15).map(|i| doc_row(&format!("blog:b{i}"), &format!("Bài viết {i}"), &mut rng)).collect();
    let faq = doc_row("faq:1", "FAQ không thuộc ingest", &mut rng); // non-owned source
    let mut no_hash = doc_row("relationship:r0", "Mối quan hệ 0", &mut rng);
    no_hash.as_object_mut().expect("doc").shift_remove("content_hash");
    let all: Vec<Value> = persons.iter().chain(&blogs).chain([&faq, &no_hash]).cloned().collect();

    // PUT (gzip, > default 100 kb body) fully replaces documents
    let raw = json!({ "documents": all }).to_string();
    assert!(raw.len() > 100 * 1024);
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gz.write_all(raw.as_bytes()).expect("gzip");
    let req = app
        .request("PUT", "/v1/ai/documents")
        .header("X-AI-Service-Key", AI_KEY)
        .header("Content-Type", "application/json")
        .header("Content-Encoding", "gzip")
        .body(gz.finish().expect("gzip"));
    let res = Res::of(req.send().await.expect("request")).await;
    assert_eq!(res.status, 200, "{}", res.text);
    assert_eq!(res.body, json!({ "deleted": original, "inserted": all.len() }));
    let expected: Vec<Value> =
        all.iter().map(|d| json!({ "source_key": d["source_key"], "content_hash": sha256_hex(d["content"].as_str().expect("content")) })).collect();
    assert_eq!(by_source_key(index(app).await), by_source_key(expected));
    assert_eq!(app.count("SELECT count(*) FROM public.documents").await, all.len() as i64);

    // rejects malformed bodies with 400 and writes nothing
    let before = index(app).await;
    let mut short = persons[0].clone();
    short["embedding"] = json!([1, 2, 3]);
    assert_eq!(with_key(app, "PATCH", "/v1/ai/documents", Some(&json!({ "upserts": [short], "deletes": [] }))).await.status, 400);
    assert_eq!(with_key(app, "PUT", "/v1/ai/documents", Some(&json!({ "documents": [persons[0], persons[0]] }))).await.status, 400);
    assert_eq!(with_key(app, "POST", "/v1/ai/vector-search", Some(&json!({ "embedding": vec![0; DIM], "k": 41 }))).await.status, 400);
    assert_eq!(index(app).await, before);

    // PATCH upserts + deletes only the keys in the payload
    let before_by_key = stored(app).await;
    let mut changed = persons[1].clone();
    let changed_hash = sha256_hex("Thành viên 1 (đổi tên)");
    changed["content"] = json!("Thành viên 1 (đổi tên)");
    changed["embedding"] = json!(rng.embedding());
    changed["content_hash"] = json!(changed_hash);
    changed["source_key"] = json!(format!("person:p1#{changed_hash}"));
    let mut same_key_updated = persons[2].clone(); // upsert on existing key
    same_key_updated["embedding"] = json!(rng.embedding());
    let bulk: Vec<Value> = (0..30).map(|i| doc_row(&format!("person:new{i}"), &format!("Mới {i}"), &mut rng)).collect();
    let key = |d: &Value| d["source_key"].as_str().expect("source_key").to_string();
    let deletes = [key(&persons[1]), key(&persons[3]), "person:missing#0".to_string()];
    let upserts: Vec<Value> = [changed.clone(), same_key_updated.clone()].into_iter().chain(bulk.iter().cloned()).collect();
    // > 100 kb, not gzipped
    let res = with_key(app, "PATCH", "/v1/ai/documents", Some(&json!({ "upserts": upserts, "deletes": deletes }))).await;
    assert_eq!(res.status, 200, "{}", res.text);
    assert_eq!(res.body, json!({ "upserted": 32, "deleted": 2 }));
    let after_by_key = stored(app).await;
    let mut expected_keys: Vec<String> = before_by_key.keys().filter(|k| !deletes.contains(k)).cloned().collect();
    expected_keys.push(key(&changed));
    expected_keys.extend(bulk.iter().map(key));
    expected_keys.sort();
    assert_eq!(after_by_key.keys().cloned().collect::<Vec<_>>(), expected_keys);
    assert!(after_by_key.contains_key(&key(&faq)));
    // untouched rows keep id and embedding
    for (k, d) in &before_by_key {
        if !deletes.contains(k) && *k != key(&same_key_updated) {
            assert_eq!(after_by_key.get(k), Some(d), "{k}");
        }
    }
    // same-key upsert updated in place
    let (old, new) = (&before_by_key[&key(&same_key_updated)], &after_by_key[&key(&same_key_updated)]);
    assert_eq!(new["id"], old["id"]);
    assert_ne!(new["embedding"], old["embedding"]);

    // PATCH with only deletes never touches other keys; empty PATCH is a no-op
    let before = index(app).await;
    let res = with_key(app, "PATCH", "/v1/ai/documents", Some(&json!({ "upserts": [], "deletes": [] }))).await;
    assert_eq!((res.status, res.body), (200, json!({ "upserted": 0, "deleted": 0 })));
    assert_eq!(index(app).await, before);
    let res = with_key(app, "PATCH", "/v1/ai/documents", Some(&json!({ "deletes": [blogs[0]["source_key"]] }))).await;
    assert_eq!((res.status, res.body), (200, json!({ "upserted": 0, "deleted": 1 })));
    let kept: Vec<Value> = before.into_iter().filter(|d| d["source_key"] != blogs[0]["source_key"]).collect();
    assert_eq!(index(app).await, kept);

    // vector-search (exact mode) equals an exact-scan ORDER BY embedding <=> q LIMIT k (ids, order, similarity)
    let mut q = Rng(7);
    for filter in [None, Some(json!({})), Some(json!({ "type": "person" })), Some(json!({ "type": "blog" })), Some(json!({ "source": "faq:1" }))] {
        for k in [1, 5, 10, 40] {
            let embedding = q.embedding();
            let mut body = json!({ "embedding": embedding, "k": k });
            if let Some(f) = &filter {
                body["filter"] = f.clone();
            }
            let res = with_key(app, "POST", "/v1/ai/vector-search", Some(&body)).await;
            assert_eq!(res.status, 200, "{}", res.text);
            let hits = res.body.as_array().expect("hits");
            let mut tx = app.db.begin().await.expect("begin");
            sqlx::query("SET LOCAL enable_indexscan = off").execute(&mut *tx).await.expect("set");
            sqlx::query("SET LOCAL enable_bitmapscan = off").execute(&mut *tx).await.expect("set");
            let reference = sqlx::query(
                "SELECT id::text AS id, (1 - (embedding OPERATOR(public.<=>) $1::public.vector))::float8 AS similarity
                   FROM public.documents WHERE metadata @> $2::jsonb
                  ORDER BY embedding OPERATOR(public.<=>) $1::public.vector
                  LIMIT $3",
            )
            .bind(vec_literal(&embedding))
            .bind(filter.clone().unwrap_or_else(|| json!({})).to_string())
            .bind(i64::from(k))
            .fetch_all(&mut *tx)
            .await
            .expect("reference scan");
            tx.rollback().await.expect("rollback");
            assert_eq!(hits.len(), reference.len());
            for (hit, row) in hits.iter().zip(&reference) {
                assert_eq!(hit["id"].as_str(), Some(row.get::<String, _>("id").as_str()));
                assert!((hit["similarity"].as_f64().expect("similarity") - row.get::<f64, _>("similarity")).abs() < 5e-10);
                assert_eq!(keys(hit), ["content", "id", "metadata", "similarity"]);
                if let Some(kind) = filter.as_ref().and_then(|f| f.get("type")) {
                    assert_eq!(&hit["metadata"]["type"], kind);
                }
            }
        }
    }
}

/// Read-only, against the dev copy of the family database (`DATABASE_URL`), unless
/// `SKIP_PROD_DB_TESTS=1`: ids/order identical to match_documents for real embeddings (hnsw mode).
#[tokio::test]
async fn vector_search_parity_on_the_restored_family_database() {
    let url = env("DATABASE_URL").filter(|_| env("SKIP_PROD_DB_TESTS").as_deref() != Some("1") && env("SKIP_DB_TESTS").as_deref() != Some("1"));
    let Some(url) = url else {
        eprintln!("skipped: SKIP_PROD_DB_TESTS=1 or DATABASE_URL not set");
        return;
    };
    let vars = [
        ("DATABASE_URL", url.as_str()),
        ("JWT_ACCESS_SECRET", "e2e-jwt-access-secret-0123456789abcdef0123"),
        ("CHAT_GRANT_SECRET", "e2e-chat-grant-secret-0123456789abcdef0123"),
        ("OTP_CODE_SALT", "x"),
        ("AI_RELOAD_ENABLED", "false"),
        ("AI_SNAPSHOT_SERVICE_KEY", AI_KEY),
        ("AI_VECTOR_SEARCH_MODE", "hnsw"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let st = giapha_backend::build_state(Config::from_map(&vars).expect("config")).expect("state");
    let db = st.db.clone();
    // the bare router: no background jobs (audit flush, retention purge) run against this database
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("addr"));
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, giapha_backend::router(st).into_make_service_with_connect_info::<SocketAddr>()).await;
    });
    // Person docs as seeds so the {type:'person'} filter has in-range neighbours.
    let seeds = sqlx::query("SELECT embedding::text AS embedding FROM public.documents WHERE metadata->>'type' = 'person' ORDER BY source_key LIMIT 6")
        .fetch_all(&db)
        .await
        .expect("seeds");
    assert!(!seeds.is_empty());
    let http = reqwest::Client::new();
    let mut rng = Rng(99);
    for seed in &seeds {
        let base_embedding: Vec<f64> = serde_json::from_str(&seed.get::<String, _>("embedding")).expect("embedding");
        let embedding: Vec<f64> = base_embedding.iter().map(|x| x + rng.next() * 0.02).collect();
        for (k, filter) in [(10, json!({})), (40, json!({})), (10, json!({ "type": "person" }))] {
            let res = http
                .post(format!("{base}/v1/ai/vector-search"))
                .header("X-AI-Service-Key", AI_KEY)
                .json(&json!({ "embedding": embedding, "k": k, "filter": filter }))
                .send()
                .await
                .expect("request");
            assert_eq!(res.status().as_u16(), 200);
            let hits: Vec<Value> = res.json().await.expect("hits");
            let reference = sqlx::query("SELECT id::text AS id FROM match_documents($1::public.vector, $2::int, $3::jsonb)")
                .bind(vec_literal(&embedding))
                .bind(k)
                .bind(filter.to_string())
                .fetch_all(&db)
                .await
                .expect("match_documents");
            let ids: Vec<String> = hits.iter().filter_map(|h| h["id"].as_str().map(str::to_string)).collect();
            assert_eq!(ids, reference.iter().map(|r| r.get::<String, _>("id")).collect::<Vec<_>>());
            // HNSW (ef_search 40) may return fewer than k rows once the index holds dead tuples
            assert!(!hits.is_empty() && hits.len() <= k as usize);
        }
    }
    server.abort();
}
