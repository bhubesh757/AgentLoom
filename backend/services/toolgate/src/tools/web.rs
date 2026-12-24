//! Web tools: URL parse and an SSRF-hardened HTTP GET.
//!
//! `web-http-get` rules:
//! - http/https only, no userinfo, GET only.
//! - Host must match `TG_HTTP_ALLOWLIST` (exact, or `*.suffix` for sub-domains). Empty list = deny.
//! - Every resolved address must be public: loopback, private, link-local (incl. 169.254.169.254
//!   metadata), CGNAT, multicast, documentation, IPv6 ULA/link-local, and IPv4-mapped / NAT64 /
//!   6to4 forms of those are refused. The vetted address is pinned for the connection, so DNS
//!   rebinding between check and connect does not work.
//! - Redirects are followed by hand (max `TG_HTTP_MAX_REDIRECTS`), each hop re-checked; https->http
//!   downgrades are refused.
//! - Body capped at `TG_HTTP_MAX_BYTES`; request capped at `TG_HTTP_TIMEOUT_MS`; system proxy ignored.

use super::{Handler, Mode, Risk, ToolCtx, ToolDef, ToolError, ToolResult, bad, map, obj, s};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};
use url::{Host, Url};

#[derive(Clone, Debug)]
pub struct HttpPolicy {
    pub allowlist: Vec<String>,
    pub timeout: Duration,
    pub max_bytes: usize,
    pub max_redirects: usize,
    pub allow_loopback: bool,
}

const BLOCKED_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "upgrade",
    "te",
    "trailer",
    "keep-alive",
    "expect",
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-real-ip",
];
const RETURNED_HEADERS: &[&str] = &[
    "content-type",
    "content-length",
    "cache-control",
    "etag",
    "last-modified",
    "date",
    "server",
    "location",
    "retry-after",
];

pub fn defs() -> Vec<ToolDef> {
    vec![
        ToolDef {
            id: "web-url-parse",
            name: "URL Parse",
            description: "Splits a URL into protocol, host, port, path, query parameters (as an object) and fragment. Use it to read IDs or tokens out of links, or to check which domain a link points to.",
            category: "web",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({ "url": { "type": "string", "minLength": 1, "maxLength": 8192, "description": "Absolute URL" } }),
                &["url"],
            ),
            redact_output: true,
            handler: Handler::Sync(url_parse),
        },
        ToolDef {
            id: "web-http-get",
            name: "HTTP GET",
            description: "Fetches a URL with HTTP GET and returns status, selected headers and body (JSON parsed when the response is JSON). Only hosts on the operator allowlist are reachable; private and metadata addresses are always refused. Use it to read an API or web page instead of guessing remote content.",
            category: "web",
            risk: Risk::Medium,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "url": { "type": "string", "minLength": 1, "maxLength": 4096, "description": "http(s) URL" },
                    "headers": {
                        "type": "object",
                        "maxProperties": 20,
                        "additionalProperties": { "type": "string", "maxLength": 4096 },
                        "description": "Optional request headers"
                    }
                }),
                &["url"],
            ),
            redact_output: true,
            handler: Handler::Async(http_get),
        },
    ]
}

fn url_parse(a: &Value) -> ToolResult {
    let u = match Url::parse(s(a, "url")) {
        Ok(u) => u,
        Err(e) => return bad(format!("Invalid URL: {e}")),
    };
    let mut query = map();
    for (k, v) in u.query_pairs() {
        let (k, v) = (k.into_owned(), Value::String(v.into_owned()));
        match query.get_mut(&k) {
            Some(Value::Array(arr)) => arr.push(v),
            Some(prev) => *prev = Value::Array(vec![prev.take(), v]),
            None => {
                query.insert(k, v);
            }
        }
    }
    Ok(json!({
        "href": u.as_str(),
        "protocol": u.scheme(),
        "hostname": u.host_str().unwrap_or(""),
        "port": u.port().map(|p| p.to_string()).unwrap_or_default(),
        "origin": u.origin().ascii_serialization(),
        "pathname": u.path(),
        "query": query,
        "hash": u.fragment().unwrap_or(""),
    }))
}

// ---------- SSRF policy ----------

fn v4_blocked(ip: Ipv4Addr, allow_loopback: bool) -> Option<&'static str> {
    let o = ip.octets();
    if ip.is_loopback() {
        return (!allow_loopback).then_some("loopback");
    }
    if ip.is_unspecified() || o[0] == 0 {
        Some("unspecified / this-network")
    } else if ip.is_private() {
        Some("private (RFC 1918)")
    } else if ip.is_link_local() {
        Some("link-local / cloud metadata")
    } else if o[0] == 100 && (64..128).contains(&o[1]) {
        Some("carrier-grade NAT")
    } else if o[0] == 192 && o[1] == 0 && o[2] == 0 {
        Some("IETF protocol assignment")
    } else if ip.is_documentation() || (o[0] == 198 && (o[1] == 18 || o[1] == 19)) {
        Some("documentation / benchmarking")
    } else if ip.is_multicast() || ip.is_broadcast() || o[0] >= 240 {
        Some("multicast / reserved")
    } else {
        None
    }
}

fn v6_blocked(ip: Ipv6Addr, allow_loopback: bool) -> Option<&'static str> {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return v4_blocked(v4, allow_loopback);
    }
    let seg = ip.segments();
    if ip.is_loopback() {
        return (!allow_loopback).then_some("loopback");
    }
    if ip.is_unspecified() {
        Some("unspecified")
    } else if seg[0] & 0xfe00 == 0xfc00 {
        Some("unique local (fc00::/7, incl. fd00:ec2::254 metadata)")
    } else if seg[0] & 0xffc0 == 0xfe80 {
        Some("link-local")
    } else if seg[0] & 0xff00 == 0xff00 {
        Some("multicast")
    } else if seg[0] == 0x2001 && seg[1] == 0x0db8 {
        Some("documentation")
    } else if seg[0] == 0x0064 && seg[1] == 0xff9b {
        // NAT64: last 32 bits are an IPv4 address.
        let v4 = Ipv4Addr::new(
            (seg[6] >> 8) as u8,
            seg[6] as u8,
            (seg[7] >> 8) as u8,
            seg[7] as u8,
        );
        v4_blocked(v4, false).map(|_| "NAT64 of a blocked IPv4")
    } else if seg[0] == 0x2002 {
        // 6to4: bits 16..48 are an IPv4 address.
        let v4 = Ipv4Addr::new(
            (seg[1] >> 8) as u8,
            seg[1] as u8,
            (seg[2] >> 8) as u8,
            seg[2] as u8,
        );
        v4_blocked(v4, false).map(|_| "6to4 of a blocked IPv4")
    } else if seg[0..6] == [0, 0, 0, 0, 0, 0] {
        Some("IPv4-compatible (deprecated)")
    } else if seg[0] == 0x0100 && seg[1..4] == [0, 0, 0] {
        Some("discard-only")
    } else {
        None
    }
}

/// Refuse any address an outbound call must never reach.
pub fn check_ip(ip: IpAddr, allow_loopback: bool) -> Result<(), String> {
    let why = match ip {
        IpAddr::V4(v4) => v4_blocked(v4, allow_loopback),
        IpAddr::V6(v6) => v6_blocked(v6, allow_loopback),
    };
    match why {
        Some(w) => Err(format!("address {ip} is not allowed ({w})")),
        None => Ok(()),
    }
}

fn host_allowed(host: &str, allowlist: &[String]) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    allowlist
        .iter()
        .any(|entry| match entry.strip_prefix("*.") {
            Some(suffix) => host.len() > suffix.len() + 1 && host.ends_with(&format!(".{suffix}")),
            None => host == *entry,
        })
}

/// Static checks on a URL (scheme, userinfo, allowlist, literal IPs). Returns the host string to resolve.
pub fn validate_target(u: &Url, p: &HttpPolicy) -> Result<String, ToolError> {
    if !matches!(u.scheme(), "http" | "https") {
        return Err(ToolError::Denied(format!(
            "scheme {:?} is not allowed (http/https only)",
            u.scheme()
        )));
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err(ToolError::Denied(
            "credentials in the URL are not allowed".into(),
        ));
    }
    let host = match u.host() {
        Some(h) => h,
        None => return Err(ToolError::Denied("URL has no host".into())),
    };
    let host_str = match &host {
        Host::Domain(d) => d.to_string(),
        Host::Ipv4(ip) => ip.to_string(),
        Host::Ipv6(ip) => ip.to_string(),
    };
    if p.allowlist.is_empty() {
        return Err(ToolError::Denied(
            "outbound HTTP is disabled (TG_HTTP_ALLOWLIST is empty)".into(),
        ));
    }
    if !host_allowed(&host_str, &p.allowlist) {
        return Err(ToolError::Denied(format!(
            "host {host_str:?} is not on the allowlist"
        )));
    }
    match host {
        Host::Ipv4(ip) => check_ip(IpAddr::V4(ip), p.allow_loopback).map_err(ToolError::Denied)?,
        Host::Ipv6(ip) => check_ip(IpAddr::V6(ip), p.allow_loopback).map_err(ToolError::Denied)?,
        Host::Domain(_) => {}
    }
    Ok(host_str)
}

/// Resolve and vet every address; return the first (all must pass, so a mixed answer is refused).
async fn resolve_vetted(host: &str, port: u16, p: &HttpPolicy) -> Result<SocketAddr, ToolError> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(SocketAddr::new(ip, port));
    }
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| ToolError::Upstream(format!("DNS lookup for {host:?} failed: {e}")))?
        .collect();
    if addrs.is_empty() {
        return Err(ToolError::Upstream(format!(
            "DNS lookup for {host:?} returned no address"
        )));
    }
    for a in &addrs {
        check_ip(a.ip(), p.allow_loopback)
            .map_err(|e| ToolError::Denied(format!("{host} resolves to a blocked address: {e}")))?;
    }
    Ok(addrs[0])
}

fn build_headers(a: &Value) -> Result<reqwest::header::HeaderMap, ToolError> {
    use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
    let mut h = HeaderMap::new();
    h.insert(
        reqwest::header::USER_AGENT,
        HeaderValue::from_static("agentloom-toolgate/0.1"),
    );
    if let Some(obj) = a.get("headers").and_then(Value::as_object) {
        for (k, v) in obj {
            let lk = k.to_ascii_lowercase();
            if BLOCKED_HEADERS.contains(&lk.as_str()) || lk.starts_with("proxy-") {
                return Err(ToolError::InvalidArgs(format!(
                    "header {k:?} may not be set"
                )));
            }
            let name = HeaderName::from_bytes(lk.as_bytes())
                .map_err(|_| ToolError::InvalidArgs(format!("invalid header name {k:?}")))?;
            let val = HeaderValue::from_str(v.as_str().unwrap_or(""))
                .map_err(|_| ToolError::InvalidArgs(format!("invalid value for header {k:?}")))?;
            h.insert(name, val);
        }
    }
    Ok(h)
}

fn http_get(a: Value, ctx: Arc<ToolCtx>) -> BoxFuture<'static, ToolResult> {
    async move { fetch(&a, &ctx.http).await }.boxed()
}

async fn fetch(a: &Value, p: &HttpPolicy) -> ToolResult {
    let started = Instant::now();
    let mut url =
        Url::parse(s(a, "url")).map_err(|e| ToolError::InvalidArgs(format!("Invalid URL: {e}")))?;
    let headers = build_headers(a)?;
    let mut redirects = 0usize;
    loop {
        let host = validate_target(&url, p)?;
        let port = url.port_or_known_default().unwrap_or(80);
        let addr = resolve_vetted(&host, port, p).await?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(p.timeout)
            .connect_timeout(p.timeout.min(Duration::from_secs(3)))
            .resolve(&host, addr)
            .build()
            .map_err(|e| ToolError::Upstream(format!("HTTP client error: {e}")))?;
        let mut resp = client
            .get(url.clone())
            .headers(headers.clone())
            .send()
            .await
            .map_err(|e| {
                ToolError::Upstream(format!("request to {host} failed: {}", short_err(&e)))
            })?;
        let status = resp.status();
        if status.is_redirection() {
            if let Some(loc) = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            {
                if redirects >= p.max_redirects {
                    return Err(ToolError::Upstream(format!(
                        "too many redirects (max {})",
                        p.max_redirects
                    )));
                }
                let next = url
                    .join(loc)
                    .map_err(|e| ToolError::Upstream(format!("bad redirect location: {e}")))?;
                if url.scheme() == "https" && next.scheme() == "http" {
                    return Err(ToolError::Denied(
                        "redirect from https to http is not allowed".into(),
                    ));
                }
                url = next;
                redirects += 1;
                continue;
            }
        }
        let mut out_headers = map();
        for name in RETURNED_HEADERS {
            if let Some(v) = resp.headers().get(*name).and_then(|v| v.to_str().ok()) {
                out_headers.insert((*name).to_string(), json!(v));
            }
        }
        let is_json = out_headers
            .get("content-type")
            .and_then(Value::as_str)
            .is_some_and(|c| c.contains("json"));
        let mut body: Vec<u8> = Vec::new();
        let mut truncated = false;
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    let room = p.max_bytes - body.len();
                    if chunk.len() > room {
                        body.extend_from_slice(&chunk[..room]);
                        truncated = true;
                        break;
                    }
                    body.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(e) => {
                    return Err(ToolError::Upstream(format!(
                        "reading body failed: {}",
                        short_err(&e)
                    )));
                }
            }
        }
        let parsed = if is_json && !truncated {
            serde_json::from_slice::<Value>(&body).ok()
        } else {
            None
        };
        let body_v =
            parsed.unwrap_or_else(|| Value::String(String::from_utf8_lossy(&body).into_owned()));
        return Ok(json!({
            "url": url.as_str(),
            "status": status.as_u16(),
            "ok": status.is_success(),
            "headers": out_headers,
            "body": body_v,
            "bytes": body.len(),
            "truncated": truncated,
            "redirects": redirects,
            "latencyMs": started.elapsed().as_millis() as u64,
        }));
    }
}

fn short_err(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "timed out".into()
    } else if e.is_connect() {
        "connection failed".into()
    } else {
        let mut s = e.to_string();
        s.truncate(200);
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(allow: &[&str]) -> HttpPolicy {
        HttpPolicy {
            allowlist: allow.iter().map(|s| s.to_string()).collect(),
            timeout: Duration::from_secs(2),
            max_bytes: 1024,
            max_redirects: 3,
            allow_loopback: false,
        }
    }

    #[test]
    fn url_parse_example() {
        let r = url_parse(&json!({"url": "https://user@shop.example.com:8443/orders/42?tab=items&tag=a&tag=b#top"})).unwrap();
        assert_eq!(r["hostname"], "shop.example.com");
        assert_eq!(r["port"], "8443");
        assert_eq!(r["pathname"], "/orders/42");
        assert_eq!(r["query"], json!({"tab": "items", "tag": ["a", "b"]}));
        assert_eq!(r["hash"], "top");
        assert_eq!(r["origin"], "https://shop.example.com:8443");
        assert!(url_parse(&json!({"url": "not a url"})).is_err());
    }

    #[test]
    fn blocked_ips() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "0.0.0.0",
            "100.64.0.1",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fe80::1",
            "fc00::1",
            "fd00:ec2::254",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::a00:1",
            "2002:a00:1::",
            "ff02::1",
            "::127.0.0.1",
        ] {
            assert!(
                check_ip(ip.parse().unwrap(), false).is_err(),
                "{ip} should be blocked"
            );
        }
        for ip in [
            "93.184.216.34",
            "1.1.1.1",
            "2606:4700:4700::1111",
            "64:ff9b::808:808",
        ] {
            assert!(
                check_ip(ip.parse().unwrap(), false).is_ok(),
                "{ip} should be allowed"
            );
        }
        assert!(check_ip("127.0.0.1".parse().unwrap(), true).is_ok());
        assert!(check_ip("10.0.0.1".parse().unwrap(), true).is_err());
    }

    #[test]
    fn allowlist_matching() {
        let l = vec!["api.example.com".to_string(), "*.github.com".to_string()];
        assert!(host_allowed("api.example.com", &l));
        assert!(host_allowed("API.EXAMPLE.COM.", &l));
        assert!(host_allowed("raw.github.com", &l));
        assert!(!host_allowed("github.com", &l));
        assert!(!host_allowed("evilgithub.com", &l));
        assert!(!host_allowed("api.example.com.evil.io", &l));
    }

    #[test]
    fn validate_target_rules() {
        let p = policy(&[
            "api.example.com",
            "127.0.0.1",
            "169.254.169.254",
            "[::1]",
            "::1",
        ]);
        let v = |u: &str| validate_target(&Url::parse(u).unwrap(), &p);
        assert!(v("https://api.example.com/x").is_ok());
        assert!(matches!(
            v("ftp://api.example.com/"),
            Err(ToolError::Denied(_))
        ));
        assert!(matches!(
            v("https://u:p@api.example.com/"),
            Err(ToolError::Denied(_))
        ));
        assert!(matches!(v("https://other.com/"), Err(ToolError::Denied(_))));
        assert!(matches!(v("http://127.0.0.1/"), Err(ToolError::Denied(_))));
        assert!(matches!(v("http://0x7f.0.0.1/"), Err(ToolError::Denied(_))));
        assert!(matches!(
            v("http://169.254.169.254/latest/meta-data"),
            Err(ToolError::Denied(_))
        ));
        assert!(matches!(v("http://[::1]/"), Err(ToolError::Denied(_))));
        assert!(matches!(
            validate_target(
                &Url::parse("https://api.example.com").unwrap(),
                &policy(&[])
            ),
            Err(ToolError::Denied(_))
        ));
    }

    #[tokio::test]
    async fn localhost_name_is_refused_after_dns() {
        let p = policy(&["localhost"]);
        let e = fetch(&json!({"url": "http://localhost:9/"}), &p)
            .await
            .unwrap_err();
        assert!(matches!(e, ToolError::Denied(_)), "{e:?}");
    }

    #[test]
    fn header_rules() {
        assert!(build_headers(&json!({"headers": {"Host": "x"}})).is_err());
        assert!(build_headers(&json!({"headers": {"Proxy-Authorization": "x"}})).is_err());
        assert!(build_headers(&json!({"headers": {"Accept": "application/json"}})).is_ok());
    }
}
