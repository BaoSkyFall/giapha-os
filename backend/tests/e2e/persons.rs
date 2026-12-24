//! persons, person_details_private, relationships, genealogy graph (port of
//! `test/persons.e2e-spec.ts`). Writes only touch persons named "E2E-TMP …" (relationships
//! cascade), removed before and after.

use giapha_backend::db;
use giapha_backend::persons::FEATURED_ROOT_IDS;
use giapha_backend::util::tokenize_for_search;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::support::{App, Route, assert_matches, env, keys, pluck, routes};

const TMP: &str = "E2E-TMP";
const TO: &str = "10000000-0000-4000-8000-000000000001";
const BA: &str = "10000000-0000-4000-8000-000000000002";
const THIEP: &str = "10000000-0000-4000-8000-000000000003";
const ANH: &str = "10000000-0000-4000-8000-000000000005";
const DAU: &str = "10000000-0000-4000-8000-000000000006";
const CHAU: &str = "10000000-0000-4000-8000-000000000007";
const NOBODY: &str = "10000000-0000-4000-8000-0000000000ff";

async fn cleanup(app: &App) {
    app.exec(&format!("DELETE FROM public.persons WHERE full_name LIKE '{TMP}%'")).await;
}

async fn tmp_person(app: &App, name: &str, extra: Value) -> String {
    let mut body = json!({ "full_name": format!("{TMP} {name}"), "gender": "male" });
    body.as_object_mut().expect("object").extend(extra.as_object().expect("object").clone());
    let r = app.send("POST", "/v1/persons", "editor", Some(body)).await;
    r.body["id"].as_str().unwrap_or_else(|| panic!("create {name}: {}", r.text)).to_string()
}

async fn person(app: &App, id: &str) -> Value {
    app.rows(&format!("SELECT * FROM public.persons WHERE id = '{id}'")).await.into_iter().next().expect("person")
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

/// The `db:search-parity` fast-path query: every token must match `name_search`.
async fn fast_path(db: &PgPool, q: &str, limit: i64) -> Vec<String> {
    let tokens = tokenize_for_search(q);
    let filter: Vec<String> = (1..=tokens.len()).map(|i| format!("name_search ILIKE ${i}")).collect();
    let sql = format!(
        "SELECT id::text AS id FROM public.persons {} ORDER BY birth_year ASC NULLS LAST, id ASC LIMIT ${}",
        if filter.is_empty() { String::new() } else { format!("WHERE {}", filter.join(" AND ")) },
        tokens.len() + 1
    );
    let mut query = db::dynamic(sql);
    for t in &tokens {
        query = query.bind(format!("%{t}%"));
    }
    let rows = db::all(query.bind(limit), db).await.expect("fast path");
    pluck(&Value::Array(rows), "id")
}

#[tokio::test]
async fn reads() {
    let Some(app) = App::boot().await else { return };
    cleanup(&app).await;
    let total = app.count("SELECT count(*) FROM public.persons").await;

    // GET /v1/persons?all=1 returns every person in one response, birth_year/id ordered
    let r = app.get("/v1/persons?all=1", "member").await;
    assert_eq!(r.status, 200);
    let expected = app.rows("SELECT id::text AS id FROM public.persons ORDER BY birth_year ASC NULLS LAST, id ASC").await;
    assert_eq!(pluck(&r.body["persons"], "id"), pluck(&Value::Array(expected), "id"));
    assert_eq!(r.body["persons"].as_array().map(Vec::len), Some(total as usize));

    // GET /v1/persons?page= paginates with total (members list semantics)
    let r = app.get("/v1/persons?page=1&pageSize=3&sort=birth_asc", "member").await;
    assert_eq!(r.status, 200);
    assert_matches(&r.body, json!({ "total": total, "page": 1, "pageSize": 3 }));
    assert_eq!(pluck(&r.body["persons"], "id"), [TO, BA, THIEP]);
    let p3 = app.get("/v1/persons?page=3&pageSize=3&sort=birth_asc", "member").await;
    assert_eq!(pluck(&p3.body["persons"], "id"), [CHAU]); // null birth_year last
    let def = app.get("/v1/persons", "member").await;
    assert_eq!((def.body["pageSize"].as_i64(), def.body["page"].as_i64()), (Some(24), Some(1)));

    // list filters / search / generation / branch
    for (qs, expected) in [
        ("filter=in_law_female", vec![BA, DAU]),
        ("filter=deceased", vec![TO, BA, THIEP]),
        ("q=pham%20van", vec![TO, THIEP]),
        ("q=Ph%E1%BA%A1m%201930", vec![THIEP]),
        ("generation=3", vec![ANH, DAU]),
        ("branch=chi%20nh%E1%BA%A5t", vec![THIEP, ANH]),
    ] {
        let ids = sorted(pluck(&app.get(&format!("/v1/persons?{qs}"), "member").await.body["persons"], "id"));
        assert_eq!(ids, sorted(expected.iter().map(|s| s.to_string()).collect()), "{qs}");
    }
    let r = app.get("/v1/persons?q=pham&sort=name_desc", "member").await;
    let names = pluck(&r.body["persons"], "full_name");
    assert_eq!(r.body["total"].as_i64(), Some(names.len() as i64));
    let expected = app.rows("SELECT full_name FROM public.persons WHERE name_search ILIKE '%pham%' ORDER BY full_name DESC, id ASC").await;
    assert_eq!(names, pluck(&Value::Array(expected), "full_name"));

    // GET /v1/persons/search equals the db:search-parity fast-path SQL
    for (q, encoded) in
        [("pham", "pham"), ("Phạm Văn", "Ph%E1%BA%A1m%20V%C4%83n"), ("hoa 1933", "hoa%201933"), ("thi", "thi"), ("zzz", "zzz"), ("đức", "%C4%91%E1%BB%A9c")]
    {
        let r = app.get(&format!("/v1/persons/search?q={encoded}"), "member").await;
        assert_eq!(r.status, 200);
        assert_eq!(r.body["ok"], true);
        assert!(r.body["traceId"].is_string());
        assert_eq!(pluck(&r.body["persons"], "id"), fast_path(&app.db, q, 60).await, "{q}");
    }
    let empty = app.get("/v1/persons/search?limit=3", "member").await;
    assert_eq!(pluck(&empty.body["persons"], "id"), [TO, BA, THIEP]);

    // lookup: name ILIKE (limit 5, excluding self) or 10 most recent
    let r = app.get(&format!("/v1/persons/lookup?q=Ph%E1%BA%A1m&exclude={TO}"), "member").await;
    assert_eq!(r.status, 200);
    let found = r.body["persons"].as_array().expect("persons");
    assert!(found.len() <= 5);
    assert!(!pluck(&r.body["persons"], "id").iter().any(|i| i == TO));
    assert_eq!(keys(&found[0]), ["birth_day", "birth_month", "birth_year", "full_name", "gender", "id"]);
    let recent = app.get("/v1/persons/lookup", "member").await;
    assert_eq!(recent.body["persons"].as_array().map(Vec::len), Some(total.min(10) as usize));

    // GET /v1/persons/:id and /private (editor+admin only)
    let r = app.get(&format!("/v1/persons/{ANH}"), "member").await;
    assert_eq!(r.status, 200);
    assert_matches(&r.body, json!({ "id": ANH, "full_name": "Phạm Đức Anh", "gender": "male", "generation": 3 }));
    assert!(r.body.get("phone_number").is_none());
    let private = app.get(&format!("/v1/persons/{ANH}/private"), "editor").await;
    assert_matches(&private.body, json!({ "person_id": ANH, "occupation": "Kỹ sư", "current_residence": "Hà Nội" }));
    assert_eq!(app.get(&format!("/v1/persons/{TO}/private"), "editor").await.body, json!({}));
    assert_eq!(app.get(&format!("/v1/persons/{ANH}/private"), "member").await.status, 403);
    let missing = app.get(&format!("/v1/persons/{NOBODY}"), "member").await;
    assert_eq!((missing.status, missing.body["error"].as_str()), (404, Some("Không tìm thấy thành viên.")));
    assert_eq!(app.get("/v1/persons/nope", "member").await.status, 400);

    // GET /v1/persons/:id/relationships is enriched like RelationshipManager (incl. in-laws)
    let r = app.get(&format!("/v1/persons/{THIEP}/relationships"), "member").await;
    assert_eq!(r.status, 200);
    let rels = r.body["relationships"].as_array().expect("relationships");
    let by_direction = |d: &str| rels.iter().find(|x| x["direction"] == d).unwrap_or_else(|| panic!("no {d} relationship"));
    assert_eq!(by_direction("parent")["targetPerson"]["id"], TO);
    assert_eq!(by_direction("child")["targetPerson"]["id"], ANH);
    let in_law = by_direction("child_in_law");
    assert_matches(in_law, json!({ "targetPerson": { "id": DAU }, "note": "Con dâu (vợ của Phạm Đức Anh)", "type": "marriage" }));
    assert_eq!(keys(&in_law["targetPerson"]), ["avatar_url", "full_name", "gender", "id"]);

    // GET /v1/relationships and /v1/genealogy/graph return the whole graph
    let rels = app.get("/v1/relationships", "member").await;
    let rel_count = app.count("SELECT count(*) FROM public.relationships").await as usize;
    assert_eq!(rels.body["relationships"].as_array().map(Vec::len), Some(rel_count));
    let full = app.get("/v1/genealogy/graph", "member").await;
    assert_eq!(full.body["persons"].as_array().map(Vec::len), Some(total as usize));
    assert_eq!(full.body["relationships"].as_array().map(Vec::len), Some(rel_count));
    let kin = app.get("/v1/genealogy/graph?view=kinship", "member").await;
    assert_eq!(keys(&kin.body["persons"][0]), ["avatar_url", "birth_order", "birth_year", "full_name", "gender", "generation", "id", "is_in_law"]);
    assert_eq!(keys(&kin.body["relationships"][0]), ["person_a", "person_b", "type"]);
    let by_id = pluck(&app.get("/v1/genealogy/graph?order=id", "member").await.body["persons"], "id");
    assert_eq!(by_id, sorted(by_id.clone()));
    app.cleanup_sessions().await;
}

#[test]
fn featured_roots_constant_matches_the_frontend_route() {
    assert_eq!(FEATURED_ROOT_IDS.len(), 5);
}

/// Runs against the dev copy of the family database (`DATABASE_URL`, read-only) unless
/// `SKIP_PROD_DB_TESTS=1`.
#[tokio::test]
async fn search_fast_path_reproduces_the_search_snapshot() {
    let url = env("DATABASE_URL").filter(|_| env("SKIP_PROD_DB_TESTS").as_deref() != Some("1"));
    let Some(url) = url else {
        eprintln!("skipped: SKIP_PROD_DB_TESTS=1 or DATABASE_URL not set");
        return;
    };
    let snap: Value = serde_json::from_str(include_str!("../../test/fixtures/search-snapshot.json")).expect("snapshot");
    let (pool, connect) = giapha_backend::pool_options(&url).expect("DATABASE_URL");
    let pool = pool.connect_with(connect).await.expect("connect");
    let top_n = snap["topN"].as_i64().unwrap_or(10);
    for query in snap["queries"].as_array().expect("queries") {
        let q = query["q"].as_str().expect("q");
        let ids: Vec<String> = query["ids"].as_array().expect("ids").iter().take(top_n as usize).filter_map(|v| v.as_str().map(str::to_string)).collect();
        let got = fast_path(&pool, q, top_n).await;
        if snap["path"] == "legacy" {
            assert_eq!(sorted(got), sorted(ids), "{q}");
        } else {
            assert_eq!(got, ids, "{q}");
        }
    }
}

#[tokio::test]
async fn writes() {
    let Some(app) = App::boot().await else { return };
    cleanup(&app).await;
    let editor = app.cookie("editor").await;
    let send = |method: &'static str, path: String, body: Option<Value>| {
        let (app, editor) = (&app, &editor);
        async move { app.send(method, &path, editor, body).await }
    };

    // create with private details, update, validation messages, delete
    let c = send(
        "POST",
        "/v1/persons".into(),
        Some(json!({
            "full_name": format!("{TMP} Một"), "gender": "female", "birth_year": 1950, "is_deceased": true, "death_year": 2000,
            "private": { "phone_number": "0911", "occupation": "Giáo viên" },
        })),
    )
    .await;
    assert_eq!(c.status, 201, "{}", c.text);
    assert_matches(&c.body, json!({ "full_name": format!("{TMP} Một"), "gender": "female", "birth_year": 1950, "is_in_law": false }));
    assert!(c.body["name_search"].as_str().expect("name_search").contains("mot"));
    let id = c.body["id"].as_str().expect("id").to_string();
    assert_matches(&send("GET", format!("/v1/persons/{id}/private"), None).await.body, json!({ "occupation": "Giáo viên" }));
    let u = send("PATCH", format!("/v1/persons/{id}"), Some(json!({ "generation": 4, "private": { "occupation": "Hưu trí" } }))).await;
    assert_eq!(u.status, 200);
    assert_eq!(u.body["generation"], 4);
    assert_eq!(send("GET", format!("/v1/persons/{id}/private"), None).await.body["occupation"], "Hưu trí");
    let pv = send("PUT", format!("/v1/persons/{id}/private"), Some(json!({ "current_residence": "Huế" }))).await;
    assert_matches(&pv.body, json!({ "occupation": "Hưu trí", "current_residence": "Huế" }));
    for (body, message) in [
        (json!({ "death_year": 1940 }), "Năm mất phải lớn hơn hoặc bằng năm sinh."),
        (json!({ "birth_month": 2, "birth_day": 30 }), "Ngày sinh không hợp lệ. Vui lòng kiểm tra lại."),
        (json!({ "death_month": 13 }), "Ngày mất không hợp lệ. Vui lòng kiểm tra lại."),
        (json!({ "gender": "x" }), "Giới tính không hợp lệ."),
    ] {
        let r = send("PATCH", format!("/v1/persons/{id}"), Some(body)).await;
        assert_eq!((r.status, r.body["error"].as_str()), (400, Some(message)));
    }
    let no_name = send("POST", "/v1/persons".into(), Some(json!({ "gender": "male" }))).await;
    assert_eq!((no_name.status, no_name.body["error"].as_str()), (400, Some("Vui lòng nhập họ và tên.")));
    assert_eq!(send("POST", "/v1/persons".into(), Some(json!({ "full_name": "x", "gender": "male", "name_search": "x" }))).await.status, 400);
    let other = tmp_person(&app, "Hai", json!({})).await;
    let rel = send("POST", "/v1/relationships".into(), Some(json!({ "person_a": id, "person_b": other, "type": "marriage" }))).await;
    assert_eq!(rel.status, 201);
    let blocked = send("DELETE", format!("/v1/persons/{id}"), None).await;
    assert_eq!(blocked.status, 409);
    assert_eq!(blocked.body["error"], "Không thể xoá. Vui lòng xoá hết các mối quan hệ gia đình của người này trước.");
    assert_eq!(send("DELETE", format!("/v1/relationships/{}", rel.body["id"].as_str().expect("rel id")), None).await.status, 200);
    assert_eq!(send("DELETE", format!("/v1/persons/{id}"), None).await.status, 200);
    assert_eq!(app.count(&format!("SELECT count(*) FROM public.person_details_private WHERE person_id = '{id}'")).await, 0);

    // relationships: duplicate 409, self 400, bad type 400, unknown person 404
    let a = tmp_person(&app, "Ba", json!({})).await;
    let b = tmp_person(&app, "Bốn", json!({})).await;
    let body = |person_b: &str, kind: &str| Some(json!({ "person_a": a, "person_b": person_b, "type": kind, "note": "n" }));
    assert_eq!(send("POST", "/v1/relationships".into(), body(&b, "biological_child")).await.status, 201);
    let dup = send("POST", "/v1/relationships".into(), body(&b, "biological_child")).await;
    assert_eq!((dup.status, dup.body["error"].as_str()), (409, Some("Mối quan hệ này đã tồn tại.")));
    assert_eq!(send("POST", "/v1/relationships".into(), body(&a, "biological_child")).await.status, 400);
    assert_eq!(send("POST", "/v1/relationships".into(), body(&b, "friend")).await.body["error"], "Loại quan hệ không hợp lệ.");
    assert_eq!(send("POST", "/v1/relationships".into(), body(NOBODY, "biological_child")).await.status, 404);

    // PATCH /v1/persons/bulk applies LineageManager updates atomically
    let a = tmp_person(&app, "Năm", json!({})).await;
    let b = tmp_person(&app, "Sáu", json!({})).await;
    let r = send(
        "PATCH",
        "/v1/persons/bulk".into(),
        Some(json!({ "updates": [{ "id": a, "generation": 5, "birth_order": 1 }, { "id": b, "generation": 5, "birth_order": 2 }] })),
    )
    .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body, json!({ "updated": 2 }));
    assert_eq!(person(&app, &b).await["birth_order"], 2);
    let missing = send(
        "PATCH",
        "/v1/persons/bulk".into(),
        Some(json!({ "updates": [{ "id": a, "generation": 9, "birth_order": 9 }, { "id": NOBODY, "generation": 1, "birth_order": 1 }] })),
    )
    .await;
    assert_eq!(missing.status, 404);
    assert_eq!(person(&app, &a).await["generation"], 5); // rolled back

    // children + spouse quick-add and sync-family (RelationshipManager / SyncFamilyButton)
    let parent = tmp_person(&app, "Cha", json!({ "generation": 3, "branch": "Phái Ba" })).await;
    let sp = send("POST", format!("/v1/persons/{parent}/spouse"), Some(json!({ "full_name": format!("{TMP} Mẹ"), "birth_year": "1960" }))).await;
    assert_eq!(sp.status, 201, "{}", sp.text);
    assert_matches(&sp.body["person"], json!({ "gender": "female", "birth_year": 1960 }));
    assert_matches(&sp.body["relationship"], json!({ "person_a": parent, "type": "marriage" }));
    let spouse_id = sp.body["person"]["id"].as_str().expect("spouse id").to_string();
    let ch = send(
        "POST",
        format!("/v1/persons/{parent}/children"),
        Some(json!({
            "spouseId": spouse_id,
            "children": [
                { "name": format!("{TMP} Con1"), "gender": "male", "birthYear": "1985" },
                { "name": "  ", "gender": "male" },
                { "name": format!("{TMP} Con2"), "gender": "female" },
                { "name": format!("{TMP} Con3"), "gender": "male" },
            ],
        })),
    )
    .await;
    assert_eq!(ch.status, 201, "{}", ch.text);
    assert_eq!(ch.body["created"], 3);
    let kids = ch.body["persons"].as_array().expect("persons");
    let summary: Vec<Value> = kids.iter().map(|k| json!([k["generation"], k["birth_order"], k["branch"]])).collect();
    assert_eq!(Value::Array(summary), json!([[4, 1, "Phái Ba"], [4, 1, "Phái Ba"], [4, 2, "Phái Ba"]]));
    let kid0 = kids[0]["id"].as_str().expect("kid id").to_string();
    assert_eq!(app.count(&format!("SELECT count(*) FROM public.relationships WHERE person_b = '{kid0}'")).await, 2);
    let none = send("POST", format!("/v1/persons/{parent}/children"), Some(json!({ "children": [{ "name": "", "gender": "male" }] }))).await;
    assert_eq!(none.body["error"], "Vui lòng nhập ít nhất tên của 1 người con.");
    app.exec(&format!("UPDATE public.persons SET generation = 6, branch = 'Phái Nhì - Chi Ba' WHERE id = '{parent}'")).await;
    let sync = send("POST", format!("/v1/persons/{parent}/sync-family"), None).await;
    assert_eq!(sync.status, 200);
    assert_eq!(sync.body, json!({ "updated": 4, "spouses": 1, "children": 3 }));
    let spouse = person(&app, &spouse_id).await;
    assert_eq!((spouse["generation"].as_i64(), spouse["branch"].as_str()), (Some(6), Some("Phái Nhì - Chi Ba")));
    let k0 = person(&app, &kid0).await;
    assert_eq!((k0["generation"].as_i64(), k0["branch"].as_str()), (Some(7), Some("Phái Nhì - Chi Ba")));

    cleanup(&app).await;
    app.cleanup_sessions().await;
}

#[tokio::test]
async fn every_person_and_relationship_write_route_notifies_the_ai_reload() {
    let Some(app) = App::boot_spy().await else { return };
    cleanup(&app).await;
    let editor = app.cookie("editor").await;
    let module = |r: &Route| (r.path.starts_with("/persons") && !r.path.ends_with("/avatar")) || r.path.starts_with("/relationships");
    let writes: Vec<Route> = routes().into_iter().filter(|r| module(r) && r.method != "GET").collect();
    let silent: Vec<String> = writes.iter().filter(|r| !r.notifies).map(Route::label).collect();
    assert_eq!(silent, Vec::<String>::new());
    assert_eq!(writes.len(), 10);

    let mut silent = Vec::new();
    for (n, route) in writes.iter().enumerate() {
        let id = tmp_person(&app, &format!("Reload {n}"), json!({})).await;
        let other = tmp_person(&app, &format!("Reload other {n}"), json!({})).await;
        let label = route.label();
        let body = match label.as_str() {
            "POST /persons" => Some(json!({ "full_name": format!("{TMP} Reload new"), "gender": "male" })),
            "PATCH /persons/bulk" => Some(json!({ "updates": [{ "id": id, "generation": 1, "birth_order": 1 }] })),
            "PATCH /persons/:id" => Some(json!({ "note": "x" })),
            "PUT /persons/:id/private" => Some(json!({ "occupation": "x" })),
            "POST /persons/:id/children" => Some(json!({ "children": [{ "name": format!("{TMP} Reload kid"), "gender": "male" }] })),
            "POST /persons/:id/spouse" => Some(json!({ "full_name": format!("{TMP} Reload spouse") })),
            "POST /relationships" => Some(json!({ "person_a": id, "person_b": other, "type": "marriage" })),
            _ => None,
        };
        let mut path = route.path.replace(":id", &id);
        if label == "DELETE /relationships/:id" {
            let rel =
                app.scalar(&format!("INSERT INTO public.relationships (person_a, person_b, type) VALUES ('{id}', '{other}', 'marriage') RETURNING id")).await;
            path = format!("/relationships/{}", rel.as_str().expect("relationship id"));
        }
        app.take_reloads().await; // the two helper creates above
        let r = app.send(route.method, &format!("/v1{path}"), &editor, body).await;
        assert!(r.status < 300, "{label} -> {} {}", r.status, r.text);
        if app.take_reloads().await == 0 {
            silent.push(label);
        }
    }
    assert_eq!(silent, Vec::<String>::new());
    cleanup(&app).await;
    app.cleanup_sessions().await;
}
