//! Dashboard stats (port of `test/stats.e2e-spec.ts`): the SQL aggregates must equal what
//! `frontend/components/FamilyStats.tsx` computed client-side from the full lists.

use std::collections::{BTreeMap, HashSet};

use serde_json::{Value, json};

use crate::support::App;

/// Reference: the useMemo body of frontend/components/FamilyStats.tsx.
fn family_stats(persons: &[Value], relationships: &[Value]) -> Value {
    let count = |f: &dyn Fn(&Value) -> bool| persons.iter().filter(|p| f(p)).count();
    let married_ids: HashSet<&str> = relationships
        .iter()
        .filter(|r| r["type"] == "marriage")
        .flat_map(|r| [r["person_a"].as_str().unwrap_or(""), r["person_b"].as_str().unwrap_or("")])
        .collect();
    let married = count(&|p| married_ids.contains(p["id"].as_str().unwrap_or("-")));
    let mut generations: BTreeMap<i64, i64> = BTreeMap::new();
    for g in persons.iter().filter_map(|p| p["generation"].as_i64()) {
        *generations.entry(g).or_default() += 1;
    }
    json!({
        "total": persons.len(),
        "male": count(&|p| p["gender"] == "male"),
        "female": count(&|p| p["gender"] == "female"),
        "daughtersInLaw": count(&|p| p["is_in_law"] == true && p["gender"] == "female"),
        "sonsInLaw": count(&|p| p["is_in_law"] == true && p["gender"] == "male"),
        "deceased": count(&|p| p["is_deceased"] == true),
        "firstBorn": count(&|p| p["birth_order"] == 1),
        "married": married,
        "unmarried": persons.len() - married,
        "generationBreakdown": generations.iter().map(|(generation, count)| json!({ "gen": generation, "count": count })).collect::<Vec<_>>(),
    })
}

#[tokio::test]
async fn family_stats_equal_the_frontend_reference_for_every_signed_in_role() {
    let Some(app) = App::boot().await else { return };
    let persons = app.rows("SELECT id, gender::text AS gender, is_in_law, is_deceased, birth_order, generation FROM public.persons").await;
    let relationships = app.rows("SELECT type::text AS type, person_a, person_b FROM public.relationships").await;
    let expected = family_stats(&persons, &relationships);
    assert!(expected["total"].as_i64() > Some(0));
    assert!(expected["married"].as_i64() > Some(0));
    for who in ["member", "editor", "admin"] {
        let r = app.get("/v1/stats/family", who).await;
        assert_eq!(r.status, 200);
        assert_eq!(r.body, expected, "as {who}");
    }
    assert_eq!(app.get("/v1/stats/family", "").await.status, 401);
    app.cleanup_sessions().await;
}
