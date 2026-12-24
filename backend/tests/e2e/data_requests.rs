//! additional_data_requests (port of `test/data-requests.e2e-spec.ts`): member create/read-own
//! (foreign -> 404), editor/admin approve/reject, approval applied in ONE transaction (rollback
//! on a failing step), AI reload on approve only. Telegram/SMS are unconfigured -> skipped.

use serde_json::{Value, json};

use crate::support::{ADMIN, App, EDITOR, MEMBER, assert_matches, pluck};

const PERSON: &str = "10000000-0000-4000-8000-000000000005"; // has person_details_private
const NEW_CHILD_NAME: &str = "E2E Con Mới (data-request)";
const TELEGRAM_WARNING: &str = "Telegram chưa được cấu hình. Hãy thiết lập TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID.";

async fn cleanup(app: &App) {
    app.exec(&format!("DELETE FROM public.additional_data_requests WHERE person_id = '{PERSON}'")).await;
    app.exec(&format!("DELETE FROM public.persons WHERE full_name = '{NEW_CHILD_NAME}'")).await;
}

async fn one(app: &App, sql: &str) -> Value {
    app.rows(sql).await.into_iter().next().unwrap_or(Value::Null)
}

async fn request_row(app: &App, id: &str) -> Value {
    one(app, &format!("SELECT * FROM public.additional_data_requests WHERE id = '{id}'")).await
}

#[tokio::test]
async fn data_requests() {
    let Some(app) = App::boot_spy().await else { return };
    let (member, editor, admin) = (app.cookie("member").await, app.cookie("editor").await, app.cookie("admin").await);
    cleanup(&app).await;
    let person_sql = format!("SELECT full_name, note, birth_order FROM public.persons WHERE id = '{PERSON}'");
    let private_sql = format!("SELECT occupation, phone_number FROM public.person_details_private WHERE person_id = '{PERSON}'");
    let person_before = one(&app, &person_sql).await;
    let private_before = one(&app, &private_sql).await;
    let submit = |cookie: &str, body: Value| {
        let (app, cookie) = (&app, cookie.to_string());
        async move { app.send("POST", "/v1/data-requests", &cookie, Some(body)).await }
    };

    // validates submissions with the original Vietnamese messages
    assert_eq!(
        submit(&admin, json!({ "personId": PERSON, "personChanges": { "note": "x" } })).await.body,
        json!({ "error": "Quản trị viên hãy cập nhật trực tiếp, không gửi yêu cầu." })
    );
    assert_eq!(submit(&member, json!({})).await.body, json!({ "error": "Thiếu personId." }));
    let missing = submit(&member, json!({ "personId": "10000000-0000-4000-8000-0000000000ff", "personChanges": { "note": "x" } })).await;
    assert_eq!(missing.status, 404);
    assert_eq!(missing.body, json!({ "error": "Không tìm thấy thành viên được chọn." }));
    let noop = submit(&member, json!({ "personId": PERSON, "personChanges": { "full_name": person_before["full_name"] } })).await;
    assert_eq!(noop.status, 400);
    assert_eq!(noop.body, json!({ "error": "Không có thay đổi hợp lệ để gửi." }));
    assert_eq!(submit("", json!({ "personId": PERSON })).await.status, 401);

    // member submits; payload/before_snapshot normalised; telegram skipped -> warning
    let r = submit(
        &member,
        json!({
            "personId": PERSON,
            "personChanges": { "note": "  Ghi chú E2E  ", "birth_order": "2", "full_name": person_before["full_name"], "bogus": 1 },
            "privateChanges": { "occupation": "Bác sĩ" },
            "relationshipAdditions": [{ "direction": "child", "targetNewPerson": { "fullName": NEW_CHILD_NAME, "gender": "male", "birthYear": "1990" } }],
            "submitterNote": "nhờ duyệt",
        }),
    )
    .await;
    assert_eq!(r.status, 201, "{}", r.text);
    let member_request = r.body["requestId"].as_str().expect("requestId").to_string();
    assert_eq!(r.body, json!({ "success": true, "requestId": member_request, "warning": TELEGRAM_WARNING }));
    let row = request_row(&app, &member_request).await;
    assert_matches(&row, json!({ "status": "pending", "submitted_by": MEMBER, "person_id": PERSON }));
    assert_eq!(
        row["request_payload"],
        json!({
            "person_changes": { "note": "Ghi chú E2E", "birth_order": 2 },
            "private_changes": { "occupation": "Bác sĩ" },
            "relationship_additions": [{
                "target_person_id": null,
                "target_person_name": NEW_CHILD_NAME,
                "target_is_new": true,
                "target_new_person": { "full_name": NEW_CHILD_NAME, "gender": "male", "birth_year": 1990, "birth_date_text": null, "note": null, "is_in_law": false },
                "direction": "child",
                "relationship_type": "biological_child",
                "person_a": PERSON,
                "person_b": null,
                "note": null,
            }],
            "submitter_note": "nhờ duyệt",
        })
    );
    assert_eq!(
        row["before_snapshot"],
        json!({
            "person_before": { "note": person_before["note"], "birth_order": person_before["birth_order"] },
            "private_before": { "occupation": private_before["occupation"] },
        })
    );
    let e = submit(&editor, json!({ "personId": PERSON, "personChanges": { "note": "đề xuất của editor" } })).await;
    assert_eq!(e.status, 201);
    let editor_request = e.body["requestId"].as_str().expect("requestId").to_string();
    app.take_reloads().await;

    // members read only their own requests; foreign -> 404
    let mine = app.get("/v1/data-requests", &member).await;
    assert_eq!(mine.status, 200);
    let ids = pluck(&mine.body["requests"], "id");
    assert!(ids.contains(&member_request) && !ids.contains(&editor_request));
    assert!(mine.body["requests"].as_array().expect("requests").iter().all(|x| x["submitted_by"] == MEMBER));
    let own = app.get(&format!("/v1/data-requests/{member_request}"), &member).await;
    assert_eq!(own.status, 200);
    assert_matches(
        &own.body,
        json!({
            "id": member_request,
            "person_name": person_before["full_name"],
            "submitter_name": "Member Fixture",
            "reviewer_name": null,
            "request_payload": { "submitter_note": "nhờ duyệt" },
        }),
    );
    let foreign = app.get(&format!("/v1/data-requests/{editor_request}"), &member).await;
    assert_eq!(foreign.status, 404);
    assert_eq!(foreign.body, json!({ "error": "Không tìm thấy yêu cầu." }));
    let all = pluck(&app.get("/v1/data-requests", &editor).await.body["requests"], "id");
    assert!(all.contains(&member_request) && all.contains(&editor_request));

    // members cannot approve or reject
    assert_eq!(app.send("POST", &format!("/v1/data-requests/{member_request}/approve"), &member, Some(json!({}))).await.status, 403);
    assert_eq!(app.send("POST", &format!("/v1/data-requests/{member_request}/reject"), &member, Some(json!({}))).await.status, 403);

    // approval failing mid-way rolls every write back (request stays pending)
    let payload = json!({
        "person_changes": { "note": "phải rollback" },
        "private_changes": { "occupation": "phải rollback" },
        "relationship_additions": [{
            "target_person_id": "10000000-0000-4000-8000-0000000000ee", // no such person -> FK failure
            "target_person_name": "X",
            "target_is_new": false,
            "target_new_person": null,
            "direction": "child",
            "relationship_type": "biological_child",
            "person_a": PERSON,
            "person_b": "10000000-0000-4000-8000-0000000000ee",
            "note": null,
        }],
        "submitter_note": null,
    });
    let bad = app
        .scalar(&format!(
            "INSERT INTO public.additional_data_requests (person_id, submitted_by, request_payload) VALUES ('{PERSON}', '{MEMBER}', '{payload}'::jsonb) RETURNING id"
        ))
        .await;
    let bad = bad.as_str().expect("id");
    let r = app.send("POST", &format!("/v1/data-requests/{bad}/approve"), &editor, Some(json!({}))).await;
    assert_eq!(r.status, 400, "{}", r.text);
    assert!(r.body["error"].as_str().expect("error").starts_with("Không thể áp dụng đề xuất quan hệ: "));
    assert_eq!(app.take_reloads().await, 0);
    assert_eq!(one(&app, &person_sql).await["note"], person_before["note"]);
    assert_eq!(one(&app, &private_sql).await["occupation"], private_before["occupation"]);
    assert_eq!(request_row(&app, bad).await["status"], "pending");
    app.exec(&format!("DELETE FROM public.additional_data_requests WHERE id = '{bad}'")).await;

    // editor approves: person, private details and new relative written; AI reload notified
    let r = app.send("POST", &format!("/v1/data-requests/{member_request}/approve"), &editor, Some(json!({ "decisionNote": " ok " }))).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert!(r.body["reviewedAt"].is_string());
    assert_eq!(
        r.body,
        json!({ "success": true, "status": "approved", "reviewedAt": r.body["reviewedAt"], "warning": format!("Telegram: {TELEGRAM_WARNING}") })
    );
    assert_eq!(app.take_reloads().await, 1);
    assert_matches(&one(&app, &person_sql).await, json!({ "note": "Ghi chú E2E", "birth_order": 2 }));
    assert_eq!(one(&app, &private_sql).await["occupation"], "Bác sĩ");
    let child =
        one(&app, &format!("SELECT id, gender::text AS gender, birth_year, is_in_law, is_deceased FROM public.persons WHERE full_name = '{NEW_CHILD_NAME}'"))
            .await;
    assert_matches(&child, json!({ "gender": "male", "birth_year": 1990, "is_in_law": false, "is_deceased": false }));
    let linked = app
        .count(&format!(
            "SELECT count(*) FROM public.relationships WHERE type = 'biological_child' AND person_a = '{PERSON}' AND person_b = '{}'",
            child["id"].as_str().expect("child id")
        ))
        .await;
    assert_eq!(linked, 1);
    assert_matches(&request_row(&app, &member_request).await, json!({ "status": "approved", "decision_note": "ok", "reviewed_by": EDITOR }));
    let again = app.send("POST", &format!("/v1/data-requests/{member_request}/approve"), &admin, Some(json!({}))).await;
    assert_eq!(again.status, 409);
    assert_eq!(again.body, json!({ "error": "Chỉ yêu cầu đang chờ duyệt mới có thể phê duyệt." }));

    // admin rejects: status only, no data writes, no AI reload
    let r = app.send("POST", &format!("/v1/data-requests/{editor_request}/reject"), &admin, Some(json!({ "decisionNote": "trùng" }))).await;
    assert_eq!(r.status, 200);
    assert_matches(&r.body, json!({ "success": true, "status": "rejected" }));
    assert_eq!(app.take_reloads().await, 0);
    assert_eq!(one(&app, &person_sql).await["note"], "Ghi chú E2E");
    assert_matches(&request_row(&app, &editor_request).await, json!({ "status": "rejected", "decision_note": "trùng", "reviewed_by": ADMIN }));
    let again = app.send("POST", &format!("/v1/data-requests/{editor_request}/reject"), &editor, Some(json!({}))).await;
    assert_eq!(again.status, 409);
    assert_eq!(again.body, json!({ "error": "Chỉ yêu cầu đang chờ duyệt mới có thể từ chối." }));
    let unknown = app.send("POST", "/v1/data-requests/10000000-0000-4000-8000-0000000000aa/approve", &editor, Some(json!({}))).await;
    assert_eq!(unknown.status, 404);
    assert_eq!(unknown.body, json!({ "error": "Không tìm thấy yêu cầu." }));

    // approval-SMS test is admin only and skipped when unconfigured
    assert_eq!(app.send("POST", "/v1/data-requests/sms-test", &editor, None).await.status, 403);
    let r = app.send("POST", "/v1/data-requests/sms-test", &admin, None).await;
    assert_eq!(r.status, 200);
    assert_eq!(
        r.body,
        json!({ "success": true, "warning": "Chưa cấu hình số điện thoại SMS thử nghiệm. Hãy thiết lập ADDITIONAL_DATA_REQUEST_SMS_TEST_PHONE." })
    );

    // restore the fixture person
    cleanup(&app).await;
    let sql_text = |v: &Value| v.as_str().map(|s| format!("'{}'", s.replace('\'', "''"))).unwrap_or_else(|| "NULL".into());
    app.exec(&format!(
        "UPDATE public.persons SET note = {}, birth_order = {} WHERE id = '{PERSON}'",
        sql_text(&person_before["note"]),
        person_before["birth_order"]
    ))
    .await;
    app.exec(&format!(
        "UPDATE public.person_details_private SET occupation = {}, phone_number = {} WHERE person_id = '{PERSON}'",
        sql_text(&private_before["occupation"]),
        sql_text(&private_before["phone_number"])
    ))
    .await;
    app.cleanup_sessions().await;
}
