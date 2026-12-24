//! Data tools: JSON Schema validate, JSON path get.

use super::{Handler, Mode, Risk, ToolDef, ToolResult, bad, compile_schema, obj, s, schema_errors};
use serde_json::{Value, json};

pub fn defs() -> Vec<ToolDef> {
    vec![
        ToolDef {
            id: "data-json-validate",
            name: "JSON Schema Validate",
            description: "Validates a JSON value against a JSON Schema (draft 2020-12 and earlier; remote $ref is not fetched). Use it to check LLM or API output before passing it downstream.",
            category: "data",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "value": { "description": "The value to validate" },
                    "schema": { "type": "object", "description": "JSON Schema" }
                }),
                &["value", "schema"],
            ),
            redact_output: true,
            handler: Handler::Sync(json_validate),
        },
        ToolDef {
            id: "data-json-path-get",
            name: "JSON Path Get",
            description: "Reads a value from nested JSON using a dot/bracket path such as \"user.roles[1]\" or \"$.items[0].id\". Use it to pull one field out of a large API or tool response.",
            category: "data",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "data": { "description": "JSON to read from" },
                    "path": { "type": "string", "minLength": 1, "maxLength": 1000, "description": "Path like a.b[0].c or $.a.b" }
                }),
                &["data", "path"],
            ),
            redact_output: true,
            handler: Handler::Sync(json_path_get),
        },
    ]
}

fn json_validate(a: &Value) -> ToolResult {
    let v = match compile_schema(&a["schema"]) {
        Ok(v) => v,
        Err(e) => return bad(format!("Invalid schema: {e}")),
    };
    let errors = schema_errors(&v, &a["value"], 100);
    Ok(json!({ "valid": errors.is_empty(), "errors": errors }))
}

#[derive(Debug, PartialEq)]
enum Seg {
    Key(String),
    Index(usize),
}

fn parse_path(path: &str) -> Result<Vec<Seg>, String> {
    let p = path.trim();
    let p = p.strip_prefix('$').unwrap_or(p);
    let chars: Vec<char> = p.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    let mut cur = String::new();
    let flush = |cur: &mut String, out: &mut Vec<Seg>| {
        if !cur.is_empty() {
            out.push(Seg::Key(std::mem::take(cur)));
        }
    };
    while i < chars.len() {
        match chars[i] {
            '.' => flush(&mut cur, &mut out),
            '[' => {
                flush(&mut cur, &mut out);
                let close = chars[i..]
                    .iter()
                    .position(|&c| c == ']')
                    .ok_or("unclosed [")?
                    + i;
                let inner: String = chars[i + 1..close].iter().collect();
                let inner = inner.trim();
                if let Some(q) = inner
                    .strip_prefix('"')
                    .and_then(|x| x.strip_suffix('"'))
                    .or_else(|| inner.strip_prefix('\'').and_then(|x| x.strip_suffix('\'')))
                {
                    out.push(Seg::Key(q.to_string()));
                } else {
                    let n = inner
                        .parse::<usize>()
                        .map_err(|_| format!("bad index [{inner}]"))?;
                    out.push(Seg::Index(n));
                }
                i = close;
            }
            c => cur.push(c),
        }
        i += 1;
    }
    flush(&mut cur, &mut out);
    Ok(out)
}

fn json_path_get(a: &Value) -> ToolResult {
    let segs = match parse_path(s(a, "path")) {
        Ok(s) => s,
        Err(e) => return bad(format!("Invalid path: {e}")),
    };
    let mut cur = &a["data"];
    for seg in &segs {
        let next = match (seg, cur) {
            (Seg::Index(i), Value::Array(arr)) => arr.get(*i),
            (Seg::Key(k), Value::Object(m)) => m.get(k),
            (Seg::Index(i), Value::Object(m)) => m.get(&i.to_string()),
            _ => None,
        };
        match next {
            Some(v) => cur = v,
            None => return Ok(json!({ "found": false, "value": null })),
        }
    }
    Ok(json!({ "found": true, "value": cur }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_reports_errors() {
        let r = json_validate(&json!({
            "value": {"name": "Asha", "age": "x"},
            "schema": {"type": "object", "properties": {"name": {"type": "string"}, "age": {"type": "integer"}}, "required": ["name", "email"]}
        }))
        .unwrap();
        assert_eq!(r["valid"], false);
        let errs = r["errors"].as_array().unwrap();
        assert_eq!(errs.len(), 2);
        assert!(
            errs.iter()
                .any(|e| e.as_str().unwrap().starts_with("$.age:"))
        );
        assert!(errs.iter().any(|e| e.as_str().unwrap().contains("email")));
        let ok = json_validate(&json!({"value": [1,2,3], "schema": {"type":"array","items":{"type":"integer","minimum":0},"maxItems":5}})).unwrap();
        assert_eq!(ok, json!({"valid": true, "errors": []}));
    }

    #[test]
    fn validate_does_not_fetch_remote_refs() {
        let r = json_validate(
            &json!({"value": 1, "schema": {"$ref": "http://169.254.169.254/latest"}}),
        );
        assert!(r.is_err());
    }

    #[test]
    fn path_get() {
        let d = json!({"user": {"roles": ["admin", "dev"]}, "items": [{"id": 7}], "odd key": 1});
        let g = |p: &str| json_path_get(&json!({"data": d, "path": p})).unwrap();
        assert_eq!(g("user.roles[1]"), json!({"found": true, "value": "dev"}));
        assert_eq!(g("$.items[0].id")["value"], 7);
        assert_eq!(g("$['odd key']")["value"], 1);
        assert_eq!(g("$.b.c"), json!({"found": false, "value": null}));
        assert!(json_path_get(&json!({"data": d, "path": "a[x"})).is_err());
    }
}
