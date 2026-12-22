//! Simulated HIGH-risk tools. They never touch real systems: output is deterministic mock data
//! derived from the arguments (FNV-1a), with `simulated: true`. The gateway still enforces the
//! approval gate, so flows exercise the same path a real integration will use.

use super::{Handler, Mode, Risk, ToolDef, ToolResult, bad, fnv1a, obj, opt_b, opt_i, opt_s, s};
use serde_json::{Value, json};

const ENVS: [&str; 3] = ["dev", "staging", "prod"];
const DNS1123: &str = "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$";

pub fn defs() -> Vec<ToolDef> {
    vec![
        ToolDef {
            id: "devops-restart-service",
            name: "Restart Service",
            description: "Restarts a service in an environment (simulated; HIGH risk: needs human approval). Use it only after diagnosis shows a restart is the right remediation, and set dryRun to preview.",
            category: "devops",
            risk: Risk::High,
            mode: Mode::Simulated,
            input_schema: obj(
                json!({
                    "service": { "type": "string", "minLength": 1, "maxLength": 100, "description": "Service name" },
                    "environment": { "type": "string", "enum": ENVS, "description": "Target environment" },
                    "reason": { "type": "string", "maxLength": 500, "description": "Why the restart is needed (recorded in the audit log)" },
                    "dryRun": { "type": "boolean", "default": false, "description": "Only describe what would happen" }
                }),
                &["service", "environment"],
            ),
            redact_output: true,
            handler: Handler::Sync(restart),
        },
        ToolDef {
            id: "devops-scale-deployment",
            name: "Scale Deployment",
            description: "Changes the replica count of a Kubernetes deployment (simulated; HIGH risk: needs human approval). Use it to absorb load or to scale a broken service to zero, after confirming the target.",
            category: "devops",
            risk: Risk::High,
            mode: Mode::Simulated,
            input_schema: obj(
                json!({
                    "deployment": { "type": "string", "maxLength": 63, "pattern": DNS1123, "description": "Deployment name" },
                    "namespace": { "type": "string", "maxLength": 63, "pattern": DNS1123, "default": "default", "description": "Namespace" },
                    "replicas": { "type": "integer", "minimum": 0, "maximum": 100, "description": "Desired replicas (0-100)" }
                }),
                &["deployment", "replicas"],
            ),
            redact_output: true,
            handler: Handler::Sync(scale),
        },
        ToolDef {
            id: "devops-deploy-rollback",
            name: "Roll Back Deployment",
            description: "Rolls a service back to its previous (or a named) release (simulated; HIGH risk: needs human approval). Use it when a new release is the likely cause of an incident; set dryRun to preview.",
            category: "devops",
            risk: Risk::High,
            mode: Mode::Simulated,
            input_schema: obj(
                json!({
                    "service": { "type": "string", "minLength": 1, "maxLength": 100, "description": "Service name" },
                    "environment": { "type": "string", "enum": ENVS, "description": "Target environment" },
                    "toVersion": { "type": "string", "maxLength": 64, "description": "Release to roll back to (default: previous)" },
                    "reason": { "type": "string", "maxLength": 500, "description": "Why (recorded in the audit log)" },
                    "dryRun": { "type": "boolean", "default": false, "description": "Only describe what would happen" }
                }),
                &["service", "environment"],
            ),
            redact_output: true,
            handler: Handler::Sync(rollback),
        },
        ToolDef {
            id: "productivity-send-email",
            name: "Send Email",
            description: "Sends an email to one or more recipients (simulated mail backend; HIGH risk: requires human approval because it speaks for the user). Use it only for messages whose recipients and content the user has confirmed.",
            category: "productivity",
            risk: Risk::High,
            mode: Mode::Simulated,
            input_schema: obj(
                json!({
                    "to": { "type": "array", "minItems": 1, "maxItems": 50, "items": { "type": "string", "format": "email", "maxLength": 254 }, "description": "Recipients" },
                    "subject": { "type": "string", "minLength": 1, "maxLength": 300, "pattern": "^[^\\r\\n]*$", "description": "Subject line" },
                    "body": { "type": "string", "minLength": 1, "maxLength": 1000000, "description": "Plain-text body" },
                    "cc": { "type": "array", "maxItems": 50, "items": { "type": "string", "format": "email", "maxLength": 254 }, "description": "Cc recipients" }
                }),
                &["to", "subject", "body"],
            ),
            redact_output: true,
            handler: Handler::Sync(send_email),
        },
    ]
}

fn restart(a: &Value) -> ToolResult {
    let (svc, env) = (s(a, "service"), s(a, "environment"));
    let dry = opt_b(a, "dryRun", false);
    let h = fnv1a(&format!("{env}/{svc}"));
    let prev = 1000 + (h % 30_000);
    Ok(json!({
        "status": if dry { "dry-run" } else { "restarted" },
        "service": svc,
        "environment": env,
        "restartId": format!("rst-{:08x}", h),
        "previousPid": prev,
        "newPid": if dry { Value::Null } else { json!(prev + 1 + ((h >> 16) % 5000)) },
        "durationMs": if dry { 0 } else { 1500 + ((h >> 8) % 6000) },
        "reason": opt_s(a, "reason").unwrap_or(""),
        "simulated": true,
    }))
}

fn scale(a: &Value) -> ToolResult {
    let dep = s(a, "deployment");
    let ns = opt_s(a, "namespace").unwrap_or("default");
    let replicas = opt_i(a, "replicas", 0);
    let prev = i64::from(fnv1a(&format!("{ns}/{dep}")) % 5) + 1;
    Ok(json!({
        "deployment": dep, "namespace": ns, "previousReplicas": prev, "replicas": replicas,
        "status": if prev == replicas { "unchanged" } else { "scaled" }, "simulated": true,
    }))
}

fn rollback(a: &Value) -> ToolResult {
    let (svc, env) = (s(a, "service"), s(a, "environment"));
    let h = fnv1a(&format!("{env}/{svc}"));
    let (maj, min, patch) = (1 + h % 3, (h >> 4) % 20, (h >> 9) % 10);
    let from = format!("v{maj}.{min}.{}", patch + 1);
    let to = opt_s(a, "toVersion").map_or_else(|| format!("v{maj}.{min}.{patch}"), str::to_string);
    if to == from {
        return bad(format!("{svc} in {env} is already on {to}"));
    }
    let dry = opt_b(a, "dryRun", false);
    Ok(json!({
        "status": if dry { "dry-run" } else { "rolled-back" },
        "service": svc, "environment": env, "fromVersion": from, "toVersion": to,
        "rollbackId": format!("rbk-{:08x}", fnv1a(&format!("{env}/{svc}/{to}"))),
        "durationMs": if dry { 0 } else { 20_000 + (h >> 12) % 40_000 },
        "simulated": true,
    }))
}

fn send_email(a: &Value) -> ToolResult {
    let list = |k: &str| -> Vec<String> {
        a.get(k)
            .and_then(Value::as_array)
            .map(|v| {
                v.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    };
    let (to, cc) = (list("to"), list("cc"));
    for r in to.iter().chain(cc.iter()) {
        if !r.contains('@') || r.contains(['\r', '\n', ',', ';']) {
            return bad(format!("invalid recipient {r:?}"));
        }
    }
    let subject = s(a, "subject");
    let id = fnv1a(&format!(
        "{}|{}|{subject}|{}",
        to.join(","),
        cc.join(","),
        s(a, "body")
    ));
    Ok(json!({
        "status": "queued",
        "messageId": format!("<{id:08x}@agentloom.local>"),
        "to": to, "cc": cc, "subject": subject, "simulated": true,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_is_deterministic() {
        let a = json!({"service": "payments-api", "environment": "staging"});
        assert_eq!(restart(&a).unwrap(), restart(&a).unwrap());
        assert_eq!(restart(&a).unwrap()["status"], "restarted");
        let d = restart(&json!({"service": "x", "environment": "dev", "dryRun": true})).unwrap();
        assert_eq!(d["newPid"], Value::Null);
    }

    #[test]
    fn scale_and_rollback() {
        let r =
            scale(&json!({"deployment": "checkout", "namespace": "shop", "replicas": 6})).unwrap();
        assert_eq!(r["replicas"], 6);
        assert_eq!(r["simulated"], true);
        let r = rollback(&json!({"service": "api", "environment": "prod"})).unwrap();
        assert_eq!(r["status"], "rolled-back");
        assert_ne!(r["fromVersion"], r["toVersion"]);
    }

    #[test]
    fn email_rejects_header_injection() {
        assert!(
            send_email(&json!({"to": ["a@b.co\r\nBcc: x@y.z"], "subject": "s", "body": "b"}))
                .is_err()
        );
        let r = send_email(&json!({"to": ["oncall@example.com"], "subject": "hi", "body": "b"}))
            .unwrap();
        assert_eq!(r["status"], "queued");
    }
}
