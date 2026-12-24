//! Small schema validator reproducing the subset of zod 3 the NestJS backend used: same issue
//! order, same default English messages, same strip/strict/default/refine semantics. Routes
//! return these messages in their 400 bodies, so they are part of the HTTP contract.

use regex::Regex;
use serde_json::{Map, Number, Value};
use std::sync::Arc;

#[derive(Clone, Debug, PartialEq)]
pub struct Issue {
    pub path: Vec<String>,
    pub message: String,
}

impl Issue {
    pub fn path_str(&self) -> String {
        self.path.join(".")
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Status {
    Valid,
    Dirty,
    Aborted,
}

#[derive(Clone)]
enum Check {
    Trim,
    Min(usize, Option<&'static str>),
    Max(usize),
    Uuid(Option<&'static str>),
    Regex(Arc<Regex>),
    Int,
    Gte(f64),
    Lte(f64),
    Len(usize),
}

type Refine = Arc<dyn Fn(&Value) -> bool + Send + Sync>;

#[derive(Clone)]
enum Kind {
    Str,
    Num,
    Bool,
    Enum(Vec<&'static str>),
    Literal(Value),
    Obj {
        fields: Vec<(&'static str, S)>,
        strict: bool,
    },
    Arr(Box<S>),
    Tuple(Vec<S>),
    Record,
    Unknown,
    Union(Vec<S>),
    /// `z.coerce.date()`: output is an RFC 3339 UTC string with millisecond precision.
    Date,
}

/// A schema node (`z.string()`, `z.object({...})`, ...).
#[derive(Clone)]
pub struct S {
    kind: Kind,
    optional: bool,
    nullable: bool,
    default: Option<Value>,
    checks: Vec<Check>,
    required_error: Option<&'static str>,
    /// `errorMap: () => ({ message })`: replaces every issue raised by this node itself.
    error_map: Option<&'static str>,
    refines: Vec<(Refine, &'static str)>,
}

fn node(kind: Kind) -> S {
    S { kind, optional: false, nullable: false, default: None, checks: vec![], required_error: None, error_map: None, refines: vec![] }
}

pub fn string() -> S {
    node(Kind::Str)
}
pub fn number() -> S {
    node(Kind::Num)
}
pub fn boolean() -> S {
    node(Kind::Bool)
}
pub fn enumeration(values: &[&'static str]) -> S {
    node(Kind::Enum(values.to_vec()))
}
pub fn literal(v: Value) -> S {
    node(Kind::Literal(v))
}
pub fn object(fields: Vec<(&'static str, S)>) -> S {
    node(Kind::Obj { fields, strict: false })
}
pub fn array(item: S) -> S {
    node(Kind::Arr(Box::new(item)))
}
pub fn tuple(items: Vec<S>) -> S {
    node(Kind::Tuple(items))
}
/// `z.record(z.unknown())`
pub fn record() -> S {
    node(Kind::Record)
}
pub fn unknown() -> S {
    node(Kind::Unknown)
}
pub fn union(options: Vec<S>) -> S {
    node(Kind::Union(options))
}
pub fn coerce_date() -> S {
    node(Kind::Date)
}

impl S {
    pub fn optional(mut self) -> S {
        self.optional = true;
        self
    }
    pub fn nullable(mut self) -> S {
        self.nullable = true;
        self
    }
    pub fn nullish(self) -> S {
        self.optional().nullable()
    }
    pub fn default(mut self, v: Value) -> S {
        self.default = Some(v);
        self
    }
    pub fn strict(mut self) -> S {
        if let Kind::Obj { strict, .. } = &mut self.kind {
            *strict = true;
        }
        self
    }
    /// `.partial()`: every field optional.
    pub fn partial(mut self) -> S {
        if let Kind::Obj { fields, .. } = &mut self.kind {
            for (_, f) in fields.iter_mut() {
                f.optional = true;
            }
        }
        self
    }
    /// `.required({ a: true, ... })`
    pub fn required(mut self, keys: &[&str]) -> S {
        if let Kind::Obj { fields, .. } = &mut self.kind {
            for (name, f) in fields.iter_mut() {
                if keys.contains(name) {
                    f.optional = false;
                }
            }
        }
        self
    }
    /// `.extend({ ... })`
    pub fn extend(mut self, extra: Vec<(&'static str, S)>) -> S {
        if let Kind::Obj { fields, .. } = &mut self.kind {
            fields.extend(extra);
        }
        self
    }
    pub fn trim(mut self) -> S {
        self.checks.push(Check::Trim);
        self
    }
    /// String min length / array min length.
    pub fn min(mut self, n: usize) -> S {
        self.checks.push(Check::Min(n, None));
        self
    }
    pub fn min_msg(mut self, n: usize, msg: &'static str) -> S {
        self.checks.push(Check::Min(n, Some(msg)));
        self
    }
    /// String max length / array max length.
    pub fn max(mut self, n: usize) -> S {
        self.checks.push(Check::Max(n));
        self
    }
    pub fn len(mut self, n: usize) -> S {
        self.checks.push(Check::Len(n));
        self
    }
    pub fn uuid(mut self) -> S {
        self.checks.push(Check::Uuid(None));
        self
    }
    pub fn uuid_msg(mut self, msg: &'static str) -> S {
        self.checks.push(Check::Uuid(Some(msg)));
        self
    }
    pub fn regex(mut self, re: &str) -> S {
        self.checks.push(Check::Regex(Arc::new(Regex::new(re).expect("valid schema regex"))));
        self
    }
    pub fn int(mut self) -> S {
        self.checks.push(Check::Int);
        self
    }
    pub fn gte(mut self, n: f64) -> S {
        self.checks.push(Check::Gte(n));
        self
    }
    pub fn lte(mut self, n: f64) -> S {
        self.checks.push(Check::Lte(n));
        self
    }
    pub fn required_error(mut self, msg: &'static str) -> S {
        self.required_error = Some(msg);
        self
    }
    pub fn error_map(mut self, msg: &'static str) -> S {
        self.error_map = Some(msg);
        self
    }
    pub fn refine(mut self, f: impl Fn(&Value) -> bool + Send + Sync + 'static, msg: &'static str) -> S {
        self.refines.push((Arc::new(f), msg));
        self
    }

    /// `schema.safeParse(input)`; `None` is JavaScript `undefined`.
    pub fn parse(&self, input: Option<&Value>) -> Result<Option<Value>, Vec<Issue>> {
        let mut issues = Vec::new();
        let (out, status) = self.run(input, &mut Vec::new(), &mut issues);
        if issues.is_empty() && status != Status::Aborted { Ok(out) } else { Err(issues) }
    }

    pub fn is_valid(&self, input: Option<&Value>) -> bool {
        self.parse(input).is_ok()
    }

    fn msg(&self, default: String) -> String {
        self.error_map.map(str::to_string).unwrap_or(default)
    }

    fn type_issue(&self, expected: &str, input: Option<&Value>, path: &[String], issues: &mut Vec<Issue>) -> (Option<Value>, Status) {
        let message = match input {
            None => self.error_map.or(self.required_error).map(str::to_string).unwrap_or_else(|| "Required".into()),
            Some(v) => self.msg(format!("Expected {expected}, received {}", type_name(v))),
        };
        issues.push(Issue { path: path.to_vec(), message });
        (None, Status::Aborted)
    }

    fn run(&self, input: Option<&Value>, path: &mut Vec<String>, issues: &mut Vec<Issue>) -> (Option<Value>, Status) {
        let owned_default;
        let input = match (input, &self.default) {
            (None, Some(d)) => {
                owned_default = d.clone();
                Some(&owned_default)
            }
            (i, _) => i,
        };
        if input.is_none() && self.optional {
            return (None, Status::Valid);
        }
        if matches!(input, Some(Value::Null)) && self.nullable {
            return (Some(Value::Null), Status::Valid);
        }
        let (out, mut status) = self.run_kind(input, path, issues);
        if status != Status::Aborted
            && let Some(v) = &out
        {
            for (f, msg) in &self.refines {
                if !f(v) {
                    issues.push(Issue { path: path.clone(), message: msg.to_string() });
                    status = Status::Dirty;
                }
            }
        }
        (out, status)
    }

    fn run_kind(&self, input: Option<&Value>, path: &mut Vec<String>, issues: &mut Vec<Issue>) -> (Option<Value>, Status) {
        let mut status = Status::Valid;
        let push = |issues: &mut Vec<Issue>, path: &[String], message: String| {
            issues.push(Issue { path: path.to_vec(), message });
        };
        match &self.kind {
            Kind::Unknown => (input.cloned(), Status::Valid),
            Kind::Str => {
                let Some(Value::String(s)) = input else { return self.type_issue("string", input, path, issues) };
                let mut s = s.clone();
                for c in &self.checks {
                    let n = s.encode_utf16().count();
                    match c {
                        Check::Trim => s = crate::util::js_trim(&s).to_string(),
                        Check::Min(min, m) if n < *min => {
                            push(issues, path, self.msg(m.map(str::to_string).unwrap_or(format!("String must contain at least {min} character(s)"))));
                            status = Status::Dirty;
                        }
                        Check::Max(max) if n > *max => {
                            push(issues, path, self.msg(format!("String must contain at most {max} character(s)")));
                            status = Status::Dirty;
                        }
                        Check::Len(len) if n != *len => {
                            push(issues, path, self.msg(format!("String must contain exactly {len} character(s)")));
                            status = Status::Dirty;
                        }
                        Check::Uuid(m) if !crate::util::is_uuid(&s) => {
                            push(issues, path, self.msg(m.unwrap_or("Invalid uuid").to_string()));
                            status = Status::Dirty;
                        }
                        Check::Regex(re) if !re.is_match(&s) => {
                            push(issues, path, self.msg("Invalid".into()));
                            status = Status::Dirty;
                        }
                        _ => {}
                    }
                }
                (Some(Value::String(s)), status)
            }
            Kind::Num => {
                let Some(Value::Number(n)) = input else { return self.type_issue("number", input, path, issues) };
                let f = n.as_f64().unwrap_or(f64::NAN);
                for c in &self.checks {
                    match c {
                        Check::Int if f.fract() != 0.0 => {
                            push(issues, path, self.msg("Expected integer, received float".into()));
                            status = Status::Dirty;
                        }
                        Check::Gte(min) if f < *min => {
                            push(issues, path, self.msg(format!("Number must be greater than or equal to {}", fmt_num(*min))));
                            status = Status::Dirty;
                        }
                        Check::Lte(max) if f > *max => {
                            push(issues, path, self.msg(format!("Number must be less than or equal to {}", fmt_num(*max))));
                            status = Status::Dirty;
                        }
                        _ => {}
                    }
                }
                (Some(Value::Number(n.clone())), status)
            }
            Kind::Bool => match input {
                Some(Value::Bool(b)) => (Some(Value::Bool(*b)), Status::Valid),
                _ => self.type_issue("boolean", input, path, issues),
            },
            Kind::Enum(values) => {
                let expected = values.iter().map(|v| format!("'{v}'")).collect::<Vec<_>>().join(" | ");
                match input {
                    Some(Value::String(s)) if values.contains(&s.as_str()) => (Some(Value::String(s.clone())), Status::Valid),
                    Some(Value::String(s)) => {
                        push(issues, path, self.msg(format!("Invalid enum value. Expected {expected}, received '{s}'")));
                        (None, Status::Aborted)
                    }
                    _ => self.type_issue(&expected, input, path, issues),
                }
            }
            Kind::Literal(expected) => match input {
                Some(v) if json_eq(v, expected) => (Some(v.clone()), Status::Valid),
                _ => {
                    push(issues, path, self.msg(format!("Invalid literal value, expected {expected}")));
                    (None, Status::Aborted)
                }
            },
            Kind::Record => match input {
                Some(Value::Object(m)) => (Some(Value::Object(m.clone())), Status::Valid),
                _ => self.type_issue("object", input, path, issues),
            },
            Kind::Date => {
                let ms = match input {
                    Some(Value::String(s)) => crate::util::js_date_parse(s),
                    Some(Value::Number(n)) => n.as_f64().filter(|f| f.abs() <= 8.64e15).map(|f| f.trunc() as i64),
                    Some(Value::Bool(b)) => Some(*b as i64),
                    Some(Value::Null) => Some(0),
                    _ => None,
                };
                match ms.and_then(chrono::DateTime::from_timestamp_millis) {
                    Some(d) => (Some(Value::String(crate::util::iso(&d))), Status::Valid),
                    None => {
                        push(issues, path, self.msg("Invalid date".into()));
                        (None, Status::Aborted)
                    }
                }
            }
            Kind::Union(options) => {
                for o in options {
                    let mut scratch = Vec::new();
                    let (out, st) = o.run(input, path, &mut scratch);
                    if scratch.is_empty() && st != Status::Aborted {
                        return (out, Status::Valid);
                    }
                }
                push(issues, path, self.msg("Invalid input".into()));
                (None, Status::Aborted)
            }
            Kind::Arr(item) => {
                let Some(Value::Array(items)) = input else { return self.type_issue("array", input, path, issues) };
                for c in &self.checks {
                    let n = items.len();
                    let message = match c {
                        Check::Len(len) if n != *len => Some(format!("Array must contain exactly {len} element(s)")),
                        Check::Min(min, _) if n < *min => Some(format!("Array must contain at least {min} element(s)")),
                        Check::Max(max) if n > *max => Some(format!("Array must contain at most {max} element(s)")),
                        _ => None,
                    };
                    if let Some(m) = message {
                        push(issues, path, self.msg(m));
                        status = Status::Dirty;
                    }
                }
                let mut out = Vec::with_capacity(items.len());
                for (i, v) in items.iter().enumerate() {
                    path.push(i.to_string());
                    let (o, st) = item.run(Some(v), path, issues);
                    path.pop();
                    status = merge(status, st);
                    out.push(o.unwrap_or(Value::Null));
                }
                (Some(Value::Array(out)), status)
            }
            Kind::Tuple(schemas) => {
                let Some(Value::Array(items)) = input else { return self.type_issue("array", input, path, issues) };
                if items.len() < schemas.len() {
                    push(issues, path, self.msg(format!("Array must contain at least {} element(s)", schemas.len())));
                    return (None, Status::Aborted);
                }
                if items.len() > schemas.len() {
                    push(issues, path, self.msg(format!("Array must contain at most {} element(s)", schemas.len())));
                    status = Status::Dirty;
                }
                let mut out = Vec::with_capacity(schemas.len());
                for (i, s) in schemas.iter().enumerate() {
                    path.push(i.to_string());
                    let (o, st) = s.run(items.get(i), path, issues);
                    path.pop();
                    status = merge(status, st);
                    out.push(o.unwrap_or(Value::Null));
                }
                (Some(Value::Array(out)), status)
            }
            Kind::Obj { fields, strict } => {
                let Some(Value::Object(map)) = input else { return self.type_issue("object", input, path, issues) };
                let mut out = Map::new();
                for (name, schema) in fields {
                    path.push(name.to_string());
                    let (o, st) = schema.run(map.get(*name), path, issues);
                    path.pop();
                    status = merge(status, st);
                    if let Some(v) = o {
                        out.insert(name.to_string(), v);
                    }
                }
                if *strict {
                    let extra: Vec<String> = map.keys().filter(|k| !fields.iter().any(|(n, _)| n == k)).map(|k| format!("'{k}'")).collect();
                    if !extra.is_empty() {
                        push(issues, path, self.msg(format!("Unrecognized key(s) in object: {}", extra.join(", "))));
                        status = merge(status, Status::Dirty);
                    }
                }
                (Some(Value::Object(out)), status)
            }
        }
    }
}

/// zod parse of `body ?? {}` -> 400 `{ error }` with the first issue's message.
pub fn parse_body(schema: &S, body: Option<&Value>) -> Result<Value, crate::error::ApiError> {
    let empty = Value::Object(Map::new());
    match schema.parse(Some(body.unwrap_or(&empty))) {
        Ok(v) => Ok(v.unwrap_or(Value::Null)),
        Err(issues) => {
            let message = issues.first().map(|i| i.message.as_str()).filter(|m| !m.is_empty() && *m != "Required");
            Err(crate::error::ApiError::bad_request(message.unwrap_or("Dữ liệu không hợp lệ.")))
        }
    }
}

fn merge(a: Status, b: Status) -> Status {
    match (a, b) {
        (Status::Aborted, _) | (_, Status::Aborted) => Status::Aborted,
        (Status::Dirty, _) | (_, Status::Dirty) => Status::Dirty,
        _ => Status::Valid,
    }
}

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn fmt_num(n: f64) -> String {
    if n.fract() == 0.0 { format!("{}", n as i64) } else { n.to_string() }
}

fn json_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        _ => a == b,
    }
}

/// JSON numbers as JavaScript sees them: `1.0` is the integer `1`.
pub fn normalize_numbers(v: &mut Value) {
    match v {
        Value::Number(n) => {
            if let Some(f) = n.as_f64().filter(|_| n.is_f64())
                && f.fract() == 0.0
                && f.abs() < 9_007_199_254_740_992.0
            {
                *n = Number::from(f as i64);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(normalize_numbers),
        Value::Object(o) => o.values_mut().for_each(normalize_numbers),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn messages(r: Result<Option<Value>, Vec<Issue>>) -> Vec<String> {
        r.unwrap_err().iter().map(|i| format!("{}: {}", i.path_str(), i.message)).collect()
    }

    #[test]
    fn object_reports_fields_in_shape_order_then_unknown_keys() {
        let s = object(vec![("a", string().min(1)), ("b", number().int())]).strict();
        let got = messages(s.parse(Some(&json!({ "b": 1.5, "x": 1, "a": "" }))));
        assert_eq!(got, vec!["a: String must contain at least 1 character(s)", "b: Expected integer, received float", ": Unrecognized key(s) in object: 'x'",]);
    }

    #[test]
    fn default_messages_match_zod() {
        assert_eq!(messages(string().parse(None)), vec![": Required"]);
        assert_eq!(messages(string().parse(Some(&json!(1)))), vec![": Expected string, received number"]);
        assert_eq!(messages(string().uuid().parse(Some(&json!("nope")))), vec![": Invalid uuid"]);
        assert_eq!(messages(enumeration(&["a", "b"]).parse(Some(&json!("c")))), vec![": Invalid enum value. Expected 'a' | 'b', received 'c'"]);
        assert_eq!(messages(enumeration(&["a", "b"]).parse(Some(&json!(1)))), vec![": Expected 'a' | 'b', received number"]);
        assert_eq!(messages(array(number()).len(2).parse(Some(&json!([1])))), vec![": Array must contain exactly 2 element(s)"]);
        assert_eq!(messages(number().gte(1.0).parse(Some(&json!(0)))), vec![": Number must be greater than or equal to 1"]);
        assert_eq!(messages(literal(json!(1)).parse(Some(&json!(2)))), vec![": Invalid literal value, expected 1"]);
        assert_eq!(messages(record().parse(Some(&json!([])))), vec![": Expected object, received array"]);
        assert_eq!(messages(union(vec![string(), number()]).parse(Some(&json!(true)))), vec![": Invalid input"]);
    }

    #[test]
    fn strips_unknown_keys_applies_defaults_and_optional() {
        let s = object(vec![("a", string().optional()), ("k", number().default(json!(6))), ("n", string().nullish())]);
        let out = s.parse(Some(&json!({ "extra": true, "n": null }))).unwrap().unwrap();
        assert_eq!(out, json!({ "k": 6, "n": null }));
    }

    #[test]
    fn refine_runs_only_when_not_aborted() {
        let s = object(vec![("a", string())]).refine(|_| false, "refined");
        assert_eq!(messages(s.parse(Some(&json!({ "a": "x" })))), vec![": refined"]);
        assert_eq!(messages(s.parse(Some(&json!({ "a": 1 })))), vec!["a: Expected string, received number"]);
    }

    #[test]
    fn trim_then_min() {
        let s = string().trim().min(1);
        assert_eq!(s.parse(Some(&json!("  hi "))).unwrap(), Some(json!("hi")));
        assert!(s.parse(Some(&json!("   "))).is_err());
    }

    #[test]
    fn numbers_normalize_like_javascript() {
        let mut v = json!({ "a": 1.0, "b": [2.5, 3.0] });
        normalize_numbers(&mut v);
        assert_eq!(v.to_string(), r#"{"a":1,"b":[2.5,3]}"#);
    }
}
