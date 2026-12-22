//! ingress: AgentLoom's edge for signed webhooks and SSE fan-out.
//! See README.md and docs/CONTRACTS.md v2 §D.

pub mod api;
pub mod app;
pub mod config;
pub mod hub;
pub mod metrics;
pub mod ratelimit;
pub mod signature;
pub mod store;
pub mod streamid;
pub mod telemetry;
pub mod triggers;

pub use app::{AppState, router};
pub use config::Config;
