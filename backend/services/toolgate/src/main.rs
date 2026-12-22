use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use toolgate::{AppState, Config, router, telemetry};
use tracing::{error, info};

#[tokio::main]
async fn main() {
    let cfg = match Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("toolgate: config error: {e}");
            std::process::exit(2);
        }
    };
    let _guard = telemetry::init(&cfg);
    if cfg.service_token == "change-me" {
        tracing::warn!(
            "TG_SERVICE_TOKEN is the placeholder value; set a real secret outside local dev"
        );
    }
    let state = AppState::new(cfg.clone());
    info!(
        port = cfg.port,
        tools = state.registry.ids().len(),
        allowlist = ?cfg.http_allowlist,
        rate_limit_per_min = cfg.rate_limit_per_min,
        "toolgate starting"
    );

    // Keep the rate-limit table bounded.
    let sweeper = state.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        loop {
            tick.tick().await;
            sweeper.limiter.sweep(Instant::now());
        }
    });

    let addr = std::net::SocketAddr::from(([0, 0, 0, 0], cfg.port));
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            error!(%addr, error = %e, "bind failed");
            std::process::exit(1);
        }
    };
    let drain = state.clone();
    let shutdown = async move {
        shutdown_signal().await;
        // Fail readiness first so the Service stops routing here, then drain in-flight calls.
        drain.ready.store(false, Ordering::Relaxed);
        info!("shutdown signal received, draining");
    };
    if let Err(e) = axum::serve(listener, router(state))
        .with_graceful_shutdown(shutdown)
        .await
    {
        error!(error = %e, "server error");
        std::process::exit(1);
    }
    info!("toolgate stopped");
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
}
