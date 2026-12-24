//! Helpers that reproduce JavaScript/Node behaviour the HTTP contract depends on.

use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// `Date.prototype.toISOString()`: UTC, millisecond precision, `Z` suffix.
pub fn iso(d: &DateTime<Utc>) -> String {
    d.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// `new Date()`: the current time truncated to milliseconds.
pub fn now_ms() -> DateTime<Utc> {
    DateTime::from_timestamp_millis(Utc::now().timestamp_millis()).expect("current time is representable")
}

pub const JS_WHITESPACE: &[char] = &[
    '\u{9}', '\u{a}', '\u{b}', '\u{c}', '\u{d}', ' ', '\u{a0}', '\u{1680}', '\u{2000}', '\u{2001}', '\u{2002}', '\u{2003}', '\u{2004}', '\u{2005}', '\u{2006}',
    '\u{2007}', '\u{2008}', '\u{2009}', '\u{200a}', '\u{2028}', '\u{2029}', '\u{202f}', '\u{205f}', '\u{3000}', '\u{feff}',
];

/// `String.prototype.trim()` (ECMAScript whitespace + line terminators).
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(JS_WHITESPACE)
}

/// 8-4-4-4-12 hex digits (zod 3 `.uuid()` and Nest `ParseUUIDPipe` without a version).
pub fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// Digits only (`value.replace(/\D/g, '')`).
pub fn digits(s: &str) -> String {
    s.chars().filter(char::is_ascii_digit).collect()
}

pub fn all_ascii_digits(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_digit())
}

/// `Date.parse` for the ISO 8601 forms (`YYYY-MM-DD`, date-time with or without offset).
/// Date-only strings are UTC, offset-less date-times are local time, as in JavaScript.
pub fn js_date_parse(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if let Ok(d) = DateTime::parse_from_rfc3339(s) {
        return Some(d.timestamp_millis());
    }
    if let Ok(d) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return Some(d.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis());
    }
    for fmt in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M"] {
        if let Ok(d) = NaiveDateTime::parse_from_str(s, fmt) {
            return Local.from_local_datetime(&d).earliest().map(|d| d.timestamp_millis());
        }
    }
    for fmt in ["%Y-%m-%dT%H:%M:%S%.f%#z", "%Y-%m-%dT%H:%M%#z", "%Y-%m-%d %H:%M:%S%.f%#z"] {
        if let Ok(d) = DateTime::parse_from_str(s, fmt) {
            return Some(d.timestamp_millis());
        }
    }
    None
}

/// `new Date(year, month, 0).getDate()`: days in `month` (1-12) of `year`.
pub fn days_in_month(year: i64, month: i64) -> i64 {
    let (y, m) = if month == 12 { (year + 1, 1) } else { (year, month + 1) };
    NaiveDate::from_ymd_opt(y as i32, m as u32, 1).and_then(|d| d.pred_opt()).map(|d| chrono::Datelike::day(&d) as i64).unwrap_or(31)
}

/// frontend `normalizeForSearch` (must stay in sync with the persons.name_search column):
/// accents stripped, `đ` -> `d`, every non letter/digit run -> one space, lower case, trimmed.
pub fn normalize_for_search(value: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    static NON_WORD: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"[^\p{L}\p{N}]+").expect("valid regex"));
    let stripped: String =
        value.nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).map(|c| if c == '\u{111}' || c == '\u{110}' { 'd' } else { c }).collect();
    NON_WORD.replace_all(&stripped, " ").to_lowercase().trim_matches(' ').to_string()
}

pub fn tokenize_for_search(value: &str) -> Vec<String> {
    normalize_for_search(value).split(' ').filter(|t| !t.is_empty()).map(str::to_string).collect()
}

/// `/\p{L}/u.test(value)`
pub fn has_letter(value: &str) -> bool {
    static LETTER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"\p{L}").expect("valid regex"));
    LETTER.is_match(value)
}

/// `Number.parseInt(value ?? '', 10)` that is finite and at least 1.
pub fn parse_positive_int(value: Option<&str>) -> Option<i64> {
    js_parse_int(value.unwrap_or("")).filter(|n| *n >= 1)
}

pub fn sha256_hex(data: &str) -> String {
    hex::encode(Sha256::digest(data.as_bytes()))
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts keys of any length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// Constant-time equality for equal-length inputs; different lengths are unequal.
pub fn timing_safe_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    getrandom::fill(&mut buf).expect("operating system randomness is available");
    buf
}

pub fn b64url(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(data)
}

/// `Buffer.from(s, 'base64url')`: accepts both alphabets, skips invalid characters, stops at
/// padding and never fails.
pub fn b64_lenient(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u8);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

/// `JSON.stringify(value)` for a parsed JSON value.
pub fn json_string(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "null".into())
}

/// `typeof v === 'string' ? v : undefined`
pub fn as_str(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str)
}

/// `Number(value)` for JSON values; `None` is NaN.
pub fn js_number(v: &Value) -> Option<f64> {
    match v {
        Value::Null => Some(0.0),
        Value::Bool(b) => Some(*b as u8 as f64),
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = js_trim(s);
            if t.is_empty() {
                return Some(0.0);
            }
            if let Some(hex) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                return i64::from_str_radix(hex, 16).ok().map(|n| n as f64);
            }
            if t.eq_ignore_ascii_case("infinity")
                || t.eq_ignore_ascii_case("+infinity")
                || t.eq_ignore_ascii_case("-infinity")
                || t.eq_ignore_ascii_case("nan")
                || t.eq_ignore_ascii_case("inf")
            {
                return match t {
                    "Infinity" | "+Infinity" => Some(f64::INFINITY),
                    "-Infinity" => Some(f64::NEG_INFINITY),
                    _ => None,
                };
            }
            t.parse::<f64>().ok()
        }
        Value::Array(a) => match a.len() {
            0 => Some(0.0),
            1 => js_number(&a[0]).filter(|_| !a[0].is_null()).or(if a[0].is_null() { Some(0.0) } else { None }),
            _ => None,
        },
        Value::Object(_) => None,
    }
}

/// `String(value)` for JSON values.
pub fn js_to_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(_) => crate::http::json_body(v),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_to_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// A value interpolated into a template string: a missing one prints as `undefined`.
pub fn js_to_string_or_undefined(v: Option<&Value>) -> String {
    v.map(js_to_string).unwrap_or_else(|| "undefined".into())
}

/// `Number.isInteger(n)` for an optional (NaN = `None`) number.
pub fn js_integer(n: Option<f64>) -> Option<i64> {
    n.filter(|f| f.is_finite() && f.fract() == 0.0 && f.abs() < 9.0e15).map(|f| f as i64)
}

/// `Number.parseInt(value, 10)`: leading integer prefix, `None` when there is none.
pub fn js_parse_int(s: &str) -> Option<i64> {
    let t = s.trim_start_matches(JS_WHITESPACE);
    let (neg, rest) = match t.as_bytes().first() {
        Some(b'-') => (true, &t[1..]),
        Some(b'+') => (false, &t[1..]),
        _ => (false, t),
    };
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return None;
    }
    let n = digits.parse::<i64>().unwrap_or(i64::MAX);
    Some(if neg { -n } else { n })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lenient_base64_matches_node() {
        assert_eq!(b64_lenient("aGVsbG8"), b"hello");
        assert_eq!(b64_lenient("aGVsbG8="), b"hello");
        assert_eq!(b64_lenient("aGV sbG8"), b"hello");
        assert_eq!(b64_lenient(&b64url(&[0xfb, 0xff, 0xfe])), vec![0xfb, 0xff, 0xfe]);
    }

    #[test]
    fn date_parse_forms() {
        assert_eq!(js_date_parse("2025-01-02"), Some(1735776000000));
        assert_eq!(js_date_parse("2025-01-02T00:00:00.000Z"), Some(1735776000000));
        assert_eq!(js_date_parse("2025-01-02T07:00:00+07:00"), Some(1735776000000));
        assert_eq!(js_date_parse("not a date"), None);
    }

    #[test]
    fn js_number_and_parse_int() {
        assert_eq!(js_number(&serde_json::json!("")), Some(0.0));
        assert_eq!(js_number(&serde_json::json!(" 12 ")), Some(12.0));
        assert_eq!(js_number(&serde_json::json!("abc")), None);
        assert_eq!(js_number(&serde_json::json!(true)), Some(1.0));
        assert_eq!(js_parse_int("12abc"), Some(12));
        assert_eq!(js_parse_int("abc"), None);
        assert_eq!(js_parse_int(" -3"), Some(-3));
    }

    #[test]
    fn search_normalisation_matches_the_frontend() {
        assert_eq!(normalize_for_search("  Phạm  Văn-Tổ (1900) "), "pham van to 1900");
        assert_eq!(normalize_for_search("Đặng Đình ĐỨC"), "dang dinh duc");
        assert_eq!(normalize_for_search("!!!"), "");
        assert_eq!(tokenize_for_search("Nguyễn  Thị Bà"), vec!["nguyen", "thi", "ba"]);
        assert!(has_letter("0900 a"));
        assert!(!has_letter("0900 123"));
        assert_eq!(parse_positive_int(Some("12abc")), Some(12));
        assert_eq!(parse_positive_int(Some("0")), None);
        assert_eq!(parse_positive_int(None), None);
    }

    #[test]
    fn month_lengths() {
        assert_eq!(days_in_month(2024, 2), 29);
        assert_eq!(days_in_month(2023, 2), 28);
        assert_eq!(days_in_month(2023, 12), 31);
    }

    #[test]
    fn uuid_shape() {
        assert!(is_uuid("00000000-0000-0000-0000-000000000000"));
        assert!(!is_uuid("00000000-0000-0000-0000-00000000000"));
        assert!(!is_uuid("zzzzzzzz-0000-0000-0000-000000000000"));
    }
}
