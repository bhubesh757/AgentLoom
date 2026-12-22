//! SSE fan-out: one Valkey reader per run on this pod, shared by every subscriber of that run
//! through a `tokio::sync::broadcast` channel.
//!
//! Gap-free join: a subscriber takes its broadcast receiver first, waits until the reader has
//! fixed its start id S, then reads history from Valkey (`XRANGE`, everything up to now, which
//! includes all ids <= S). The reader only broadcasts ids > S, so history + live covers every
//! event; overlap is dropped by comparing stream ids. A subscriber that falls behind the
//! broadcast buffer catches up from Valkey the same way.

use crate::metrics::Metrics;
use crate::store::{self, Store, events_key};
use crate::streamid::StreamId;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, watch};
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

#[derive(Debug)]
pub struct Event {
    pub id: StreamId,
    /// SSE `event:` name = the JSON `type` field (`step|status|approval|done`), else `message`.
    pub kind: String,
    /// The `data` field exactly as stored (a JSON object).
    pub data: String,
}

impl Event {
    pub fn from_entry(id: StreamId, data: String) -> Self {
        let kind = serde_json::from_str::<serde_json::Value>(&data)
            .ok()
            .and_then(|v| v.get("type").and_then(|t| t.as_str()).map(str::to_string))
            .filter(|t| !t.is_empty() && t.len() <= 64 && !t.contains(['\n', '\r']))
            .unwrap_or_else(|| "message".to_string());
        Self { id, kind, data }
    }

    pub fn is_done(&self) -> bool {
        self.kind == "done"
    }
}

struct RunHub {
    tx: broadcast::Sender<Arc<Event>>,
    /// Set once by the reader: the id it starts reading after.
    start: watch::Receiver<Option<StreamId>>,
    cancel: CancellationToken,
}

struct Slot {
    hub: Arc<RunHub>,
    subscribers: usize,
}

pub struct Hubs {
    map: Mutex<HashMap<String, Slot>>,
    store: Arc<Store>,
    metrics: Arc<Metrics>,
    block: Duration,
    buffer: usize,
    max_runs: usize,
    shutdown: CancellationToken,
}

#[derive(Debug)]
pub struct Full;

/// A live subscription. Dropping it releases the run's reader when it was the last one.
pub struct Subscription {
    pub rx: broadcast::Receiver<Arc<Event>>,
    start: watch::Receiver<Option<StreamId>>,
    run_id: String,
    hubs: Arc<Hubs>,
}

impl Subscription {
    /// Wait for the shared reader to fix its start id (returns at once if already known).
    pub async fn started(&mut self) -> Option<StreamId> {
        self.start
            .wait_for(Option::is_some)
            .await
            .ok()
            .and_then(|v| *v)
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.hubs.release(&self.run_id);
    }
}

impl Hubs {
    pub fn new(
        store: Arc<Store>,
        metrics: Arc<Metrics>,
        block: Duration,
        buffer: usize,
        max_runs: usize,
        shutdown: CancellationToken,
    ) -> Arc<Self> {
        Arc::new(Self {
            map: Mutex::new(HashMap::new()),
            store,
            metrics,
            block,
            buffer: buffer.max(16),
            max_runs,
            shutdown,
        })
    }

    pub fn active_runs(&self) -> usize {
        self.map.lock().expect("hub lock").len()
    }

    pub fn subscribe(self: &Arc<Self>, run_id: &str) -> Result<Subscription, Full> {
        let mut map = self.map.lock().expect("hub lock");
        if let Some(slot) = map.get_mut(run_id) {
            slot.subscribers += 1;
            return Ok(Subscription {
                rx: slot.hub.tx.subscribe(),
                start: slot.hub.start.clone(),
                run_id: run_id.to_string(),
                hubs: self.clone(),
            });
        }
        if map.len() >= self.max_runs {
            return Err(Full);
        }
        let (tx, rx) = broadcast::channel(self.buffer);
        let (start_tx, start_rx) = watch::channel(None);
        let cancel = self.shutdown.child_token();
        let hub = Arc::new(RunHub {
            tx: tx.clone(),
            start: start_rx.clone(),
            cancel: cancel.clone(),
        });
        map.insert(
            run_id.to_string(),
            Slot {
                hub,
                subscribers: 1,
            },
        );
        self.metrics.sse_active_runs.set(map.len() as i64);
        drop(map);
        tokio::spawn(reader(
            self.store.clone(),
            self.metrics.clone(),
            run_id.to_string(),
            tx,
            start_tx,
            cancel,
            self.block,
        ));
        Ok(Subscription {
            rx,
            start: start_rx,
            run_id: run_id.to_string(),
            hubs: self.clone(),
        })
    }

    fn release(&self, run_id: &str) {
        let mut map = self.map.lock().expect("hub lock");
        let last = match map.get_mut(run_id) {
            Some(slot) => {
                slot.subscribers -= 1;
                slot.subscribers == 0
            }
            None => false,
        };
        if last && let Some(slot) = map.remove(run_id) {
            slot.hub.cancel.cancel();
            debug!(run_id, "last subscriber left, reader stopped");
        }
        self.metrics.sse_active_runs.set(map.len() as i64);
    }
}

/// The one Valkey reader for a run. Stops on cancel (last subscriber left or shutdown) or
/// after broadcasting `done`. Valkey errors are retried with backoff; subscribers keep their
/// heartbeats meanwhile.
async fn reader(
    store: Arc<Store>,
    metrics: Arc<Metrics>,
    run_id: String,
    tx: broadcast::Sender<Arc<Event>>,
    start_tx: watch::Sender<Option<StreamId>>,
    cancel: CancellationToken,
    block: Duration,
) {
    let key = events_key(&run_id);
    let mut failures = 0u32;
    let pause = |failures: u32| {
        crate::api::backoff(
            failures.min(6),
            Duration::from_millis(100),
            Duration::from_secs(5),
        )
    };
    // Fix the start id first: everything up to it is history, everything after is live.
    let mut last = loop {
        tokio::select! {
            _ = cancel.cancelled() => return,
            r = store.last_id(&key) => match r {
                Ok(id) => break id,
                Err(e) => {
                    metrics.valkey_errors.with_label_values(&["xrevrange"]).inc();
                    warn!(run_id, error = %e, "stream reader cannot start, retrying");
                    failures += 1;
                    tokio::select! { _ = cancel.cancelled() => return, _ = tokio::time::sleep(pause(failures)) => {} }
                }
            }
        }
    };
    let _ = start_tx.send(Some(last));
    let mut conn = None;
    failures = 0;
    loop {
        if conn.is_none() {
            tokio::select! {
                _ = cancel.cancelled() => return,
                r = store.blocking_conn() => match r {
                    Ok(c) => conn = Some(c),
                    Err(e) => {
                        metrics.valkey_errors.with_label_values(&["connect"]).inc();
                        warn!(run_id, error = %e, "stream reader cannot connect, retrying");
                        failures += 1;
                        tokio::select! { _ = cancel.cancelled() => return, _ = tokio::time::sleep(pause(failures)) => {} }
                        continue;
                    }
                }
            }
        }
        let c = conn.as_mut().expect("connection");
        // Cancelling drops the in-flight XREAD and its dedicated connection with it.
        let res = tokio::select! {
            _ = cancel.cancelled() => return,
            r = store::xread_block(c, &key, last, block, 200) => r,
        };
        match res {
            Ok(entries) => {
                failures = 0;
                for (id, data) in entries {
                    last = id;
                    metrics.sse_events.inc();
                    let ev = Arc::new(Event::from_entry(id, data));
                    let done = ev.is_done();
                    // No receivers is fine: a subscriber may be between join and history read.
                    let _ = tx.send(ev);
                    if done {
                        return;
                    }
                }
            }
            Err(e) => {
                metrics.valkey_errors.with_label_values(&["xread"]).inc();
                warn!(run_id, error = %e, "stream read failed, reconnecting");
                conn = None;
                failures += 1;
                tokio::select! { _ = cancel.cancelled() => return, _ = tokio::time::sleep(pause(failures)) => {} }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_kind_comes_from_type_field() {
        let e = Event::from_entry(
            StreamId::ZERO,
            r#"{"type":"done","status":"succeeded"}"#.into(),
        );
        assert_eq!(e.kind, "done");
        assert!(e.is_done());
        for bad in ["not json", r#"{"type":5}"#, r#"{"type":"a\nb"}"#, "{}"] {
            assert_eq!(
                Event::from_entry(StreamId::ZERO, bad.into()).kind,
                "message",
                "{bad}"
            );
        }
    }
}
