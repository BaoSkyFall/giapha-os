//! Anonymous façade (`/v1/public`): published events and the date columns of deceased persons.
//! Privacy: anonymous visitors only see the deceased (death anniversaries). Living members' names
//! and birth dates are personal data and stay behind login.

use serde_json::json;

use crate::db;
use crate::error::ApiResult;
use crate::http::{Reply, Rq};

const PUBLIC_PERSON_COLS: &str = "id, full_name, birth_year, birth_month, birth_day, death_year, death_month, death_day, is_deceased";

async fn deceased_with_events(rq: &Rq, extra_cols: &str) -> ApiResult {
    let db = &rq.st.db;
    let persons = db::all(db::dynamic(format!("SELECT {PUBLIC_PERSON_COLS}{extra_cols} FROM public.persons WHERE is_deceased")), db).await?;
    let custom_events = crate::events::list_events(db, false).await?;
    Ok(Reply::ok(json!({ "persons": persons, "customEvents": custom_events })))
}

pub async fn landing(rq: Rq) -> ApiResult {
    deceased_with_events(&rq, "").await
}

/// Adds avatar_url for the event cards.
pub async fn events(rq: Rq) -> ApiResult {
    deceased_with_events(&rq, ", avatar_url").await
}
