//! Trigger cache: 60 s TTL, short negative cache for unknown ids, and stale-if-error so a
//! brief API outage does not drop webhooks for triggers we saw recently.

use crate::api::{ApiClient, LookupError, Trigger};
use dashmap::DashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::warn;

const MAX_ENTRIES: usize = 100_000;

struct Entry {
    /// `None` = the API said 404.
    value: Option<Arc<Trigger>>,
    fetched: Instant,
}

pub struct TriggerCache {
    map: DashMap<String, Entry>,
    ttl: Duration,
    negative_ttl: Duration,
    stale_ttl: Duration,
}

pub enum Lookup {
    Found(Arc<Trigger>),
    NotFound,
    Unavailable(String),
}

impl TriggerCache {
    pub fn new(ttl: Duration, negative_ttl: Duration, stale_ttl: Duration) -> Self {
        Self {
            map: DashMap::new(),
            ttl,
            negative_ttl,
            stale_ttl,
        }
    }

    pub async fn get(&self, api: &ApiClient, id: &str, request_id: &str) -> Lookup {
        if let Some(e) = self.map.get(id) {
            let age = e.fetched.elapsed();
            match &e.value {
                Some(t) if age < self.ttl => return Lookup::Found(t.clone()),
                None if age < self.negative_ttl => return Lookup::NotFound,
                _ => {}
            }
        }
        match api.get_trigger(id, request_id).await {
            Ok(t) => {
                let t = Arc::new(t);
                self.put(id, Some(t.clone()));
                Lookup::Found(t)
            }
            Err(LookupError::NotFound) => {
                self.put(id, None);
                Lookup::NotFound
            }
            Err(LookupError::Unavailable(why)) => {
                if let Some(e) = self.map.get(id)
                    && let Some(t) = &e.value
                    && e.fetched.elapsed() < self.stale_ttl
                {
                    warn!(trigger_id = id, error = %why, "API unavailable, using cached trigger");
                    return Lookup::Found(t.clone());
                }
                Lookup::Unavailable(why)
            }
        }
    }

    pub fn invalidate(&self, id: &str) {
        self.map.remove(id);
    }

    fn put(&self, id: &str, value: Option<Arc<Trigger>>) {
        if self.map.len() >= MAX_ENTRIES {
            let keep = self.stale_ttl;
            self.map.retain(|_, e| e.fetched.elapsed() < keep);
            if self.map.len() >= MAX_ENTRIES {
                self.map.clear();
            }
        }
        self.map.insert(
            id.to_string(),
            Entry {
                value,
                fetched: Instant::now(),
            },
        );
    }

    /// Drop entries too old to be used even as stale copies (called periodically).
    pub fn sweep(&self) {
        let keep = self.stale_ttl.max(self.ttl);
        self.map.retain(|_, e| e.fetched.elapsed() < keep);
    }
}
