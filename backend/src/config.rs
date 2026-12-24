//! Environment configuration: same variable names, defaults and validation rules as the former
//! NestJS `config/env.ts` (zod schema). `.env` in the working directory is loaded without
//! overriding variables that are already set.

use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq)]
pub enum NodeEnv {
    Development,
    Test,
    Production,
}

#[derive(Clone, Debug, PartialEq)]
pub enum OtpGatewayMode {
    Stub,
    Live,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub node_env: NodeEnv,
    pub port: u16,
    pub database_url: String,
    pub frontend_origin: String,

    pub jwt_access_secret: String,
    pub jwt_access_ttl_seconds: i64,
    pub refresh_ttl_days: i64,
    pub refresh_reuse_grace_seconds: i64,
    pub cookie_secure: bool,
    pub chat_grant_secret: String,
    pub chat_grant_ttl_seconds: i64,

    pub otp_code_salt: String,
    pub reset_grant_pepper: Option<String>,

    pub ai_snapshot_service_key: Option<String>,
    pub ai_service_url: String,
    pub ai_admin_api_key: Option<String>,
    pub ai_reload_debounce_ms: u64,
    pub ai_reload_max_wait_ms: u64,
    pub ai_reload_enabled: bool,
    /// `exact` (default): sequential scan; `hnsw`: approximate index search.
    pub ai_vector_search_hnsw: bool,
    /// `None` = no limit (an unparsable value disables the limit, like the `bytes` package did).
    pub ai_documents_body_limit: Option<u64>,

    pub otp_gateway_mode: OtpGatewayMode,
    pub otp_gateway_api_key: Option<String>,
    pub speedsms_access_token: Option<String>,
    pub otp_gateway_request_url: String,
    pub otp_gateway_verify_url: String,
    pub otp_stub_code: String,
    pub cloudinary_url: Option<String>,
    pub media_driver_cloudinary: bool,

    pub edge_shared_secret: Option<String>,
    pub trust_proxy: String,
}

/// `bytes.parse` of the npm `bytes` package: `64mb`, `100kb`, `1024`.
pub fn parse_bytes(raw: &str) -> Option<u64> {
    let s = raw.trim();
    let lower = s.to_ascii_lowercase();
    let (num, mult) = [("kb", 1u64 << 10), ("mb", 1 << 20), ("gb", 1 << 30), ("tb", 1 << 40), ("pb", 1 << 50)]
        .iter()
        .find_map(|(unit, m)| lower.strip_suffix(unit).map(|n| (n.trim_end().to_string(), *m)))
        .or_else(|| lower.strip_suffix('b').map(|n| (n.trim_end().to_string(), 1)))
        .unwrap_or((lower.clone(), 1));
    let n: f64 = num.parse().ok()?;
    if !n.is_finite() || n < 0.0 {
        return None;
    }
    Some((n * mult as f64).floor() as u64)
}

struct Reader<'a> {
    vars: &'a HashMap<String, String>,
    issues: Vec<String>,
}

impl Reader<'_> {
    fn raw(&self, key: &str) -> Option<String> {
        self.vars.get(key).cloned()
    }

    fn issue(&mut self, key: &str, msg: &str) {
        self.issues.push(format!("  - {key}: {msg}"));
    }

    fn opt(&self, key: &str) -> Option<String> {
        self.raw(key)
    }

    fn url(&mut self, key: &str, default: Option<&str>) -> String {
        let v = self.raw(key).or_else(|| default.map(str::to_string));
        match v {
            None => {
                self.issue(key, "Required");
                String::new()
            }
            Some(v) => {
                if reqwest::Url::parse(&v).is_err() {
                    self.issue(key, "Invalid url");
                }
                v
            }
        }
    }

    fn min_len(&mut self, key: &str, min: usize) -> String {
        match self.raw(key) {
            None => {
                self.issue(key, "Required");
                String::new()
            }
            Some(v) => {
                if v.chars().count() < min {
                    self.issue(key, &format!("String must contain at least {min} character(s)"));
                }
                v
            }
        }
    }

    /// `z.coerce.number().int()` with a lower bound (`positive` => min 1, `nonnegative` => min 0).
    fn int(&mut self, key: &str, default: i64, min: i64) -> i64 {
        let Some(raw) = self.raw(key) else { return default };
        let t = raw.trim();
        let n: f64 = if t.is_empty() { 0.0 } else { t.parse().unwrap_or(f64::NAN) };
        if n.is_nan() {
            self.issue(key, "Expected number, received nan");
            return default;
        }
        if n.fract() != 0.0 {
            self.issue(key, "Expected integer, received float");
            return default;
        }
        if n < min as f64 {
            self.issue(key, if min == 1 { "Number must be greater than 0" } else { "Number must be greater than or equal to 0" });
            return default;
        }
        n as i64
    }

    fn one_of(&mut self, key: &str, allowed: &[&str], default: &str) -> String {
        let v = self.raw(key).unwrap_or_else(|| default.to_string());
        if !allowed.contains(&v.as_str()) {
            let expected = allowed.iter().map(|a| format!("'{a}'")).collect::<Vec<_>>().join(" | ");
            self.issue(key, &format!("Invalid enum value. Expected {expected}, received '{v}'"));
        }
        v
    }
}

impl Config {
    /// Loads `.env` (non-overriding) and validates the process environment.
    pub fn from_env() -> Result<Config, String> {
        let _ = dotenvy::dotenv();
        Config::from_map(&std::env::vars().collect())
    }

    pub fn from_map(vars: &HashMap<String, String>) -> Result<Config, String> {
        let mut r = Reader { vars, issues: Vec::new() };

        let node_env = match r.one_of("NODE_ENV", &["development", "test", "production"], "development").as_str() {
            "production" => NodeEnv::Production,
            "test" => NodeEnv::Test,
            _ => NodeEnv::Development,
        };
        let port = r.int("PORT", 4000, 1);
        let database_url = r.url("DATABASE_URL", None);
        for key in ["DATABASE_URL_RAW", "DATABASE_URL_TEST"] {
            if r.raw(key).is_some() {
                r.url(key, None);
            }
        }
        let frontend_origin = r.url("FRONTEND_ORIGIN", Some("http://localhost:3002"));

        let jwt_access_secret = r.min_len("JWT_ACCESS_SECRET", 32);
        let jwt_access_ttl_seconds = r.int("JWT_ACCESS_TTL_SECONDS", 900, 1);
        let refresh_ttl_days = r.int("REFRESH_TTL_DAYS", 30, 1);
        let refresh_reuse_grace_seconds = r.int("REFRESH_REUSE_GRACE_SECONDS", 30, 0);
        let cookie_secure = r.one_of("COOKIE_SECURE", &["true", "false"], "false") == "true";
        let chat_grant_secret = r.min_len("CHAT_GRANT_SECRET", 32);
        let chat_grant_ttl_seconds = r.int("CHAT_GRANT_TTL_SECONDS", 3600, 1);

        let otp_code_salt = r.min_len("OTP_CODE_SALT", 1);
        let reset_grant_pepper = r.opt("RESET_GRANT_PEPPER");

        let ai_snapshot_service_key = r.opt("AI_SNAPSHOT_SERVICE_KEY");
        let ai_service_url = r.url("AI_SERVICE_URL", Some("http://localhost:5000"));
        let ai_admin_api_key = r.opt("AI_ADMIN_API_KEY");
        let ai_reload_debounce_ms = r.int("AI_RELOAD_DEBOUNCE_MS", 30000, 0) as u64;
        let ai_reload_max_wait_ms = r.int("AI_RELOAD_MAX_WAIT_MS", 120000, 0) as u64;
        let ai_reload_enabled = r.one_of("AI_RELOAD_ENABLED", &["true", "false"], "true") == "true";
        let ai_vector_search_hnsw = r.one_of("AI_VECTOR_SEARCH_MODE", &["exact", "hnsw"], "exact") == "hnsw";
        let ai_documents_body_limit = parse_bytes(&r.raw("AI_DOCUMENTS_BODY_LIMIT").unwrap_or_else(|| "64mb".into()));

        let otp_gateway_mode = match r.one_of("OTP_GATEWAY_MODE", &["stub", "live"], "stub").as_str() {
            "live" => OtpGatewayMode::Live,
            _ => OtpGatewayMode::Stub,
        };
        let otp_gateway_api_key = r.opt("OTP_GATEWAY_API_KEY");
        let speedsms_access_token = r.opt("SPEEDSMS_ACCESS_TOKEN");
        let otp_gateway_request_url = r.url("OTP_GATEWAY_REQUEST_URL", Some("https://otp-gateway.viethomes-jp.workers.dev/v1/partner/otp/request"));
        let otp_gateway_verify_url = r.url("OTP_GATEWAY_VERIFY_URL", Some("https://otp-gateway.viethomes-jp.workers.dev/v1/partner/otp/verify"));
        let otp_stub_code = r.raw("OTP_STUB_CODE").unwrap_or_else(|| "123456".into());
        if !(otp_stub_code.len() == 6 && otp_stub_code.bytes().all(|b| b.is_ascii_digit())) {
            r.issue("OTP_STUB_CODE", "Invalid");
        }
        let cloudinary_url = r.opt("CLOUDINARY_URL");
        let media_driver_cloudinary = r.one_of("MEDIA_DRIVER", &["cloudinary", "fake"], "fake") == "cloudinary";
        if media_driver_cloudinary && cloudinary_url.as_deref().and_then(crate::media::cloudinary_credentials).is_none() {
            r.issue("CLOUDINARY_URL", "is missing or malformed (expected cloudinary://key:secret@cloud)");
        }

        let edge_shared_secret = r.opt("EDGE_SHARED_SECRET");
        let trust_proxy = r.raw("TRUST_PROXY").unwrap_or_else(|| "loopback".into());

        if node_env == NodeEnv::Production && edge_shared_secret.as_deref().unwrap_or("").chars().count() < 32 {
            r.issue("EDGE_SHARED_SECRET", "required (at least 32 characters) when NODE_ENV=production");
        }

        if !r.issues.is_empty() {
            return Err(format!("Invalid backend environment:\n{}", r.issues.join("\n")));
        }
        Ok(Config {
            node_env,
            port: port as u16,
            database_url,
            frontend_origin,
            jwt_access_secret,
            jwt_access_ttl_seconds,
            refresh_ttl_days,
            refresh_reuse_grace_seconds,
            cookie_secure,
            chat_grant_secret,
            chat_grant_ttl_seconds,
            otp_code_salt,
            reset_grant_pepper,
            ai_snapshot_service_key,
            ai_service_url,
            ai_admin_api_key,
            ai_reload_debounce_ms,
            ai_reload_max_wait_ms,
            ai_reload_enabled,
            ai_vector_search_hnsw,
            ai_documents_body_limit,
            otp_gateway_mode,
            otp_gateway_api_key,
            speedsms_access_token,
            otp_gateway_request_url,
            otp_gateway_verify_url,
            otp_stub_code,
            cloudinary_url,
            media_driver_cloudinary,
            edge_shared_secret,
            trust_proxy,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> HashMap<String, String> {
        [
            ("DATABASE_URL", "postgresql://u:p@localhost:5432/db"),
            ("JWT_ACCESS_SECRET", "a-secret-that-is-at-least-32-chars-long"),
            ("CHAT_GRANT_SECRET", "another-secret-at-least-32-chars-long!"),
            ("OTP_CODE_SALT", "salt"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
    }

    #[test]
    fn applies_defaults() {
        let c = Config::from_map(&base()).unwrap();
        assert_eq!(c.port, 4000);
        assert_eq!(c.node_env, NodeEnv::Development);
        assert_eq!(c.jwt_access_ttl_seconds, 900);
        assert_eq!(c.refresh_ttl_days, 30);
        assert_eq!(c.refresh_reuse_grace_seconds, 30);
        assert!(!c.cookie_secure);
        assert!(c.ai_reload_enabled);
        assert_eq!(c.otp_gateway_mode, OtpGatewayMode::Stub);
        assert_eq!(c.otp_stub_code, "123456");
        assert_eq!(c.trust_proxy, "loopback");
        assert_eq!(c.ai_documents_body_limit, Some(64 << 20));
    }

    #[test]
    fn rejects_missing_and_short_secrets() {
        let mut env = base();
        env.remove("DATABASE_URL");
        env.insert("JWT_ACCESS_SECRET".into(), "short".into());
        let err = Config::from_map(&env).unwrap_err();
        assert!(err.starts_with("Invalid backend environment:"));
        assert!(err.contains("DATABASE_URL"));
        assert!(err.contains("JWT_ACCESS_SECRET"));
    }

    #[test]
    fn production_requires_edge_secret() {
        let mut env = base();
        env.insert("NODE_ENV".into(), "production".into());
        let err = Config::from_map(&env).unwrap_err();
        assert!(err.contains("EDGE_SHARED_SECRET: required (at least 32 characters) when NODE_ENV=production"));
        env.insert("EDGE_SHARED_SECRET".into(), "x".repeat(32));
        assert!(Config::from_map(&env).is_ok());
    }

    #[test]
    fn empty_values_are_not_defaults() {
        let mut env = base();
        env.insert("OTP_CODE_SALT".into(), String::new());
        env.insert("COOKIE_SECURE".into(), String::new());
        let err = Config::from_map(&env).unwrap_err();
        assert!(err.contains("OTP_CODE_SALT"));
        assert!(err.contains("COOKIE_SECURE"));
    }

    #[test]
    fn parses_byte_sizes() {
        assert_eq!(parse_bytes("100kb"), Some(102400));
        assert_eq!(parse_bytes("64MB"), Some(64 << 20));
        assert_eq!(parse_bytes("1024"), Some(1024));
        assert_eq!(parse_bytes("nonsense"), None);
    }
}
