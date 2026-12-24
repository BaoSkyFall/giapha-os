//! Dashboard aggregates computed in SQL (`/v1/stats`).

use serde_json::json;
use sqlx::Row;

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::http::{Reply, Rq};

pub async fn family(rq: Rq) -> ApiResult {
    let db = &rq.st.db;
    let row = sqlx::query(
        "SELECT count(*)::int                                                AS total,
                count(*) FILTER (WHERE p.gender = 'male')::int               AS male,
                count(*) FILTER (WHERE p.gender = 'female')::int             AS female,
                count(*) FILTER (WHERE p.is_in_law AND p.gender = 'female')::int AS daughters_in_law,
                count(*) FILTER (WHERE p.is_in_law AND p.gender = 'male')::int   AS sons_in_law,
                count(*) FILTER (WHERE p.is_deceased)::int                   AS deceased,
                count(*) FILTER (WHERE p.birth_order = 1)::int               AS first_born,
                count(*) FILTER (WHERE EXISTS (
                  SELECT 1 FROM public.relationships r
                   WHERE r.type = 'marriage' AND (r.person_a = p.id OR r.person_b = p.id)))::int AS married
           FROM public.persons p",
    )
    .fetch_one(db)
    .await?;
    let generations = db::all(
        sqlx::query(
            "SELECT generation AS gen, count(*)::int AS count
               FROM public.persons WHERE generation IS NOT NULL
              GROUP BY generation ORDER BY generation",
        ),
        db,
    )
    .await?;
    let n = |name: &str| row.try_get::<i32, _>(name);
    let (total, married) = (n("total")?, n("married")?);
    Ok(Reply::ok(json!({
        "total": total,
        "male": n("male")?,
        "female": n("female")?,
        "daughtersInLaw": n("daughters_in_law")?,
        "sonsInLaw": n("sons_in_law")?,
        "deceased": n("deceased")?,
        "firstBorn": n("first_born")?,
        "married": married,
        "unmarried": total - married,
        "generationBreakdown": generations,
    })))
}

/// Admin blog dashboard counters.
pub async fn blog(rq: Rq) -> ApiResult {
    let row = db::opt(
        sqlx::query(
            "SELECT count(*)::int AS total,
                    count(*) FILTER (WHERE status = 'published')::int AS published,
                    count(*) FILTER (WHERE status = 'draft')::int AS draft
               FROM public.blog_posts",
        ),
        &rq.st.db,
    )
    .await?;
    Ok(Reply::ok(row.ok_or_else(|| ApiError::internal("blog stats query returned no row"))?))
}
