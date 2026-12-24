//! Error type carrying the exact JSON body the NestJS backend produced.

use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub body: Value,
    /// Set-Cookie headers sent with the error (cleared auth cookies).
    pub cookies: Vec<String>,
}

pub type ApiResult<T = crate::http::Reply> = Result<T, ApiError>;

impl ApiError {
    /// Legacy `{ error }` shape used by most routes.
    pub fn new(status: u16, error: impl Into<String>) -> Self {
        Self::body(status, json!({ "error": error.into() }))
    }

    pub fn body(status: u16, body: Value) -> Self {
        ApiError { status: StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), body, cookies: vec![] }
    }

    /// NestJS built-in exception shape: `{ message, error, statusCode }`.
    pub fn nest(status: u16, message: Value) -> Self {
        let code = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        Self::body(status, json!({ "message": message, "error": code.canonical_reason().unwrap_or(""), "statusCode": status }))
    }

    /// NestJS exception thrown without arguments, e.g. `new UnauthorizedException()`.
    pub fn nest_bare(status: u16) -> Self {
        let code = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        Self::body(status, json!({ "message": code.canonical_reason().unwrap_or(""), "statusCode": status }))
    }

    pub fn bad_request(error: impl Into<String>) -> Self {
        Self::new(400, error)
    }

    pub fn not_found(error: impl Into<String>) -> Self {
        Self::new(404, error)
    }

    /// Unhandled failure: NestJS answered `{ statusCode: 500, message: "Internal server error" }`.
    pub fn internal(cause: impl std::fmt::Display) -> Self {
        tracing::error!(error = %cause, "unhandled error");
        Self::body(500, json!({ "statusCode": 500, "message": "Internal server error" }))
    }

    pub fn with_cookies(mut self, cookies: Vec<String>) -> Self {
        self.cookies = cookies;
        self
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(e: sqlx::Error) -> Self {
        ApiError::internal(e)
    }
}

/// SQLSTATE of a database error (`23505` unique, `23503` foreign key, ...).
pub fn sqlstate(e: &sqlx::Error) -> Option<String> {
    e.as_database_error().and_then(|d| d.code().map(|c| c.to_string()))
}

pub fn is_unique_violation(e: &sqlx::Error) -> bool {
    sqlstate(e).as_deref() == Some("23505")
}

pub fn is_fk_violation(e: &sqlx::Error) -> bool {
    sqlstate(e).as_deref() == Some("23503")
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut res = (self.status, crate::http::json_body(&self.body)).into_response();
        res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
        for c in self.cookies {
            if let Ok(v) = HeaderValue::from_str(&c) {
                res.headers_mut().append(header::SET_COOKIE, v);
            }
        }
        res
    }
}
