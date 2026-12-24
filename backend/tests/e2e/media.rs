//! Avatar + blog image upload with the fake media driver (port of `test/media.e2e-spec.ts`).
//! The fake driver keeps no call log; its deterministic URLs (`…/v<n>/<public_id>`) show the
//! public id and that every upload overwrote the previous one.

use crate::support::{App, PNG, Res, file_part};

const TMP: &str = "E2E-TMP media";

struct Ctx {
    app: App,
    editor: String,
    member: String,
    id: String,
}

async fn boot() -> Option<Ctx> {
    let app = App::boot().await?;
    cleanup(&app).await;
    let editor = app.cookie("editor").await;
    let member = app.cookie("member").await;
    let id = app.scalar(&format!("INSERT INTO public.persons (full_name, gender) VALUES ('{TMP}', 'male') RETURNING id")).await;
    Some(Ctx { editor, member, id: id.as_str().expect("id").to_string(), app })
}

async fn cleanup(app: &App) {
    app.exec(&format!("DELETE FROM public.persons WHERE full_name LIKE '{TMP}%'")).await;
}

impl Ctx {
    async fn avatar(&self) -> serde_json::Value {
        self.app.scalar(&format!("SELECT avatar_url FROM public.persons WHERE id = '{}'", self.id)).await
    }

    async fn put(&self, cookie: &str, person: &str, filename: &str, content_type: &str) -> Res {
        let form = reqwest::multipart::Form::new().part("file", file_part(PNG.to_vec(), filename, content_type));
        let mut req = self.app.request("PUT", &format!("/v1/persons/{person}/avatar")).multipart(form);
        if !cookie.is_empty() {
            req = req.header("Cookie", cookie);
        }
        Res::of(req.send().await.expect("request")).await
    }

    async fn upload(&self, cookie: &str, folder: Option<&str>, bytes: Vec<u8>, content_type: &str) -> Res {
        let mut form = reqwest::multipart::Form::new();
        if let Some(folder) = folder {
            form = form.text("folder", folder.to_string());
        }
        form = form.part("file", file_part(bytes, "x.png", content_type));
        Res::of(self.app.request("POST", "/v1/media/upload").header("Cookie", cookie).multipart(form).send().await.expect("request")).await
    }

    async fn done(self) {
        cleanup(&self.app).await;
        self.app.cleanup_sessions().await;
    }
}

#[tokio::test]
async fn put_avatar_twice_then_delete() {
    let Some(c) = boot().await else { return };
    let r1 = c.put(&c.editor, &c.id, "a.png", "image/png").await;
    assert_eq!(r1.status, 200, "{}", r1.text);
    let url1 = c.avatar().await;
    assert_eq!(url1, r1.body["avatar_url"]);
    // deterministic public_id: avatars/<personId>
    assert!(url1.as_str().expect("url").ends_with(&format!("/avatars/{}", c.id)));

    let r2 = c.put(&c.editor, &c.id, "a.png", "image/png").await;
    assert_eq!(r2.status, 200);
    assert_eq!(c.avatar().await, r2.body["avatar_url"]);
    assert_ne!(r2.body["avatar_url"], url1);
    assert!(r2.body["avatar_url"].as_str().expect("url").ends_with(&format!("/avatars/{}", c.id)));

    let del = c.app.send("DELETE", &format!("/v1/persons/{}/avatar", c.id), &c.editor, None).await;
    assert_eq!(del.status, 200);
    assert!(c.avatar().await.is_null());
    c.done().await;
}

#[tokio::test]
async fn avatar_routes_member_403_anon_401_unknown_person_404_non_image_400() {
    let Some(c) = boot().await else { return };
    assert_eq!(c.put(&c.member, &c.id, "a", "image/png").await.status, 403);
    assert_eq!(c.put("", &c.id, "a", "image/png").await.status, 401);
    assert_eq!(c.put(&c.editor, "00000000-0000-4000-8000-0000000000ff", "a", "image/png").await.status, 404);
    assert_eq!(c.put(&c.editor, &c.id, "a", "text/plain").await.status, 400);
    assert_eq!(c.app.send("DELETE", &format!("/v1/persons/{}/avatar", c.id), &c.member, None).await.status, 403);
    // nothing was uploaded or destroyed
    assert!(c.avatar().await.is_null());
    c.done().await;
}

#[tokio::test]
async fn media_upload_folder_allow_list_image_only_editor_admin_only() {
    let Some(c) = boot().await else { return };
    let ok = c.upload(&c.editor, Some("blog/covers"), PNG.to_vec(), "image/png").await;
    assert_eq!(ok.status, 200, "{}", ok.text);
    assert!(ok.body["public_id"].as_str().expect("public_id").contains("blog/covers/"));
    assert!(c.upload(&c.editor, None, PNG.to_vec(), "image/png").await.body["public_id"].as_str().expect("public_id").contains("blog/content/"));
    assert_eq!(c.upload(&c.editor, Some("avatars"), PNG.to_vec(), "image/png").await.status, 400);
    assert_eq!(c.upload(&c.editor, Some("../etc"), PNG.to_vec(), "image/png").await.status, 400);
    assert_eq!(c.upload(&c.editor, Some("blog/covers"), PNG.to_vec(), "application/pdf").await.status, 400);
    assert_eq!(c.upload(&c.member, Some("blog/covers"), PNG.to_vec(), "image/png").await.status, 403);
    let big = c.upload(&c.editor, None, vec![0; 10 * 1024 * 1024 + 10], "image/png").await;
    assert_eq!(big.status, 400);
    c.done().await;
}
