//! Tool registry: catalog metadata, compiled input schemas and handlers.

mod code;
mod data;
mod datetime;
mod math;
mod security;
mod simulated;
mod text;
mod utility;
mod web;

use futures_util::future::BoxFuture;
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;

pub use math::evaluate as math_evaluate;
pub use web::{HttpPolicy, check_ip, validate_target};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    Low,
    Medium,
    High,
}

impl Risk {
    pub fn as_str(self) -> &'static str {
        match self {
            Risk::Low => "low",
            Risk::Medium => "medium",
            Risk::High => "high",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Native,
    Simulated,
}

#[derive(Debug, thiserror::Error)]
pub enum ToolError {
    /// Arguments are well-typed but unusable (bad regex, bad base64, unknown zone) -> 422.
    #[error("{0}")]
    InvalidArgs(String),
    /// Policy refused the call (allowlist, SSRF) -> 403.
    #[error("{0}")]
    Denied(String),
    /// The remote side failed (DNS, connect, TLS) -> 502.
    #[error("{0}")]
    Upstream(String),
}

pub type ToolResult = Result<Value, ToolError>;
pub type AsyncHandler = fn(Value, Arc<ToolCtx>) -> BoxFuture<'static, ToolResult>;

#[derive(Clone, Copy)]
pub enum Handler {
    /// CPU-only work. Runs on the blocking pool so a slow call can't stall the reactor.
    Sync(fn(&Value) -> ToolResult),
    /// I/O work (network, timers).
    Async(AsyncHandler),
}

/// Shared context for async tools.
pub struct ToolCtx {
    pub http: HttpPolicy,
}

pub struct ToolDef {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub category: &'static str,
    pub risk: Risk,
    pub mode: Mode,
    pub input_schema: Value,
    /// Run PII/secret redaction over the output. Off only for tools whose output is
    /// derived opaque data (hashes, UUIDs, base64) where a match would be a false positive.
    pub redact_output: bool,
    pub handler: Handler,
}

pub struct Tool {
    pub def: ToolDef,
    pub validator: jsonschema::Validator,
}

impl Tool {
    /// `mode` label for `tg_execute_duration_seconds`: tools that make outbound HTTP calls
    /// are `http` (their latency is the remote host's), the rest are `native` or `simulated`.
    pub fn metric_mode(&self) -> &'static str {
        match (self.def.id, self.def.mode) {
            ("web-http-get", _) => "http",
            (_, Mode::Native) => "native",
            (_, Mode::Simulated) => "simulated",
        }
    }
}

#[derive(Serialize)]
pub struct CatalogEntry<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub description: &'a str,
    pub category: &'a str,
    pub risk: Risk,
    pub mode: Mode,
    pub input_schema: &'a Value,
}

pub struct Registry {
    tools: HashMap<&'static str, Tool>,
    order: Vec<&'static str>,
}

/// Build a strict JSON-Schema object (`additionalProperties: false`).
pub(crate) fn obj(props: Value, required: &[&str]) -> Value {
    json!({ "type": "object", "properties": props, "required": required, "additionalProperties": false })
}

fn all_defs() -> Vec<ToolDef> {
    let mut v = Vec::new();
    v.extend(text::defs());
    v.extend(code::defs());
    v.extend(data::defs());
    v.extend(security::defs());
    v.extend(utility::defs());
    v.extend(math::defs());
    v.extend(datetime::defs());
    v.extend(web::defs());
    v.extend(simulated::defs());
    v
}

/// Compile a schema with the linear-time regex engine and no remote `$ref` resolution.
pub fn compile_schema(schema: &Value) -> Result<jsonschema::Validator, String> {
    jsonschema::options()
        .with_pattern_options(jsonschema::PatternOptions::regex().size_limit(1 << 20))
        .build(schema)
        .map_err(|e| e.to_string())
}

/// JSON pointer (`/items/0/id`) -> JSONPath-ish (`$.items[0].id`).
pub fn pointer_to_path(ptr: &str) -> String {
    let mut out = String::from("$");
    for seg in ptr.split('/').skip(1) {
        let seg = seg.replace("~1", "/").replace("~0", "~");
        if !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_digit()) {
            out.push_str(&format!("[{seg}]"));
        } else {
            out.push('.');
            out.push_str(&seg);
        }
    }
    out
}

/// Collect up to `max` schema errors as `"$.path: message"`.
pub fn schema_errors(v: &jsonschema::Validator, instance: &Value, max: usize) -> Vec<String> {
    v.iter_errors(instance)
        .take(max)
        .map(|e| format!("{}: {}", pointer_to_path(e.instance_path.as_str()), e))
        .collect()
}

impl Registry {
    pub fn new() -> Self {
        let mut tools = HashMap::new();
        let mut order = Vec::new();
        for def in all_defs() {
            let validator = compile_schema(&def.input_schema)
                .unwrap_or_else(|e| panic!("schema for {} does not compile: {e}", def.id));
            assert!(
                tools.insert(def.id, Tool { def, validator }).is_none(),
                "duplicate tool id"
            );
        }
        order.extend(tools.keys().copied());
        order.sort_unstable();
        Self { tools, order }
    }

    pub fn get(&self, id: &str) -> Option<&Tool> {
        self.tools.get(id)
    }

    pub fn ids(&self) -> &[&'static str] {
        &self.order
    }

    pub fn catalog(&self) -> Vec<CatalogEntry<'_>> {
        self.order
            .iter()
            .map(|id| {
                let d = &self.tools[id].def;
                CatalogEntry {
                    id: d.id,
                    name: d.name,
                    description: d.description,
                    category: d.category,
                    risk: d.risk,
                    mode: d.mode,
                    input_schema: &d.input_schema,
                }
            })
            .collect()
    }
}

impl Default for Registry {
    fn default() -> Self {
        Self::new()
    }
}

// ---------- small helpers shared by tool modules ----------

pub(crate) fn s<'a>(args: &'a Value, key: &str) -> &'a str {
    args.get(key).and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn opt_s<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

pub(crate) fn opt_b(args: &Value, key: &str, default: bool) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(default)
}

pub(crate) fn opt_i(args: &Value, key: &str, default: i64) -> i64 {
    args.get(key).and_then(Value::as_i64).unwrap_or(default)
}

pub(crate) fn bad<T>(msg: impl Into<String>) -> Result<T, ToolError> {
    Err(ToolError::InvalidArgs(msg.into()))
}

/// JSON number that prints as an integer when it is one (14 rather than 14.0).
pub(crate) fn num(v: f64) -> Value {
    if v.fract() == 0.0 && v.abs() < 9.007_199_254_740_992e15 {
        json!(v as i64)
    } else {
        json!(v)
    }
}

/// FNV-1a 32-bit, used to make simulated output deterministic.
pub(crate) fn fnv1a(s: &str) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for b in s.bytes() {
        h ^= u32::from(b);
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

pub(crate) fn map() -> Map<String, Value> {
    Map::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_builds_and_ids_are_kebab() {
        let r = Registry::new();
        assert!(r.ids().len() >= 20, "{} tools", r.ids().len());
        for id in r.ids() {
            assert!(
                id.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
                "{id}"
            );
            let t = r.get(id).unwrap();
            assert_eq!(t.def.input_schema["type"], "object");
            assert!(!t.def.description.is_empty());
        }
    }

    #[test]
    fn high_risk_tools_are_simulated() {
        let r = Registry::new();
        for e in r.catalog() {
            if e.risk == Risk::High {
                assert_eq!(e.mode, Mode::Simulated, "{}", e.id);
            }
        }
    }

    #[test]
    fn pointer_paths() {
        assert_eq!(pointer_to_path(""), "$");
        assert_eq!(pointer_to_path("/items/0/id"), "$.items[0].id");
        assert_eq!(pointer_to_path("/a~1b"), "$.a/b");
    }

    #[test]
    fn num_formats_integers() {
        assert_eq!(num(14.0).to_string(), "14");
        assert_eq!(num(0.5).to_string(), "0.5");
    }
}
