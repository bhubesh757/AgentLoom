//! Code tools: regex test (linear-time engine, no ReDoS), base64 encode/decode.

use super::{Handler, Mode, Risk, ToolDef, ToolResult, bad, obj, opt_b, opt_s, s};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use regex::RegexBuilder;
use serde_json::{Map, Value, json};

const MAX_MATCHES: usize = 1000;

pub fn defs() -> Vec<ToolDef> {
    vec![
        ToolDef {
            id: "code-regex-test",
            name: "Regex Test",
            description: "Runs a regular expression against text and returns every match with its index, capture groups and named groups. Linear-time engine: look-around and backreferences are not supported. Use it to test a pattern or to extract values from logs.",
            category: "code",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "pattern": { "type": "string", "minLength": 1, "maxLength": 1000, "description": "Regex source without slashes" },
                    "flags": { "type": "string", "pattern": "^[gimsuy]*$", "default": "g", "description": "Flags from gimsuy (i, m, s change matching; g, u, y are accepted and ignored)" },
                    "text": { "type": "string", "maxLength": 1000000, "description": "Text to search" }
                }),
                &["pattern", "text"],
            ),
            redact_output: true,
            handler: Handler::Sync(regex_test),
        },
        ToolDef {
            id: "code-base64-encode",
            name: "Base64 Encode",
            description: "Encodes UTF-8 text as Base64 (standard or URL-safe). Use it to build Basic-auth headers, data URIs or payloads that must be ASCII-safe.",
            category: "code",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "text": { "type": "string", "description": "Text to encode" },
                    "urlSafe": { "type": "boolean", "default": false, "description": "Use base64url alphabet without padding" }
                }),
                &["text"],
            ),
            redact_output: false,
            handler: Handler::Sync(b64_encode),
        },
        ToolDef {
            id: "code-base64-decode",
            name: "Base64 Decode",
            description: "Decodes Base64 or base64url (padding optional) back to UTF-8 text. Use it to read encoded tokens, headers, Kubernetes secrets or email parts.",
            category: "code",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({ "data": { "type": "string", "minLength": 1, "description": "Base64 or base64url text" } }),
                &["data"],
            ),
            redact_output: true,
            handler: Handler::Sync(b64_decode),
        },
    ]
}

fn regex_test(a: &Value) -> ToolResult {
    let flags = opt_s(a, "flags").unwrap_or("g");
    let re = RegexBuilder::new(s(a, "pattern"))
        .case_insensitive(flags.contains('i'))
        .multi_line(flags.contains('m'))
        .dot_matches_new_line(flags.contains('s'))
        .size_limit(1 << 20)
        .dfa_size_limit(1 << 20)
        .build();
    let re = match re {
        Ok(r) => r,
        Err(e) => return bad(format!("Invalid regular expression: {e}")),
    };
    let text = s(a, "text");
    let names: Vec<Option<&str>> = re.capture_names().collect();
    let has_named = names.iter().any(Option::is_some);
    let mut matches = Vec::new();
    for caps in re.captures_iter(text).take(MAX_MATCHES) {
        let m = caps.get(0).expect("group 0");
        let captures: Vec<Value> = (1..caps.len())
            .map(|i| caps.get(i).map_or(Value::Null, |c| json!(c.as_str())))
            .collect();
        let groups = if has_named {
            let mut g = Map::new();
            for (i, n) in names.iter().enumerate() {
                if let Some(n) = n {
                    g.insert(
                        (*n).to_string(),
                        caps.get(i).map_or(Value::Null, |c| json!(c.as_str())),
                    );
                }
            }
            Value::Object(g)
        } else {
            Value::Null
        };
        matches.push(json!({
            "match": m.as_str(),
            "index": text[..m.start()].chars().count(),
            "captures": captures,
            "groups": groups,
        }));
    }
    Ok(json!({ "count": matches.len(), "matches": matches }))
}

fn b64_encode(a: &Value) -> ToolResult {
    let t = s(a, "text").as_bytes();
    let out = if opt_b(a, "urlSafe", false) {
        URL_SAFE_NO_PAD.encode(t)
    } else {
        STANDARD.encode(t)
    };
    Ok(json!({ "base64": out }))
}

fn b64_decode(a: &Value) -> ToolResult {
    let cleaned: String = s(a, "data")
        .chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            c => c,
        })
        .collect();
    let unpadded = cleaned.trim_end_matches('=');
    let bytes = match base64::engine::general_purpose::STANDARD_NO_PAD.decode(unpadded) {
        Ok(b) => b,
        Err(e) => return bad(format!("Invalid base64: {e}")),
    };
    match String::from_utf8(bytes) {
        Ok(text) => Ok(json!({ "text": text })),
        Err(_) => bad("Decoded bytes are not valid UTF-8 text"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regex_numbered_and_named() {
        let r = regex_test(&json!({"pattern": r"(\w+)@(\w+)\.com", "text": "a@b.com and c@d.com"}))
            .unwrap();
        assert_eq!(r["count"], 2);
        assert_eq!(
            r["matches"][1],
            json!({"match":"c@d.com","index":12,"captures":["c","d"],"groups":null})
        );
        let r = regex_test(
            &json!({"pattern": "(?<level>ERROR|WARN)", "flags": "i", "text": "warn: x; error: y"}),
        )
        .unwrap();
        assert_eq!(r["matches"][1]["groups"], json!({"level": "error"}));
        assert_eq!(r["matches"][1]["index"], 9);
    }

    #[test]
    fn regex_rejects_lookaround() {
        assert!(regex_test(&json!({"pattern": "(?<=a)b", "text": "ab"})).is_err());
    }

    #[test]
    fn regex_redos_pattern_is_fast() {
        let text = "a".repeat(50_000) + "!";
        let t = std::time::Instant::now();
        let r = regex_test(&json!({"pattern": "(a+)+$", "text": text})).unwrap();
        assert_eq!(r["count"], 0);
        assert!(t.elapsed().as_millis() < 2000);
    }

    #[test]
    fn base64_roundtrip() {
        assert_eq!(
            b64_encode(&json!({"text": "hello world"})).unwrap()["base64"],
            "aGVsbG8gd29ybGQ="
        );
        assert_eq!(
            b64_encode(&json!({"text": "naïve ₹100?", "urlSafe": true})).unwrap()["base64"],
            "bmHDr3ZlIOKCuTEwMD8"
        );
        assert_eq!(
            b64_decode(&json!({"data": "aGVsbG8gd29ybGQ="})).unwrap()["text"],
            "hello world"
        );
        assert_eq!(
            b64_decode(&json!({"data": "bmHDr3ZlIOKCuTEwMD8"})).unwrap()["text"],
            "naïve ₹100?"
        );
        assert!(b64_decode(&json!({"data": "!!!"})).is_err());
        assert!(b64_decode(&json!({"data": "/w=="})).is_err()); // 0xFF is not UTF-8
    }
}
