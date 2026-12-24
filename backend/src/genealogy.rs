//! Whole family graph for the tree/mindmap, lineage, kinship and stats pages: two queries, no paging.

use serde_json::json;

use crate::db::{self, PERSON_COLS, RELATIONSHIP_COLS};
use crate::error::ApiResult;
use crate::http::{Reply, Rq};

const KINSHIP_PERSON_COLS: &str = "id, full_name, gender, birth_year, birth_order, generation, is_in_law, avatar_url";

/// `{ persons, relationships }`; `view=kinship` -> compact columns, `order=id` -> stats ordering.
pub async fn graph(rq: Rq) -> ApiResult {
    let kinship = rq.q("view") == Some("kinship");
    let order = if rq.q("order") == Some("id") { "id ASC" } else { "birth_year ASC NULLS LAST, id ASC" };
    let (person_cols, relationship_cols) = if kinship { (KINSHIP_PERSON_COLS, "type, person_a, person_b") } else { (PERSON_COLS, RELATIONSHIP_COLS) };
    let db = &rq.st.db;
    let persons = db::all(db::dynamic(format!("SELECT {person_cols} FROM public.persons ORDER BY {order}")), db).await?;
    let relationships = db::all(db::dynamic(format!("SELECT {relationship_cols} FROM public.relationships ORDER BY id ASC")), db).await?;
    Ok(Reply::ok(json!({ "persons": persons, "relationships": relationships })))
}
