//! Valkey access: webhook dedupe + rate limit (one atomic Lua call), replay guard, and the
//! connections the SSE readers use.
//!
//! Key layout (hash tag = tenant, so every key of one webhook call lives in one cluster slot):
//! - `al:ing:{<tenant>}:rl`                         token bucket (hash: t, ts)
//! - `al:ing:{<tenant>}:dd:<trigger>:<dedupe_key>`  `~pending:<uuid>` while in flight, then the run id
//! - `al:ing:{<tenant>}:sig:<trigger>:<sig hex>`    dedupe key first seen with this signature

use crate::streamid::StreamId;
use redis::aio::{ConnectionManager, ConnectionManagerConfig, MultiplexedConnection};
use redis::{AsyncConnectionConfig, Client, ErrorKind, RedisError, RedisResult, Script, Value};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::OnceCell;

pub const PENDING_PREFIX: &str = "~pending:";

/// Dedupe lookup + token bucket + pending marker in one round trip. Uses the server clock.
/// Returns {0, remaining} claimed | {1, existing value} duplicate | {2, retry_after_ms} limited.
const CLAIM_LUA: &str = r#"
local v = redis.call('GET', KEYS[1])
if v then return {1, v} end
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2]) / 60000.0
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local b = redis.call('HMGET', KEYS[2], 't', 'ts')
local tokens = tonumber(b[1])
local ts = tonumber(b[2])
if tokens == nil or ts == nil then tokens = cap; ts = now end
if now > ts then
  tokens = math.min(cap, tokens + (now - ts) * rate)
  ts = now
end
local ttl = math.ceil(cap / rate) + 1000
if tokens < 1 then
  redis.call('HSET', KEYS[2], 't', tostring(tokens), 'ts', tostring(ts))
  redis.call('PEXPIRE', KEYS[2], ttl)
  local wait = math.ceil((1 - tokens) / rate)
  if wait < 1 then wait = 1 end
  return {2, tostring(wait)}
end
tokens = tokens - 1
redis.call('HSET', KEYS[2], 't', tostring(tokens), 'ts', tostring(ts))
redis.call('PEXPIRE', KEYS[2], ttl)
redis.call('SET', KEYS[1], ARGV[3], 'PX', ARGV[4])
return {0, tostring(math.floor(tokens))}
"#;

/// Delete the key only if it still holds our pending marker.
const RELEASE_LUA: &str = r#"
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
"#;

#[derive(Debug, PartialEq, Eq)]
pub enum Claim {
    Claimed {
        remaining: u64,
    },
    /// The first delivery already produced this run.
    Duplicate(String),
    /// The first delivery is still in flight (no run id yet).
    Pending,
    Limited {
        retry_after_ms: u64,
    },
}

pub struct Keys {
    pub dedupe: String,
    pub bucket: String,
}

/// Tenant ids are uuids; anything else is hashed so it cannot break the `{...}` hash tag.
fn tag(tenant_id: &str) -> String {
    if !tenant_id.is_empty()
        && tenant_id.len() <= 64
        && tenant_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        tenant_id.to_string()
    } else {
        hex::encode(Sha256::digest(tenant_id.as_bytes()))
    }
}

pub fn keys(tenant_id: &str, trigger_id: &str, dedupe_key: &str) -> Keys {
    let t = tag(tenant_id);
    Keys {
        dedupe: format!("al:ing:{{{t}}}:dd:{trigger_id}:{dedupe_key}"),
        bucket: format!("al:ing:{{{t}}}:rl"),
    }
}

pub fn sig_key(tenant_id: &str, trigger_id: &str, sig_hex: &str) -> String {
    format!("al:ing:{{{}}}:sig:{trigger_id}:{sig_hex}", tag(tenant_id))
}

pub fn events_key(run_id: &str) -> String {
    format!("al:events:{run_id}")
}

pub struct Store {
    client: Client,
    conn: OnceCell<ConnectionManager>,
    claim: Script,
    release: Script,
    block_timeout: Duration,
    /// Hard cap for one short command, connect included.
    op_timeout: Duration,
    /// Circuit breaker: after a failure, short commands fail at once until this instant, so a
    /// Valkey outage costs each webhook microseconds instead of a connect timeout.
    open_until: Mutex<Option<Instant>>,
    cooldown: Duration,
}

impl Store {
    /// Does not connect: the first command does, so the process starts while Valkey is down
    /// (readiness reports it).
    pub fn new(redis_url: &str, sse_block: Duration) -> RedisResult<Self> {
        Self::with_timeouts(
            redis_url,
            sse_block,
            Duration::from_millis(500),
            Duration::from_secs(1),
        )
    }

    /// Like [`Store::new`], trusting `ca_pem` (PEM bytes) for a `rediss://` server certificate.
    pub fn with_ca(
        redis_url: &str,
        sse_block: Duration,
        ca_pem: Option<Vec<u8>>,
    ) -> RedisResult<Self> {
        let mut s = Self::new(redis_url, sse_block)?;
        if let Some(root_cert) = ca_pem {
            s.client = Client::build_with_tls(
                redis_url,
                redis::TlsCertificates {
                    client_tls: None,
                    root_cert: Some(root_cert),
                },
            )?;
        }
        Ok(s)
    }

    /// True when the connection is TLS (`rediss://`).
    pub fn is_tls(&self) -> bool {
        matches!(
            self.client.get_connection_info().addr,
            redis::ConnectionAddr::TcpTls { .. }
        )
    }

    pub fn with_timeouts(
        redis_url: &str,
        sse_block: Duration,
        op_timeout: Duration,
        cooldown: Duration,
    ) -> RedisResult<Self> {
        Ok(Self {
            client: Client::open(redis_url)?,
            conn: OnceCell::new(),
            claim: Script::new(CLAIM_LUA),
            release: Script::new(RELEASE_LUA),
            block_timeout: sse_block + Duration::from_secs(5),
            op_timeout,
            open_until: Mutex::new(None),
            cooldown,
        })
    }

    /// Run one short command with the timeout and circuit breaker.
    async fn guarded<T, F>(&self, fut: F) -> RedisResult<T>
    where
        F: Future<Output = RedisResult<T>>,
    {
        if let Some(until) = *self.open_until.lock().expect("breaker lock")
            && Instant::now() < until
        {
            return Err(RedisError::from((
                ErrorKind::IoError,
                "valkey unavailable (circuit open)",
            )));
        }
        let res = match tokio::time::timeout(self.op_timeout, fut).await {
            Ok(r) => r,
            Err(_) => Err(RedisError::from((ErrorKind::IoError, "valkey timeout"))),
        };
        let mut b = self.open_until.lock().expect("breaker lock");
        match &res {
            // A script/command error is an answer, so Valkey is up.
            Err(e)
                if e.is_io_error()
                    || e.is_timeout()
                    || e.is_connection_dropped()
                    || e.is_connection_refusal() =>
            {
                *b = Some(Instant::now() + self.cooldown)
            }
            _ => *b = None,
        }
        res
    }

    /// Shared multiplexed connection for short commands (never for `XREAD BLOCK`).
    /// Reconnects are bounded by `guarded`'s timeout, not the crate's long default backoff.
    async fn conn(&self) -> RedisResult<ConnectionManager> {
        self.conn
            .get_or_try_init(|| async {
                let cfg = ConnectionManagerConfig::new()
                    .set_connection_timeout(Duration::from_secs(1))
                    .set_response_timeout(Duration::from_secs(2))
                    .set_factor(2)
                    .set_max_delay(500)
                    .set_number_of_retries(1);
                ConnectionManager::new_with_config(self.client.clone(), cfg).await
            })
            .await
            .cloned()
    }

    /// A dedicated connection for one blocking stream reader: a `BLOCK` on the shared
    /// connection would stall every other command queued behind it.
    pub async fn blocking_conn(&self) -> RedisResult<MultiplexedConnection> {
        let cfg = AsyncConnectionConfig::new()
            .set_connection_timeout(Duration::from_secs(2))
            .set_response_timeout(self.block_timeout);
        self.client
            .get_multiplexed_async_connection_with_config(&cfg)
            .await
    }

    pub async fn ping(&self) -> RedisResult<()> {
        self.guarded(async {
            let mut c = self.conn().await?;
            redis::cmd("PING").query_async::<String>(&mut c).await?;
            Ok(())
        })
        .await
    }

    /// Remember which dedupe key first came with this signature. Returns the earlier key when
    /// the same signed request comes back (a replay with a rewritten delivery header).
    pub async fn replay_guard(
        &self,
        sig_key: &str,
        dedupe_key: &str,
        ttl: Duration,
    ) -> RedisResult<Option<String>> {
        self.guarded(async {
            let mut c = self.conn().await?;
            redis::cmd("SET")
                .arg(sig_key)
                .arg(dedupe_key)
                .arg("NX")
                .arg("GET")
                .arg("PX")
                .arg(ttl.as_millis().max(1) as u64)
                .query_async(&mut c)
                .await
        })
        .await
    }

    pub async fn claim(
        &self,
        keys: &Keys,
        capacity: u32,
        per_min: u32,
        marker: &str,
        pending_ttl: Duration,
    ) -> RedisResult<Claim> {
        self.guarded(async {
            let mut c = self.conn().await?;
            let (code, val): (i64, String) = self
                .claim
                .key(&keys.dedupe)
                .key(&keys.bucket)
                .arg(capacity)
                .arg(per_min)
                .arg(marker)
                .arg(pending_ttl.as_millis().max(1) as u64)
                .invoke_async(&mut c)
                .await?;
            Ok(match code {
                0 => Claim::Claimed {
                    remaining: val.parse().unwrap_or(0),
                },
                1 if val.starts_with(PENDING_PREFIX) => Claim::Pending,
                1 => Claim::Duplicate(val),
                _ => Claim::Limited {
                    retry_after_ms: val.parse().unwrap_or(1_000),
                },
            })
        })
        .await
    }

    pub async fn get(&self, key: &str) -> RedisResult<Option<String>> {
        self.guarded(async {
            let mut c = self.conn().await?;
            redis::cmd("GET").arg(key).query_async(&mut c).await
        })
        .await
    }

    /// Store the run id for the rest of the dedupe window (replaces the pending marker).
    pub async fn complete(&self, key: &str, run_id: &str, ttl: Duration) -> RedisResult<()> {
        self.guarded(async {
            let mut c = self.conn().await?;
            redis::cmd("SET")
                .arg(key)
                .arg(run_id)
                .arg("PX")
                .arg(ttl.as_millis().max(1) as u64)
                .query_async::<()>(&mut c)
                .await
        })
        .await
    }

    /// Free the key after a failed fire so the sender's retry is not answered "pending".
    pub async fn release(&self, key: &str, marker: &str) -> RedisResult<()> {
        self.guarded(async {
            let mut c = self.conn().await?;
            self.release
                .key(key)
                .arg(marker)
                .invoke_async::<i64>(&mut c)
                .await
                .map(|_| ())
        })
        .await
    }

    /// Newest id in the stream, or 0-0 when it is empty or missing.
    pub async fn last_id(&self, stream: &str) -> RedisResult<StreamId> {
        self.guarded(async {
            let mut c = self.conn().await?;
            let v: Value = redis::cmd("XREVRANGE")
                .arg(stream)
                .arg("+")
                .arg("-")
                .arg("COUNT")
                .arg(1)
                .query_async(&mut c)
                .await?;
            Ok(parse_entries(v)
                .into_iter()
                .next()
                .map_or(StreamId::ZERO, |(id, _)| id))
        })
        .await
    }

    /// Entries strictly after `after`, oldest first, at most `count`.
    pub async fn range_after(
        &self,
        stream: &str,
        after: StreamId,
        count: usize,
    ) -> RedisResult<Vec<(StreamId, String)>> {
        self.guarded(async {
            let mut c = self.conn().await?;
            let start = if after == StreamId::ZERO {
                "-".to_string()
            } else {
                format!("({after}")
            };
            let v: Value = redis::cmd("XRANGE")
                .arg(stream)
                .arg(start)
                .arg("+")
                .arg("COUNT")
                .arg(count)
                .query_async(&mut c)
                .await?;
            Ok(parse_entries(v))
        })
        .await
    }
}

/// `XREAD BLOCK` on a dedicated connection. Empty vec on timeout.
pub async fn xread_block(
    conn: &mut MultiplexedConnection,
    stream: &str,
    after: StreamId,
    block: Duration,
    count: usize,
) -> RedisResult<Vec<(StreamId, String)>> {
    let v: Value = redis::cmd("XREAD")
        .arg("COUNT")
        .arg(count)
        .arg("BLOCK")
        .arg(block.as_millis() as u64)
        .arg("STREAMS")
        .arg(stream)
        .arg(after.to_string())
        .query_async(conn)
        .await?;
    // Reply: [[stream, [entries...]]] (RESP2) or {stream: [entries]} (RESP3), or nil.
    let entries = match v {
        Value::Array(streams) => streams
            .into_iter()
            .filter_map(|s| match s {
                Value::Array(mut kv) if kv.len() == 2 => kv.pop(),
                _ => None,
            })
            .next(),
        Value::Map(m) => m.into_iter().map(|(_, e)| e).next(),
        _ => None,
    };
    Ok(entries.map(parse_entries).unwrap_or_default())
}

/// Parse `[[id, [field, value, ...]], ...]` keeping the `data` field (the API/engine write
/// one field `data` holding a JSON object). Entries without it keep an empty string.
fn parse_entries(v: Value) -> Vec<(StreamId, String)> {
    let Value::Array(items) = v else {
        return Vec::new();
    };
    let text = |v: &Value| match v {
        Value::BulkString(b) => Some(String::from_utf8_lossy(b).into_owned()),
        Value::SimpleString(s) => Some(s.clone()),
        _ => None,
    };
    items
        .into_iter()
        .filter_map(|item| {
            let Value::Array(pair) = item else {
                return None;
            };
            let id = StreamId::parse(&text(pair.first()?)?)?;
            let data = match pair.get(1) {
                Some(Value::Array(fields)) => fields
                    .chunks(2)
                    .find(|kv| kv.len() == 2 && text(&kv[0]).as_deref() == Some("data"))
                    .and_then(|kv| text(&kv[1]))
                    .unwrap_or_default(),
                Some(Value::Map(m)) => m
                    .iter()
                    .find(|(k, _)| text(k).as_deref() == Some("data"))
                    .and_then(|(_, v)| text(v))
                    .unwrap_or_default(),
                _ => String::new(),
            };
            Some((id, data))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_share_one_hash_tag_per_tenant() {
        let k = keys("11111111-2222-3333-4444-555555555555", "trg", "abc");
        assert_eq!(
            k.dedupe,
            "al:ing:{11111111-2222-3333-4444-555555555555}:dd:trg:abc"
        );
        assert_eq!(k.bucket, "al:ing:{11111111-2222-3333-4444-555555555555}:rl");
        // A tenant id with braces cannot break out of the hash tag.
        let k = keys("a}b{c", "trg", "abc");
        assert!(!k.bucket[8..].contains("}b{"), "{}", k.bucket);
        assert_eq!(k.bucket.len(), "al:ing:{}:rl".len() + 64);
    }

    #[test]
    fn parses_stream_entries() {
        let b = |s: &str| Value::BulkString(s.as_bytes().to_vec());
        let v = Value::Array(vec![
            Value::Array(vec![
                b("1-0"),
                Value::Array(vec![b("other"), b("x"), b("data"), b(r#"{"type":"step"}"#)]),
            ]),
            Value::Array(vec![b("2-5"), Value::Array(vec![b("nope"), b("y")])]),
            Value::Array(vec![b("garbage"), Value::Array(vec![])]),
        ]);
        let got = parse_entries(v);
        assert_eq!(
            got,
            vec![
                (StreamId { ms: 1, seq: 0 }, r#"{"type":"step"}"#.to_string()),
                (StreamId { ms: 2, seq: 5 }, String::new()),
            ]
        );
    }
}
