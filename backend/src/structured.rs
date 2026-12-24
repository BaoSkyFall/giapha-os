//! Structured answer contract v1 (backend mirror of `frontend/lib/ai/structured.ts`) and the
//! sanitising of stored chat `messages` elements. Change the frontend schema first, then copy
//! here and to rag `genealogy/contract.py`.

use serde_json::{Value, json};
use std::sync::LazyLock;

use crate::zod::{self, S};

/// Serialized `structured` above this is dropped (the message text is still stored).
pub const MAX_STRUCTURED_BYTES: usize = 64 * 1024;

const ID_RE: &str = "^[A-Za-z0-9_-]{1,64}$";
const ISO_DATE_RE: &str = "^[0-9]{4}-[0-9]{2}-[0-9]{2}$";

fn id() -> S {
    zod::string().regex(ID_RE)
}
fn str_max(max: usize) -> S {
    zod::string().max(max)
}
fn opt_str(max: usize) -> S {
    zod::string().max(max).nullish()
}
fn int_range(min: f64, max: f64) -> S {
    zod::number().int().gte(min).lte(max)
}
fn opt_int() -> S {
    int_range(-10000.0, 100000.0).nullish()
}
fn iso_date() -> S {
    zod::string().regex(ISO_DATE_RE)
}
fn lunar_day() -> S {
    int_range(1.0, 30.0)
}
fn lunar_month() -> S {
    int_range(1.0, 12.0)
}

pub fn answer_mode() -> S {
    zod::enumeration(&["genealogy", "lunar"])
}

fn person_profile() -> S {
    let death_anniversary_lunar = zod::object(vec![
        ("day", lunar_day()),
        ("month", lunar_month()),
        ("is_leap_month", zod::boolean().optional()),
        ("source", zod::enumeration(&["explicit_lunar", "assumed_lunar"])),
        ("text", str_max(300)),
    ]);
    zod::object(vec![
        ("id", id()),
        ("full_name", str_max(200)),
        ("honorific", opt_str(100)),
        ("gender", opt_str(20)),
        ("generation", opt_int()),
        ("branch", opt_str(100)),
        ("birth_year", opt_int()),
        ("death_year", opt_int()),
        ("birth_display", opt_str(100)),
        ("death_display", opt_str(100)),
        ("father_name", opt_str(200)),
        ("mother_name", opt_str(200)),
        ("is_deceased", zod::boolean().nullish()),
        ("avatar_url", opt_str(2048)),
        ("other_names", opt_str(300)),
        ("than_chu", opt_str(300)),
        ("mo_phan", opt_str(200)),
        ("death_anniversary_lunar", death_anniversary_lunar.nullish()),
        ("descendant_count", int_range(0.0, 1_000_000.0).nullish()),
    ])
}

fn path_node() -> S {
    zod::object(vec![
        ("id", id()),
        ("full_name", str_max(200)),
        ("generation", int_range(-10000.0, 100000.0).nullable()),
        ("branch", zod::string().max(100).nullable()),
        ("honorific", opt_str(100)),
    ])
}

fn relationship() -> S {
    zod::object(vec![
        ("relationship_type", str_max(50)),
        ("a_calls_b", str_max(100)),
        ("b_calls_a", str_max(100)),
        ("description", str_max(2000)),
        ("distance_a", int_range(0.0, 1000.0)),
        ("distance_b", int_range(0.0, 1000.0)),
        ("path", zod::array(id()).max(100)),
        ("path_labels", zod::array(str_max(200)).max(100)),
        ("common_ancestor", person_profile().nullish()),
        ("path_people", zod::array(path_node()).max(100)),
    ])
}

fn candidate() -> S {
    zod::object(vec![
        ("person_id", id()),
        ("display_name", str_max(300)),
        ("honorific", opt_str(100)),
        ("generation", opt_int()),
        ("branch", opt_str(100)),
        ("birth_year", opt_int()),
        ("death_year", opt_int()),
        ("birth_display", opt_str(100)),
        ("death_display", opt_str(100)),
        ("father_name", opt_str(200)),
        ("mother_name", opt_str(200)),
        ("avatar_url", opt_str(2048)),
        ("is_deceased", zod::boolean().nullish()),
    ])
}

fn provenance() -> S {
    zod::object(vec![
        ("source_id", str_max(200)),
        ("source_type", str_max(50)),
        ("title", str_max(300)),
        ("record_id", opt_str(200)),
        ("verified", zod::boolean()),
    ])
}

fn lunar_payload() -> S {
    let conversion = zod::object(vec![
        ("direction", zod::enumeration(&["solar_to_lunar", "lunar_to_solar"])),
        ("solar_date", iso_date()),
        (
            "lunar",
            zod::object(vec![
                ("day", lunar_day()),
                ("month", lunar_month()),
                ("year", int_range(1.0, 9999.0)),
                ("is_leap_month", zod::boolean()),
                ("can_chi_year", opt_str(50)),
            ]),
        ),
        ("weekday", opt_str(30)),
    ]);
    let anniversary = zod::object(vec![
        ("person", path_node()),
        ("lunar_day", lunar_day()),
        ("lunar_month", lunar_month()),
        ("is_leap_month", zod::boolean().optional()),
        ("solar_date_this_year", iso_date()),
        ("days_until", int_range(0.0, 400.0)),
    ]);
    let festival = zod::object(vec![
        ("name", str_max(200)),
        ("lunar_day", lunar_day()),
        ("lunar_month", lunar_month()),
        ("solar_date", iso_date()),
        ("days_until", int_range(0.0, 400.0).nullish()),
    ]);
    zod::object(vec![
        ("kind", zod::enumeration(&["conversion", "anniversaries", "person_anniversary", "festival"])),
        ("conversion", conversion.nullish()),
        ("anniversaries", zod::array(anniversary).max(200).nullish()),
        ("festival", festival.nullish()),
        ("timezone", zod::literal(json!("Asia/Ho_Chi_Minh"))),
    ])
}

static STRUCTURED_PAYLOAD: LazyLock<S> = LazyLock::new(|| {
    let data = zod::object(vec![
        ("primary_person", person_profile().nullish()),
        ("secondary_person", person_profile().nullish()),
        ("related_persons", zod::array(person_profile()).max(100).nullish()),
        ("relationship", relationship().nullish()),
        ("lunar", lunar_payload().nullish()),
    ]);
    let meta = zod::object(vec![
        ("intent", opt_str(100)),
        ("latency_ms", zod::number().gte(0.0).lte(3_600_000.0).nullish()),
        ("engine", zod::enumeration(&["deterministic", "llm"]).nullish()),
    ]);
    zod::object(vec![
        ("schema_version", zod::literal(json!(1))),
        ("mode", answer_mode()),
        ("type", zod::string().regex("^[a-z][a-z0-9_]{0,39}$")),
        ("message", str_max(20000)),
        ("data", data.nullish()),
        ("candidates", zod::array(candidate()).max(20).nullish()),
        ("suggestions", zod::array(str_max(200)).max(6).nullish()),
        ("provenance", zod::array(provenance()).max(10).nullish()),
        ("verification_status", opt_str(50)),
        ("reason_code", opt_str(100)),
        ("is_demo_data", zod::boolean().nullish()),
        ("meta", meta.nullish()),
    ])
});

/// Validated (unknown keys stripped) payload, or `None` when `schema_version !== 1` or invalid.
pub fn parse_structured(x: Option<&Value>) -> Option<Value> {
    let x = x?;
    let version = match x {
        Value::Object(o) => o.get("schema_version"),
        _ => return None,
    };
    if version.and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    STRUCTURED_PAYLOAD.parse(Some(x)).ok().flatten()
}

fn byte_size(x: &Value) -> usize {
    crate::http::json_body(x).len()
}

fn warn_drop(reason: &str, size: usize) {
    tracing::warn!(target: "chat-sessions", "chat-sessions structured_dropped {}", json!({ "reason": reason, "size": size }));
}

/// Coerce one stored `messages` element. Never rejects (legacy upsert compatibility):
/// - non-object elements are returned unchanged;
/// - unknown keys pass through, `timestamp` is optional;
/// - `structured` is kept only on assistant messages that pass the shared schema and the size cap
///   (the parsed, key-stripped payload is stored); otherwise it is removed with a warn log;
/// - an invalid `mode` is removed.
pub fn sanitize_element(el: &Value) -> Value {
    let Value::Object(el) = el else { return el.clone() };
    let mut out = el.clone();
    if out.contains_key("mode") && !answer_mode().is_valid(out.get("mode")) {
        out.shift_remove("mode");
    }
    if let Some(structured) = out.get("structured").cloned() {
        if structured.is_null() {
            out.shift_remove("structured");
        } else if out.get("role").and_then(Value::as_str) != Some("assistant") {
            warn_drop("user_message", byte_size(&structured));
            out.shift_remove("structured");
        } else {
            let size = byte_size(&structured);
            let parsed = if size > MAX_STRUCTURED_BYTES { None } else { parse_structured(Some(&structured)) };
            match parsed {
                Some(v) => out["structured"] = v,
                None => {
                    warn_drop(if size > MAX_STRUCTURED_BYTES { "oversize" } else { "invalid" }, size);
                    out.shift_remove("structured");
                }
            }
        }
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal() -> Value {
        json!({ "schema_version": 1, "mode": "genealogy", "type": "person_profile", "message": "xin chào" })
    }

    const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/test/fixtures/structured");
    const VALID: [&str; 9] = [
        "person",
        "person_public_living",
        "relationship",
        "disambiguation",
        "not_found",
        "lunar_conversion",
        "lunar_anniversaries",
        "answer_llm_fallback",
        "unknown_type",
    ];

    fn load(name: &str) -> Value {
        serde_json::from_slice(&std::fs::read(format!("{FIXTURES}/{name}.json")).unwrap()).unwrap()
    }

    /// The structured contract v1 fixtures shared with the AI service and the frontend.
    #[test]
    fn shared_fixtures_parse_and_round_trip() {
        let mut files: Vec<String> = std::fs::read_dir(FIXTURES).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).collect();
        files.sort();
        let mut expected: Vec<String> = VALID.iter().chain(&["bad_version"]).map(|n| format!("{n}.json")).collect();
        expected.sort();
        assert_eq!(files, expected);
        for name in VALID {
            // nothing of the contract is lost
            assert_eq!(parse_structured(Some(&load(name))), Some(load(name)), "{name}");
        }
        assert_eq!(parse_structured(Some(&load("bad_version"))), None);
        // an unknown type is kept (the client falls back to markdown)
        assert_eq!(parse_structured(Some(&load("unknown_type"))).unwrap()["type"], "future_card");
        // LF-only, so the files stay byte-identical across repos
        for file in files {
            assert!(!std::fs::read(format!("{FIXTURES}/{file}")).unwrap().contains(&b'\r'), "{file}");
        }
    }

    #[test]
    fn hardening_strips_non_contract_keys_and_rejects_bad_payloads() {
        let mut p = load("person");
        p["reasoning_steps"] = json!([{ "step": "x" }]);
        p["data"]["primary_person"]["note"] = json!("<p>secret</p>");
        p["data"]["primary_person"]["phone_number"] = json!("0900000000");
        let out = parse_structured(Some(&p)).unwrap();
        assert!(out.get("reasoning_steps").is_none());
        assert!(out["data"]["primary_person"].get("note").is_none());
        assert!(out["data"]["primary_person"].get("phone_number").is_none());

        let mut long_than_chu = load("person");
        long_than_chu["data"]["primary_person"]["than_chu"] = json!("x".repeat(301));
        let mut bad_id = load("person");
        bad_id["data"]["primary_person"]["id"] = json!("javascript:alert(1)");
        let rejected = [
            json!("hello"),
            Value::Null,
            json!({ "mode": "genealogy", "type": "answer", "message": "x" }),
            json!({ "schema_version": 1, "mode": "chat", "type": "answer", "message": "x" }),
            json!({ "schema_version": 1, "mode": "genealogy", "type": "Bad Type", "message": "x" }),
            json!({ "schema_version": 1, "mode": "genealogy", "type": "answer", "message": "x", "suggestions": vec!["s"; 7] }),
            long_than_chu,
            bad_id,
        ];
        for input in rejected {
            assert_eq!(parse_structured(Some(&input)), None, "{input}");
        }
    }

    #[test]
    fn parse_structured_strips_unknown_keys_and_requires_version_1() {
        let mut v = minimal();
        v["extra"] = json!(true);
        assert_eq!(parse_structured(Some(&v)), Some(minimal()));
        let mut v2 = minimal();
        v2["schema_version"] = json!(2);
        assert_eq!(parse_structured(Some(&v2)), None);
        assert_eq!(parse_structured(Some(&json!([1]))), None);
        assert_eq!(parse_structured(None), None);
    }

    #[test]
    fn parse_structured_rejects_bad_fields() {
        let mut v = minimal();
        v["type"] = json!("Bad Type");
        assert_eq!(parse_structured(Some(&v)), None);
        let mut v = minimal();
        v["suggestions"] = json!(["a", "b", "c", "d", "e", "f", "g"]);
        assert_eq!(parse_structured(Some(&v)), None);
        let mut v = minimal();
        v["data"] = json!({ "primary_person": { "id": "has space", "full_name": "A" } });
        assert_eq!(parse_structured(Some(&v)), None);
        let mut v = minimal();
        v["data"] = json!({ "lunar": { "kind": "festival", "timezone": "UTC" } });
        assert_eq!(parse_structured(Some(&v)), None);
    }

    #[test]
    fn sanitize_keeps_unknown_keys_and_drops_bad_mode_and_structured() {
        assert_eq!(sanitize_element(&json!("text")), json!("text"));
        let el = json!({ "role": "assistant", "content": "c", "mode": "nope", "x": 1, "structured": { "schema_version": 9 } });
        assert_eq!(sanitize_element(&el).to_string(), r#"{"role":"assistant","content":"c","x":1}"#);
        let el = json!({ "role": "user", "content": "c", "mode": "lunar", "structured": minimal() });
        assert_eq!(sanitize_element(&el), json!({ "role": "user", "content": "c", "mode": "lunar" }));
        let el = json!({ "role": "assistant", "structured": null });
        assert_eq!(sanitize_element(&el), json!({ "role": "assistant" }));
    }

    #[test]
    fn sanitize_stores_the_parsed_payload_and_drops_oversize() {
        let mut s = minimal();
        s["junk"] = json!(1);
        let el = json!({ "role": "assistant", "content": "c", "structured": s });
        assert_eq!(sanitize_element(&el), json!({ "role": "assistant", "content": "c", "structured": minimal() }));
        let mut big = minimal();
        big["junk"] = json!("x".repeat(MAX_STRUCTURED_BYTES));
        let el = json!({ "role": "assistant", "content": "c", "structured": big });
        assert_eq!(sanitize_element(&el), json!({ "role": "assistant", "content": "c" }));
    }
}
