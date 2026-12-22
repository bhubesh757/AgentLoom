//! Utility tools: UUID, CRC32, wait.

use super::{Handler, Mode, Risk, ToolCtx, ToolDef, ToolResult, obj, opt_b, opt_i, s};
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

pub fn defs() -> Vec<ToolDef> {
    vec![
        ToolDef {
            id: "utility-uuid",
            name: "UUID Generator",
            description: "Generates one or more random RFC 4122 version-4 UUIDs (output differs every call). Use it for correlation IDs, idempotency keys or new record identifiers.",
            category: "utility",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "count": { "type": "integer", "minimum": 1, "maximum": 100, "default": 1, "description": "How many UUIDs (1-100)" },
                    "uppercase": { "type": "boolean", "default": false, "description": "Upper-case hex" }
                }),
                &[],
            ),
            redact_output: false,
            handler: Handler::Sync(uuid_gen),
        },
        ToolDef {
            id: "utility-crc32",
            name: "CRC32 Checksum",
            description: "Computes the CRC-32 checksum of UTF-8 text as hex and decimal. Use it for quick integrity checks, cache keys or comparing payloads (not for security).",
            category: "utility",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({ "text": { "type": "string", "description": "Text to checksum" } }),
                &["text"],
            ),
            redact_output: false,
            handler: Handler::Sync(crc32),
        },
        ToolDef {
            id: "utility-wait",
            name: "Wait",
            description: "Waits for the given number of milliseconds (max 30000) and returns. Use it to space out polling of a slow system; it is still bounded by the gateway's per-call timeout.",
            category: "utility",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({ "ms": { "type": "integer", "minimum": 0, "maximum": 30000, "description": "Milliseconds to wait" } }),
                &["ms"],
            ),
            redact_output: false,
            handler: Handler::Async(wait),
        },
    ]
}

fn uuid_gen(a: &Value) -> ToolResult {
    let n = opt_i(a, "count", 1).clamp(1, 100);
    let upper = opt_b(a, "uppercase", false);
    let ids: Vec<String> = (0..n)
        .map(|_| {
            let u = uuid::Uuid::new_v4().to_string();
            if upper { u.to_uppercase() } else { u }
        })
        .collect();
    Ok(json!({ "uuids": ids }))
}

pub(crate) fn crc32_of(bytes: &[u8]) -> u32 {
    let mut c: u32 = 0xffff_ffff;
    for &b in bytes {
        c ^= u32::from(b);
        for _ in 0..8 {
            c = if c & 1 != 0 {
                (c >> 1) ^ 0xedb8_8320
            } else {
                c >> 1
            };
        }
    }
    !c
}

fn crc32(a: &Value) -> ToolResult {
    let v = crc32_of(s(a, "text").as_bytes());
    Ok(json!({ "hex": format!("{v:08x}"), "decimal": v }))
}

fn wait(a: Value, _ctx: Arc<ToolCtx>) -> futures_util::future::BoxFuture<'static, ToolResult> {
    let ms = u64::try_from(opt_i(&a, "ms", 0)).unwrap_or(0);
    async move {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        Ok(json!({ "waitedMs": ms }))
    }
    .boxed()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uuids() {
        let r = uuid_gen(&json!({"count": 3, "uppercase": true})).unwrap();
        let ids = r["uuids"].as_array().unwrap();
        assert_eq!(ids.len(), 3);
        let u = ids[0].as_str().unwrap();
        assert_eq!(u.len(), 36);
        assert_eq!(&u[14..15], "4");
        assert_eq!(u, u.to_uppercase());
        assert_ne!(ids[0], ids[1]);
    }

    #[test]
    fn crc_vectors() {
        assert_eq!(
            crc32(&json!({"text": "hello world"})).unwrap(),
            json!({"hex": "0d4a1185", "decimal": 222957957u32})
        );
        assert_eq!(crc32(&json!({"text": ""})).unwrap()["hex"], "00000000");
    }
}
