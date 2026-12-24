use ingress::{AppState, Config, router, telemetry};
use std::sync::atomic::Ordering;
use std::time::Duration;
use tracing::{error, info, warn};

#[tokio::main]
async fn main() {
    let cfg = match Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("ingress: config error: {e}");
            std::process::exit(2);
        }
    };
    let _guard = telemetry::init(&cfg);
    if cfg.service_token == "change-me" {
        warn!("ING_SERVICE_TOKEN is the placeholder value; set a real secret outside local dev");
    }
    let state = match AppState::new(cfg.clone()) {
        Ok(s) => s,
        Err(e) => {
            error!(error = %e, "startup failed");
            std::process::exit(2);
        }
    };
    info!(
        port = cfg.port,
        api = %cfg.api_url,
        rate_limit_per_min = cfg.rate_limit_per_min,
        max_body_bytes = cfg.max_body_bytes,
        cors_origins = ?cfg.cors_origins,
        "ingress starting"
    );

    // Housekeeping: keep the trigger and auth caches bounded.
    let sweeper = state.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        loop {
            tick.tick().await;
            sweeper.sweep();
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
        // Fail readiness first so the Service stops routing here, then end every SSE stream
        // (clients reconnect elsewhere with Last-Event-ID) and drain in-flight webhooks.
        drain.ready.store(false, Ordering::Relaxed);
        drain.shutdown.cancel();
        info!("shutdown signal received, draining");
    };
    if let Err(e) = axum::serve(listener, router(state))
        .with_graceful_shutdown(shutdown)
        .await
    {
        error!(error = %e, "server error");
        std::process::exit(1);
    }
    info!("ingress stopped");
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
