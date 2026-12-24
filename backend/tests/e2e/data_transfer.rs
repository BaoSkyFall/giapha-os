//! Data transfer (port of `test/data-transfer.e2e-spec.ts`): admin-only export (JSON / CSV zip /
//! GEDCOM, optional subtree root), transactional import with rollback on a bad row, JSON
//! round-trip. Import replaces persons + relationships (cascading person_details_private and
//! additional_data_requests), so the suite snapshots those tables and restores them afterwards.

use std::collections::BTreeMap;
use std::io::Read;

use serde_json::{Value, json};

use crate::support::{App, assert_matches, keys, pluck, text};

const TABLES: [&str; 4] = ["persons", "relationships", "person_details_private", "additional_data_requests"];

fn p(n: u8) -> String {
    format!("10000000-0000-4000-8000-00000000000{n}")
}

/// Entries of a zip archive (deflated, no data descriptors).
fn unzip(buf: &[u8]) -> BTreeMap<String, String> {
    let u32_at = |at: usize| u32::from_le_bytes(buf[at..at + 4].try_into().expect("u32")) as usize;
    let u16_at = |at: usize| u16::from_le_bytes(buf[at..at + 2].try_into().expect("u16")) as usize;
    let mut out = BTreeMap::new();
    let mut at = 0;
    while at + 30 <= buf.len() && u32_at(at) == 0x0403_4b50 {
        let (compressed, name_len) = (u32_at(at + 18), u16_at(at + 26));
        let name = String::from_utf8(buf[at + 30..at + 30 + name_len].to_vec()).expect("entry name");
        let start = at + 30 + name_len;
        let mut content = String::new();
        flate2::read::DeflateDecoder::new(&buf[start..start + compressed]).read_to_string(&mut content).expect("inflate");
        out.insert(name, content);
        at = start + compressed;
    }
    out
}

fn rel_key(r: &Value) -> String {
    format!("{}|{}|{}|{}", text(&r["type"]), text(&r["person_a"]), text(&r["person_b"]), r["note"].as_str().unwrap_or(""))
}

fn rel_keys(v: &Value) -> Vec<String> {
    let mut keys: Vec<String> = v.as_array().expect("relationships").iter().map(rel_key).collect();
    keys.sort();
    keys
}

async fn counts(app: &App) -> [i64; 3] {
    [
        app.count("SELECT count(*) FROM public.persons").await,
        app.count("SELECT count(*) FROM public.relationships").await,
        app.count("SELECT count(*) FROM public.person_details_private").await,
    ]
}

#[tokio::test]
async fn data_transfer() {
    let Some(app) = App::boot_spy().await else { return };
    let admin = app.cookie("admin").await;
    let [persons, relationships, privates] = counts(&app).await;
    let export = |query: &str| {
        let (app, admin, path) = (&app, &admin, format!("/v1/data-transfer/export{query}"));
        async move { app.get(&path, admin).await }
    };
    let import = |body: Value| {
        let (app, admin) = (&app, &admin);
        async move { app.send("POST", "/v1/data-transfer/import", admin, Some(body)).await }
    };

    // export/import are admin only
    for who in ["member", "editor"] {
        assert_eq!(app.get("/v1/data-transfer/export", who).await.status, 403);
        assert_eq!(app.send("POST", "/v1/data-transfer/import", who, Some(json!({ "persons": [], "relationships": [] }))).await.status, 403);
    }
    assert_eq!(app.get("/v1/data-transfer/export", "").await.status, 401);

    // JSON export: BackupPayload v2 with every person and relationship
    let r = export("").await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body["version"], 2);
    assert!(r.body["timestamp"].is_string());
    assert_eq!(r.body["persons"].as_array().map(Vec::len), Some(persons as usize));
    assert_eq!(r.body["relationships"].as_array().map(Vec::len), Some(relationships as usize));
    let mut person_keys = vec![
        "id",
        "full_name",
        "gender",
        "birth_year",
        "birth_month",
        "birth_day",
        "death_year",
        "death_month",
        "death_day",
        "is_deceased",
        "is_in_law",
        "birth_order",
        "generation",
        "other_names",
        "avatar_url",
        "note",
        "branch",
        "birth_date_text",
        "death_date_text",
        "created_at",
        "updated_at",
    ];
    person_keys.sort();
    assert_eq!(keys(&r.body["persons"][0]), person_keys);
    assert_eq!(keys(&r.body["relationships"][0]), ["created_at", "id", "note", "person_a", "person_b", "type", "updated_at"]);

    // subtree export: descendants (biological + adopted) plus spouses
    let r = export(&format!("?root={}", p(3))).await;
    let mut ids = pluck(&r.body["persons"], "id");
    ids.sort();
    assert_eq!(ids, [p(3), p(5), p(6), p(7)]);
    let mut expected =
        vec![format!("adopted_child|{}|{}|", p(5), p(7)), format!("biological_child|{}|{}|", p(3), p(5)), format!("marriage|{}|{}|", p(5), p(6))];
    expected.sort();
    assert_eq!(rel_keys(&r.body["relationships"]), expected);
    // unknown root -> full export (old behaviour)
    let all = export("?root=10000000-0000-4000-8000-0000000000ff").await;
    assert_eq!(all.body["persons"].as_array().map(Vec::len), Some(persons as usize));

    // CSV export is a zip with persons.csv + relationships.csv
    let res = app.request("GET", "/v1/data-transfer/export?format=csv").header("Cookie", &admin).send().await.expect("request");
    assert_eq!(res.status().as_u16(), 200);
    assert_eq!(res.headers()["content-type"], "application/zip");
    let disposition = res.headers()["content-disposition"].to_str().expect("header").to_string();
    assert!(
        regex::Regex::new(r#"^attachment; filename="giapha-export-[0-9]{4}-[0-9]{2}-[0-9]{2}\.zip"$"#).expect("regex").is_match(&disposition),
        "{disposition}"
    );
    let files = unzip(&res.bytes().await.expect("zip body"));
    assert_eq!(files.keys().collect::<Vec<_>>(), ["persons.csv", "relationships.csv"]);
    let lines: Vec<&str> = files["persons.csv"].split("\r\n").collect();
    assert!(lines[0].starts_with("id,full_name,gender,"));
    assert_eq!(lines.len(), persons as usize + 1);
    assert!(files["persons.csv"].contains("Phạm Văn Tổ"));
    assert_eq!(files["relationships.csv"].split("\r\n").count(), relationships as usize + 1);

    // GEDCOM export
    let r = export("?format=gedcom").await;
    assert_eq!(r.status, 200);
    assert!(r.header("content-type").expect("content-type").starts_with("text/plain"));
    assert!(r.text.starts_with("0 HEAD\n1 GEDC\n2 VERS 7.0\n"));
    assert!(r.text.ends_with("0 TRLR\n"));
    assert!(r.text.contains(&format!("0 @I{}@ INDI", p(1).replace('-', ""))));
    assert!(r.text.contains("1 NAME Phạm Văn /Tổ/"));

    // rejects malformed / empty payloads
    let bad = import(json!({ "persons": "x" })).await;
    assert_eq!(bad.status, 400);
    assert_eq!(bad.body, json!({ "error": "Dữ liệu không hợp lệ. Vui lòng kiểm tra lại file JSON." }));
    assert_eq!(
        import(json!({ "persons": [], "relationships": [] })).await.body,
        json!({ "error": "File backup trống — không có thành viên nào để phục hồi." })
    );

    // a bad row rolls the whole import back (nothing deleted, nothing inserted)
    let exported = export("").await.body;
    app.take_reloads().await;
    let mut bad_rel = exported.clone();
    bad_rel["relationships"]
        .as_array_mut()
        .expect("relationships")
        .push(json!({ "type": "marriage", "person_a": p(1), "person_b": "10000000-0000-4000-8000-0000000000ee" }));
    let r1 = import(bad_rel).await;
    assert_eq!(r1.status, 400, "{}", r1.text);
    assert!(r1.body["error"].as_str().expect("error").starts_with("Lỗi khi import relationships (chunk 1): "), "{}", r1.text);
    let mut bad_person = exported.clone();
    bad_person["persons"].as_array_mut().expect("persons").push(json!({ "id": "not-a-uuid", "full_name": "X", "gender": "male" }));
    let r2 = import(bad_person).await;
    assert_eq!(r2.status, 400);
    assert!(r2.body["error"].as_str().expect("error").starts_with("Lỗi khi import persons (chunk 1): "), "{}", r2.text);
    assert_eq!(app.take_reloads().await, 0);
    assert_eq!(counts(&app).await, [persons, relationships, privates]);
    assert!(privates > 0); // cascade did not fire either

    // JSON round-trip: import(export) reproduces the same tree; AI reload notified
    app.snapshot("e2e_snapshot_transfer", &TABLES).await;
    let r = import(exported.clone()).await;
    let again = export("").await.body;
    let reloads = app.take_reloads().await;
    app.restore("e2e_snapshot_transfer", &TABLES).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert_matches(&r.body, json!({ "success": true, "imported": { "persons": persons, "relationships": relationships } }));
    assert_eq!(reloads, 1);
    let strip = |rows: &Value| {
        let mut rows: Vec<Value> = rows.as_array().expect("persons").clone();
        for row in &mut rows {
            let row = row.as_object_mut().expect("person");
            row.shift_remove("created_at");
            row.shift_remove("updated_at");
        }
        rows.sort_by_key(|row| text(&row["id"]));
        rows
    };
    assert_eq!(strip(&again["persons"]), strip(&exported["persons"]));
    assert_eq!(rel_keys(&again["relationships"]), rel_keys(&exported["relationships"]));
    assert_eq!(counts(&app).await, [persons, relationships, privates]);
    app.cleanup_sessions().await;
}
