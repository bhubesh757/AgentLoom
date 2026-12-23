//! `rediss://` (TLS) support for managed Redis/Valkey with in-transit encryption (bug B-ING-2).
//! The live test starts `redis-server` with TLS on a throwaway CA made by `openssl`; it is
//! skipped when either binary is missing or the server was built without TLS.

use ingress::config::Config;
use ingress::store::Store;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const BLOCK: Duration = Duration::from_secs(1);

fn base_pairs(redis_url: &str) -> Vec<(&'static str, String)> {
    vec![
        ("ING_SERVICE_TOKEN", "t".repeat(32)),
        ("ING_API_URL", "http://api:8080".into()),
        ("ING_REDIS_URL", redis_url.into()),
    ]
}

#[test]
fn rediss_url_builds_a_tls_client() {
    let s = Store::new("rediss://:pw@cache.internal:6380/0", BLOCK).expect("rediss parses");
    assert!(s.is_tls());
    let s = Store::new("redis://cache.internal:6379/0", BLOCK).unwrap();
    assert!(!s.is_tls());
}

#[test]
fn ca_file_is_read_from_config_and_only_for_rediss() {
    let mut p = base_pairs("rediss://cache.internal:6380");
    p.push(("ING_REDIS_CA_FILE", "/etc/agentloom/redis-ca.pem".into()));
    let c = Config::from_pairs(p).unwrap();
    assert_eq!(
        c.redis_ca_file.as_deref(),
        Some("/etc/agentloom/redis-ca.pem")
    );

    let mut p = base_pairs("redis://cache.internal:6379");
    p.push(("ING_REDIS_CA_FILE", "/etc/agentloom/redis-ca.pem".into()));
    assert!(Config::from_pairs(p).is_err(), "a CA file needs rediss://");
}

struct Server(Child);
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn ok(cmd: &mut Command) -> bool {
    cmd.stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Throwaway CA + server cert for `localhost` in `dir`. None when openssl is missing.
fn make_certs(dir: &Path) -> Option<()> {
    let d = |f: &str| dir.join(f).to_string_lossy().into_owned();
    let ext = d("ext.cnf");
    std::fs::write(&ext, "subjectAltName=DNS:localhost\n").ok()?;
    let steps: [&[&str]; 3] = [
        &[
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=agentloom-test-ca",
            "-keyout",
            &d("ca.key"),
            "-out",
            &d("ca.pem"),
        ],
        &[
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-subj",
            "/CN=localhost",
            "-keyout",
            &d("server.key"),
            "-out",
            &d("server.csr"),
        ],
        &[
            "x509",
            "-req",
            "-in",
            &d("server.csr"),
            "-CA",
            &d("ca.pem"),
            "-CAkey",
            &d("ca.key"),
            "-CAcreateserial",
            "-days",
            "1",
            "-extfile",
            &ext,
            "-out",
            &d("server.pem"),
        ],
    ];
    for args in steps {
        if !ok(Command::new("openssl").args(args)) {
            return None;
        }
    }
    Some(())
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

#[tokio::test]
async fn connects_to_a_tls_redis_with_the_configured_ca() {
    let dir = std::env::temp_dir().join(format!("ingress-tls-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    if make_certs(&dir).is_none() {
        eprintln!("SKIP: openssl not available");
        return;
    }
    let port = free_port();
    let d = |f: &str| dir.join(f).to_string_lossy().into_owned();
    let Ok(child) = Command::new("redis-server")
        .args([
            "--port",
            "0",
            "--tls-port",
            &port.to_string(),
            "--tls-cert-file",
            &d("server.pem"),
            "--tls-key-file",
            &d("server.key"),
            "--tls-ca-cert-file",
            &d("ca.pem"),
            "--tls-auth-clients",
            "no",
            "--save",
            "",
            "--appendonly",
            "no",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        eprintln!("SKIP: redis-server not on PATH");
        return;
    };
    let mut server = Server(child);
    let deadline = Instant::now() + Duration::from_secs(5);
    while std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
        if Instant::now() > deadline || server.0.try_wait().ok().flatten().is_some() {
            eprintln!("SKIP: redis-server has no TLS support");
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    let url = format!("rediss://localhost:{port}/0");
    let ca = std::fs::read(d("ca.pem")).unwrap();
    let trusted = Store::with_ca(&url, BLOCK, Some(ca)).unwrap();
    trusted.ping().await.expect("TLS ping with the test CA");

    // Without the CA the self-signed chain is refused: TLS really verifies the server.
    let untrusted = Store::new(&url, BLOCK).unwrap();
    assert!(untrusted.ping().await.is_err());
    let _ = std::fs::remove_dir_all(&dir);
}
