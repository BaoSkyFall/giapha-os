//! Image uploads: blog images (`POST /v1/media/upload`) and the `persons.avatar_url` lifecycle
//! with the deterministic Cloudinary public_id `avatars/<personId>`. `MEDIA_DRIVER=fake`
//! (default) returns deterministic URLs without any network call.

use axum::http::header::CONTENT_TYPE;
use bytes::Bytes;
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::error::{ApiError, ApiResult};
use crate::http::{Reply, Rq};
use crate::users::uuid_param;

const MAX_UPLOAD_BYTES: usize = 10 * 1024 * 1024;
/// The parser's own limit has 1 MB slack so the handler (not the parser) produces the 400 `{ error }`.
const PARSER_FILE_LIMIT: usize = MAX_UPLOAD_BYTES + 1024 * 1024;
const BLOG_FOLDERS: [&str; 2] = ["blog/covers", "blog/content"];
const FILE_FIELD: &str = "file";

struct Image {
    bytes: Bytes,
    mimetype: String,
}

#[derive(Default)]
struct Form {
    file: Option<Image>,
    /// text fields in arrival order
    fields: Vec<(String, String)>,
    multipart: bool,
}

fn bad(message: &str) -> ApiError {
    ApiError::nest(400, json!(message))
}

/// Reads a `multipart/form-data` body the way the upload interceptor did: one file in the
/// `file` field, text fields kept, any other request passed through untouched.
async fn read_form(rq: &Rq) -> Result<Form, ApiError> {
    let content_type = rq.header(CONTENT_TYPE.as_str()).unwrap_or("");
    let is_multipart = content_type.split(';').next().is_some_and(|t| t.trim().to_ascii_lowercase().starts_with("multipart/"));
    let body = rq.raw.lock().ok().and_then(|mut b| b.take());
    let (true, Some(body)) = (is_multipart, body) else { return Ok(Form::default()) };
    // the form parser only knew multipart/form-data; any other multipart type failed the request
    if !content_type.split(';').next().is_some_and(|t| t.trim().eq_ignore_ascii_case("multipart/form-data")) {
        return Err(ApiError::internal(format!("Unsupported content type: {content_type}")));
    }
    let boundary = multer::parse_boundary(content_type).map_err(|_| bad("Multipart: Boundary not found"))?;
    let mut parts = multer::Multipart::new(body.into_data_stream(), boundary);
    let mut form = Form { multipart: true, ..Form::default() };
    loop {
        let mut field = match parts.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(e) => return Err(multipart_error(e)),
        };
        let name = field.name().unwrap_or("").to_string();
        let is_file = field.file_name().is_some() || field.content_type().is_some_and(|m| m.essence_str() == "application/octet-stream");
        if !is_file {
            let text = field.text().await.map_err(multipart_error)?;
            form.fields.push((name, text));
            continue;
        }
        // a file part without a file name is skipped
        if field.file_name().is_none_or(str::is_empty) {
            while field.chunk().await.map_err(multipart_error)?.is_some() {}
            continue;
        }
        if name != FILE_FIELD || form.file.is_some() {
            return Err(bad(&format!("Unexpected file field - {name}")));
        }
        let mimetype = field.content_type().map(|m| m.essence_str().to_ascii_lowercase()).unwrap_or_else(|| "text/plain".into());
        let mut bytes = Vec::new();
        while let Some(chunk) = field.chunk().await.map_err(multipart_error)? {
            if bytes.len() + chunk.len() > PARSER_FILE_LIMIT {
                return Err(ApiError::nest(413, json!("File too large")));
            }
            bytes.extend_from_slice(&chunk);
        }
        form.file = Some(Image { bytes: bytes.into(), mimetype });
    }
    Ok(form)
}

fn multipart_error(e: multer::Error) -> ApiError {
    match e {
        multer::Error::IncompleteStream | multer::Error::IncompleteFieldData { .. } => bad("Multipart: Unexpected end of form"),
        multer::Error::IncompleteHeaders
        | multer::Error::ReadHeaderFailed(_)
        | multer::Error::DecodeHeaderName { .. }
        | multer::Error::DecodeHeaderValue { .. } => bad("Multipart: Malformed part header"),
        other => ApiError::internal(other),
    }
}

fn assert_image(file: Option<Image>) -> Result<Image, ApiError> {
    let file = file.ok_or_else(|| ApiError::bad_request("No file provided"))?;
    if !file.mimetype.starts_with("image/") {
        return Err(ApiError::bad_request("Only image files are allowed"));
    }
    if file.bytes.len() > MAX_UPLOAD_BYTES {
        return Err(ApiError::bad_request("File too large (max 10MB)"));
    }
    Ok(file)
}

// ---------------------------------------------------------------- drivers

#[derive(Default)]
struct UploadOptions<'a> {
    folder: &'a str,
    public_id: Option<&'a str>,
    overwrite: bool,
    invalidate: bool,
}

struct Uploaded {
    url: String,
    public_id: String,
    width: Value,
    height: Value,
}

/// `cloudinary://key:secret@cloud` -> (api key, api secret, cloud name).
pub fn cloudinary_credentials(url: &str) -> Option<(String, String, String)> {
    let rest = url.strip_prefix("cloudinary://")?;
    let (key, rest) = rest.split_once(':')?;
    let (secret, rest) = rest.split_once('@')?;
    let cloud = rest.split(['/', '?', '#']).next()?;
    if key.is_empty() || secret.is_empty() || cloud.is_empty() {
        return None;
    }
    let decode = |s: &str| percent_encoding::percent_decode_str(s).decode_utf8_lossy().into_owned();
    Some((decode(key), decode(secret), cloud.to_string()))
}

/// Cloudinary request signature: sha1 of the sorted `k=v` pairs (`&` escaped) + the API secret.
fn sign(params: &[(&str, String)], secret: &str) -> String {
    let mut pairs: Vec<String> = params.iter().filter(|(_, v)| !v.is_empty()).map(|(k, v)| format!("{k}={v}").replace('&', "%26")).collect();
    pairs.sort();
    hex::encode(Sha1::digest(format!("{}{secret}", pairs.join("&")).as_bytes()))
}

async fn cloudinary_call(rq: &Rq, action: &str, mut params: Vec<(&'static str, String)>, file: Option<Bytes>) -> Result<Value, ApiError> {
    let (key, secret, cloud) =
        rq.st.cfg.cloudinary_url.as_deref().and_then(cloudinary_credentials).ok_or_else(|| ApiError::internal("CLOUDINARY_URL is missing or malformed"))?;
    params.push(("timestamp", chrono::Utc::now().timestamp().to_string()));
    let signature = sign(&params, &secret);
    let mut form = reqwest::multipart::Form::new();
    for (k, v) in params.into_iter().filter(|(_, v)| !v.is_empty()) {
        form = form.text(k, v);
    }
    form = form.text("signature", signature).text("api_key", key);
    if let Some(bytes) = file {
        form = form.part("file", reqwest::multipart::Part::stream(bytes).file_name("file"));
    }
    let url = format!("https://api.cloudinary.com/v1_1/{cloud}/image/{action}");
    let res = rq.st.http.post(url).multipart(form).send().await.map_err(ApiError::internal)?;
    let status = res.status();
    let body: Value = res.json().await.map_err(ApiError::internal)?;
    if let Some(error) = body.get("error") {
        return Err(ApiError::internal(format!("cloudinary {action} failed ({status}): {}", error["message"].as_str().unwrap_or("unknown error"))));
    }
    Ok(body)
}

static FAKE_SEQ: AtomicU64 = AtomicU64::new(0);

async fn upload(rq: &Rq, bytes: Bytes, opts: UploadOptions<'_>) -> Result<Uploaded, ApiError> {
    if !rq.st.cfg.media_driver_cloudinary {
        let next = || FAKE_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
        let public_id = match opts.public_id {
            Some(id) => format!("{}/{id}", opts.folder),
            None => format!("{}/fake-{}", opts.folder, next()),
        };
        return Ok(Uploaded { url: format!("https://fake.media.local/image/upload/v{}/{public_id}", next()), public_id, width: json!(1), height: json!(1) });
    }
    let flag = |on: bool| if on { "1".to_string() } else { String::new() };
    let params = vec![
        ("folder", opts.folder.to_string()),
        ("public_id", opts.public_id.unwrap_or("").to_string()),
        ("overwrite", flag(opts.overwrite)),
        ("invalidate", flag(opts.invalidate)),
        ("transformation", "f_auto,q_auto".to_string()),
    ];
    let r = cloudinary_call(rq, "upload", params, Some(bytes)).await?;
    let text = |k: &str| r[k].as_str().unwrap_or_default().to_string();
    if text("secure_url").is_empty() {
        return Err(ApiError::internal("Upload failed"));
    }
    Ok(Uploaded { url: text("secure_url"), public_id: text("public_id"), width: r["width"].clone(), height: r["height"].clone() })
}

async fn destroy(rq: &Rq, public_id: &str) -> Result<(), ApiError> {
    if rq.st.cfg.media_driver_cloudinary {
        cloudinary_call(rq, "destroy", vec![("public_id", public_id.to_string()), ("invalidate", "true".to_string())], None).await?;
    }
    Ok(())
}

// ---------------------------------------------------------------- routes

/// Blog image upload: editor/admin.
pub async fn upload_image(rq: Rq) -> ApiResult {
    let form = read_form(&rq).await?;
    let folders: Vec<&str> = if form.multipart {
        form.fields.iter().filter(|(k, _)| k == "folder").map(|(_, v)| v.as_str()).collect()
    } else {
        rq.body.as_ref().and_then(|b| b["folder"].as_str()).into_iter().collect()
    };
    let img = assert_image(form.file)?;
    let target = match folders.as_slice() {
        [] | [""] => "blog/content",
        [one] => one,
        _ => return Err(ApiError::bad_request("Invalid folder")),
    };
    if !BLOG_FOLDERS.contains(&target) {
        return Err(ApiError::bad_request("Invalid folder"));
    }
    let r = upload(&rq, img.bytes, UploadOptions { folder: target, ..UploadOptions::default() }).await?;
    Ok(Reply::ok(json!({ "url": r.url, "public_id": r.public_id, "width": r.width, "height": r.height })))
}

async fn require_person(rq: &Rq, id: uuid::Uuid) -> Result<(), ApiError> {
    let found: Option<uuid::Uuid> = sqlx::query_scalar("SELECT id FROM public.persons WHERE id = $1").bind(id).fetch_optional(&rq.st.db).await?;
    found.map(|_| ()).ok_or_else(|| ApiError::not_found("Không tìm thấy thành viên."))
}

async fn set_avatar_url(rq: &Rq, id: uuid::Uuid, url: Option<&str>) -> Result<(), ApiError> {
    sqlx::query("UPDATE public.persons SET avatar_url = $2 WHERE id = $1").bind(id).bind(url).execute(&rq.st.db).await?;
    Ok(())
}

/// Deterministic public_id avatars/<id>: re-uploads overwrite and the CDN cache is invalidated.
pub async fn set_avatar(rq: Rq) -> ApiResult {
    let form = read_form(&rq).await?;
    let id = uuid_param(&rq, "id")?;
    let img = assert_image(form.file)?;
    require_person(&rq, id).await?;
    let public_id = rq.param("id").to_string();
    let r = upload(&rq, img.bytes, UploadOptions { folder: "avatars", public_id: Some(&public_id), overwrite: true, invalidate: true }).await?;
    set_avatar_url(&rq, id, Some(&r.url)).await?;
    Ok(Reply::ok(json!({ "avatar_url": r.url, "public_id": r.public_id })))
}

pub async fn remove_avatar(rq: Rq) -> ApiResult {
    let id = uuid_param(&rq, "id")?;
    require_person(&rq, id).await?;
    destroy(&rq, &format!("avatars/{}", rq.param("id"))).await?;
    set_avatar_url(&rq, id, None).await?;
    Ok(Reply::ok(json!({ "success": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signatures_match_the_cloudinary_sdk() {
        let upload = [
            ("folder", "avatars".to_string()),
            ("public_id", "abc".to_string()),
            ("overwrite", "1".to_string()),
            ("invalidate", "1".to_string()),
            ("transformation", "f_auto,q_auto".to_string()),
            ("timestamp", "123".to_string()),
        ];
        assert_eq!(sign(&upload, "s"), "38392f6a295e23e6ebe54ce736d8385a5c9e2283");
        let destroy = [("public_id", "avatars/abc".to_string()), ("invalidate", "true".to_string()), ("timestamp", "123".to_string())];
        assert_eq!(sign(&destroy, "s"), "4e2e482f2bb8506051cc21e8861f87df288be397");
    }

    #[test]
    fn cloudinary_url_is_parsed() {
        assert_eq!(cloudinary_credentials("cloudinary://k%40y:s3cret@my-cloud?x=1"), Some(("k@y".into(), "s3cret".into(), "my-cloud".into())));
        assert_eq!(cloudinary_credentials("cloudinary://key@cloud"), None);
        assert_eq!(cloudinary_credentials("https://example.com"), None);
    }

    #[test]
    fn image_checks_run_in_order() {
        let err = |f: Option<Image>| assert_image(f).err().map(|e| e.body["error"].clone());
        assert_eq!(err(None), Some(json!("No file provided")));
        assert_eq!(err(Some(Image { bytes: Bytes::new(), mimetype: "text/plain".into() })), Some(json!("Only image files are allowed")));
        let big = Image { bytes: vec![0u8; MAX_UPLOAD_BYTES + 1].into(), mimetype: "image/png".into() };
        assert_eq!(err(Some(big)), Some(json!("File too large (max 10MB)")));
        assert!(assert_image(Some(Image { bytes: Bytes::from_static(b"x"), mimetype: "image/png".into() })).is_ok());
    }
}
