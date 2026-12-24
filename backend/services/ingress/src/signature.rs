//! Webhook signing (CONTRACTS v2 §D, refined in DISCUSSION "Rust dev (ingress)").
//!
//! The sender computes `HMAC-SHA256(secret, "{timestamp}.{raw_body}")` and sends
//! `X-AgentLoom-Signature: sha256=<hex>` and `X-AgentLoom-Timestamp: <unix seconds>`.
//! The timestamp is inside the MAC so a captured request cannot be replayed later with a
//! fresh timestamp (a MAC over the body alone would make the skew check worthless).

use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum SigError {
    #[error("missing signature or timestamp header")]
    Missing,
    #[error("malformed signature or timestamp header")]
    Malformed,
    #[error("timestamp outside the allowed skew")]
    Stale,
    #[error("signature mismatch")]
    Mismatch,
}

/// `sha256=<hex>` for `body` signed at `timestamp`. Used by tests and documented for senders.
pub fn sign(secret: &[u8], timestamp: i64, body: &[u8]) -> String {
    format!("sha256={}", hex::encode(mac(secret, timestamp, body)))
}

fn mac(secret: &[u8], timestamp: i64, body: &[u8]) -> [u8; 32] {
    let mut m = HmacSha256::new_from_slice(secret).expect("HMAC takes any key length");
    m.update(timestamp.to_string().as_bytes());
    m.update(b".");
    m.update(body);
    m.finalize().into_bytes().into()
}

/// Verify headers against the raw body. `now` is unix seconds; `max_skew_s` both directions.
pub fn verify(
    secret: &[u8],
    signature_header: Option<&str>,
    timestamp_header: Option<&str>,
    body: &[u8],
    now: i64,
    max_skew_s: i64,
) -> Result<(), SigError> {
    let (Some(sig), Some(ts)) = (signature_header, timestamp_header) else {
        return Err(SigError::Missing);
    };
    let ts = ts.trim();
    if ts.is_empty() || !ts.bytes().all(|c| c.is_ascii_digit()) {
        return Err(SigError::Malformed);
    }
    let ts: i64 = ts.parse().map_err(|_| SigError::Malformed)?;
    let hex_sig = sig
        .trim()
        .strip_prefix("sha256=")
        .ok_or(SigError::Malformed)?;
    let mut given = [0u8; 32];
    hex::decode_to_slice(hex_sig, &mut given).map_err(|_| SigError::Malformed)?;
    // Skew first: cheap, and a stale request is refused whatever its MAC.
    if (now - ts).abs() > max_skew_s {
        return Err(SigError::Stale);
    }
    if bool::from(mac(secret, ts, body).ct_eq(&given)) {
        Ok(())
    } else {
        Err(SigError::Mismatch)
    }
}

/// Key used for deduplication, scoped to one trigger, always 64 hex chars (bounded length,
/// safe in Valkey key names). With a delivery id the key is stable forever (the sender
/// promises the id is unique). Without one it is the body hash plus the dedupe-window bucket,
/// so the API's permanent idempotency key does not swallow an identical body sent hours later.
pub fn dedupe_key(
    trigger_id: &str,
    delivery: Option<&str>,
    body: &[u8],
    now: i64,
    window_s: u64,
) -> String {
    let mut h = Sha256::new();
    h.update(trigger_id.as_bytes());
    match delivery.map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => {
            h.update(b"\0delivery\0");
            h.update(d.as_bytes());
        }
        None => {
            let bucket = now.max(0) as u64 / window_s.max(1);
            h.update(b"\0body\0");
            h.update(bucket.to_string().as_bytes());
            h.update(b"\0");
            h.update(Sha256::digest(body));
        }
    }
    hex::encode(h.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &[u8] = b"whsec-test-change-me";
    const NOW: i64 = 1_766_400_000;

    #[test]
    fn sign_matches_known_vector() {
        // printf '1766400000.{"a":1}' | openssl dgst -sha256 -hmac 'whsec-test-change-me'
        let s = sign(SECRET, NOW, br#"{"a":1}"#);
        assert!(s.starts_with("sha256="));
        assert_eq!(s.len(), 7 + 64);
        let mut m = HmacSha256::new_from_slice(SECRET).unwrap();
        m.update(b"1766400000.{\"a\":1}");
        assert_eq!(
            s,
            format!("sha256={}", hex::encode(m.finalize().into_bytes()))
        );
    }

    #[test]
    fn valid_signature_passes() {
        let body = br#"{"event":"push"}"#;
        let sig = sign(SECRET, NOW, body);
        assert_eq!(
            verify(SECRET, Some(&sig), Some("1766400000"), body, NOW + 10, 300),
            Ok(())
        );
        // Upper-case hex is accepted too.
        let upper = format!("sha256={}", sig[7..].to_ascii_uppercase());
        assert_eq!(
            verify(SECRET, Some(&upper), Some("1766400000"), body, NOW, 300),
            Ok(())
        );
    }

    #[test]
    fn tampered_body_or_wrong_secret_fails() {
        let sig = sign(SECRET, NOW, b"hello");
        assert_eq!(
            verify(SECRET, Some(&sig), Some("1766400000"), b"hellO", NOW, 300),
            Err(SigError::Mismatch)
        );
        assert_eq!(
            verify(b"other", Some(&sig), Some("1766400000"), b"hello", NOW, 300),
            Err(SigError::Mismatch)
        );
    }

    #[test]
    fn timestamp_is_part_of_the_mac() {
        let sig = sign(SECRET, NOW, b"hello");
        // Same body, fresh timestamp: a replay with a rewritten timestamp must fail.
        assert_eq!(
            verify(
                SECRET,
                Some(&sig),
                Some("1766400100"),
                b"hello",
                NOW + 100,
                300
            ),
            Err(SigError::Mismatch)
        );
    }

    #[test]
    fn skew_is_checked_both_ways() {
        let sig = sign(SECRET, NOW, b"x");
        assert_eq!(
            verify(SECRET, Some(&sig), Some("1766400000"), b"x", NOW + 300, 300),
            Ok(())
        );
        assert_eq!(
            verify(SECRET, Some(&sig), Some("1766400000"), b"x", NOW + 301, 300),
            Err(SigError::Stale)
        );
        assert_eq!(
            verify(SECRET, Some(&sig), Some("1766400000"), b"x", NOW - 301, 300),
            Err(SigError::Stale)
        );
    }

    #[test]
    fn missing_and_malformed_headers() {
        let sig = sign(SECRET, NOW, b"x");
        assert_eq!(
            verify(SECRET, None, Some("1766400000"), b"x", NOW, 300),
            Err(SigError::Missing)
        );
        assert_eq!(
            verify(SECRET, Some(&sig), None, b"x", NOW, 300),
            Err(SigError::Missing)
        );
        for bad in ["md5=abcd", "sha256=zz", "sha256=", "abc", "sha256=abcd"] {
            assert_eq!(
                verify(SECRET, Some(bad), Some("1766400000"), b"x", NOW, 300),
                Err(SigError::Malformed),
                "{bad}"
            );
        }
        for bad in ["", "abc", "1.5", "-", "99999999999999999999999"] {
            assert_eq!(
                verify(SECRET, Some(&sig), Some(bad), b"x", NOW, 300),
                Err(SigError::Malformed),
                "{bad}"
            );
        }
    }

    #[test]
    fn dedupe_key_uses_delivery_id_when_present() {
        let a = dedupe_key("t1", Some("d-1"), b"body-a", NOW, 900);
        let b = dedupe_key("t1", Some("d-1"), b"body-b", NOW + 86_400, 900);
        assert_eq!(a, b, "delivery id wins over body and time");
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(
            a,
            dedupe_key("t2", Some("d-1"), b"body-a", NOW, 900),
            "scoped per trigger"
        );
        assert_ne!(a, dedupe_key("t1", Some("d-2"), b"body-a", NOW, 900));
    }

    #[test]
    fn dedupe_key_falls_back_to_body_hash_per_window() {
        let base = NOW - NOW % 900;
        let a = dedupe_key("t1", None, b"same", base, 900);
        assert_eq!(a, dedupe_key("t1", None, b"same", base + 899, 900));
        assert_ne!(
            a,
            dedupe_key("t1", None, b"same", base + 900, 900),
            "new window, new key"
        );
        assert_ne!(a, dedupe_key("t1", None, b"other", base, 900));
        // Blank delivery header behaves as absent.
        assert_eq!(a, dedupe_key("t1", Some("  "), b"same", base, 900));
        // A zero window never divides by zero.
        assert_eq!(dedupe_key("t1", None, b"same", base, 0).len(), 64);
    }
}
