//! Replacement flow (S10): newer builds replace running daemons without losing sessions, older
//! builds do not replace newer ones, legacy clients are refused, and plain clients without the
//! protocol feature are told to update.
//!
//! Build identity seam for tests: `MARSAD_BUILD_ID` overrides the daemon identity's `build`
//! field (see `marsad_agent::version::build_id`). The core and part versions are fixed to the
//! crate version; implementers must honour this env override so tests can present "newer/older"
//! builds by varying the `build` string.
//!
//! S10(c) plain wasl vs Marsad is already covered by `wasl_proto::daemon::tests::plain_wasl_does_not_replace_marsad`
//! (crates/wasl-proto/tests/daemon.rs).
#![cfg(target_os = "linux")]

mod common;

use std::path::{Path, PathBuf};
use std::process::Stdio;

use common::*;
use marsad_client::MarsadClient;
use marsad_proto::runtime::SessionEventKind;
use marsad_proto::Command;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use wasit_control::{local_endpoint, ClientOptions, ControlClient};
use wasit_runtime::wire::CreateSession;
use wasl_proto::daemon::{
    self, DaemonEvent, KeepWhy, PartIdentity, ReplacePolicy, Verdict, EVENTS,
};

const OLD_BUILD: &str = "0.1.0+old";
const NEW_BUILD: &str = "0.2.0+new";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn provisioning_replaces_running_daemon_and_preserves_sessions_and_emits_restart_event() {
    let temp = TempDir::new();
    let data = temp.path().join("d");
    let home = temp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();

    // Host-only: `boot` is a host-only build, and may_replace keeps a daemon with a part (the hub)
    // that the new build lacks.
    let mut old = start_host_daemon(&data, &home, OLD_BUILD).await;
    old.wait_ready().await;

    let client = client_of(&data);
    // A plain subscription is acknowledged by the daemon before this returns, so the stream is
    // live before `boot` replaces the daemon (a durable one would subscribe lazily on first poll).
    let mut events = client
        .link()
        .wait_connected(T)
        .await
        .expect("connected to the old daemon")
        .subscribe(EVENTS, None)
        .await
        .expect("subscribe to daemon.events");

    let session = create_session(&client, temp.path()).await;
    // Created, the session starts; it is ready once its phase is `idle`.
    let mut phases = client.runtime(None).subscribe_session(&session, None);
    loop {
        let event = tokio::time::timeout(T, phases.next())
            .await
            .expect("no session event while starting")
            .expect("session events ended")
            .expect("session event")
            .1;
        if matches!(&event.kind, SessionEventKind::Phase { phase, .. } if phase.name() == "idle") {
            break;
        }
    }
    let old_pid = client.daemon_info(None).await.unwrap().pid;

    // Provisioning path (ReplacePolicy::Provisioning): run the helper (`boot`) with NEW build.
    let mut boot = start_boot(&data, &home, NEW_BUILD).await;
    // First line is the report.
    let report = tokio::time::timeout(T, boot.stdout.next_line())
        .await
        .expect("boot report timeout")
        .expect("boot report read")
        .expect("boot report line");
    assert!(
        report.contains(NEW_BUILD),
        "boot report missing build: {report}"
    );
    // Ask it to run.
    tokio::time::timeout(T, boot.stdin.write_all(b"RUN\n"))
        .await
        .expect("write RUN")
        .expect("write RUN err");
    let ok = tokio::time::timeout(T, boot.stdout.next_line())
        .await
        .expect("boot RUN reply timeout")
        .expect("boot RUN reply read")
        .unwrap_or_default();
    assert!(ok.contains("MARSAD-OK"), "boot RUN reply: {ok}");

    // The old daemon announces its replacement, then its stream ends.
    let (_cursor, value) = tokio::time::timeout(T, events.next())
        .await
        .expect("no daemon.events frame before disconnect")
        .expect("daemon.events ended before the restart event");
    match serde_json::from_value::<DaemonEvent>(value).expect("event decode") {
        DaemonEvent::Restarting { by } => assert_eq!(by.build, NEW_BUILD),
    }
    let closed = tokio::time::timeout(T, events.next()).await;
    assert!(
        matches!(closed, Ok(None)),
        "events stream did not close: {closed:?}"
    );

    let info = client.daemon_info(None).await.unwrap();
    assert_ne!(info.pid, old_pid, "daemon did not restart");

    // Session survives and accepts a prompt after the replacement.
    client
        .runtime(None)
        .command(&session, Command::prompt("hi"))
        .await
        .unwrap();
    client
        .runtime(None)
        .history(&session, None, 10)
        .await
        .unwrap()
        .events
        .iter()
        .any(|e| matches!(e.kind, SessionEventKind::Input { .. }))
        .then_some(())
        .expect("prompt not seen after restart");

    old.kill().await;
    stop_boot(boot).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn older_build_does_not_replace_newer_one() {
    let temp = TempDir::new();
    let data = temp.path().join("d");
    let home = temp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();

    let mut new = start_daemon(&data, &home, NEW_BUILD).await;
    new.wait_ready().await;
    let client = client_of(&data);
    let pid = client.daemon_info(None).await.unwrap().pid;

    let mut older = start_daemon(&data, &home, OLD_BUILD).await;
    let status = older.child.wait().await.unwrap();
    assert!(!status.success(), "older daemon unexpectedly kept running");
    let info = client.daemon_info(None).await.unwrap();
    assert_eq!(info.pid, pid, "newer daemon was replaced by older build");

    new.kill().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_without_feature_is_refused_with_update_message() {
    let temp = TempDir::new();
    let data = temp.path().join("d");
    let home = temp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();

    let mut daemon = start_daemon(&data, &home, NEW_BUILD).await;
    daemon.wait_ready().await;

    let opts = ClientOptions::new(wasit_control::Hello::new(NEW_BUILD, "old", "cli"));
    let err =
        ControlClient::connect_endpoint(&local_endpoint(&run_dir(&data).join("daemon.sock")), opts)
            .await
            .expect_err("client without feature was admitted");
    match err {
        wasit_control::ConnectError::Refused(r) | wasit_control::ConnectError::Rejected(r) => {
            assert_eq!(r.code, wasit_control::UPDATE_REQUIRED);
            assert!(
                r.message.contains("update Marsad on"),
                "message: {}",
                r.message
            );
        }
        other => panic!("unexpected outcome: {other:?}"),
    }

    daemon.kill().await;
}
#[test]
fn plain_wasl_does_not_replace_marsad_daemon() {
    let running = marsad_identity("0.2.0+marsad");
    let plain = daemon::DaemonIdentity {
        core: "0.2.0".into(),
        build: "wasl-0.2.0".into(),
        target: "x86_64-unknown-linux-gnu".into(),
        parts: Default::default(),
    };
    match daemon::may_replace(&plain, &running, ReplacePolicy::Automatic) {
        Verdict::Keep(KeepWhy::MissingPart(p)) => assert!(p.contains("marsad")),
        other => panic!("plain wasl must not replace marsad daemon: {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bridge_serves_daemon_info() {
    let temp = TempDir::new();
    let data = temp.path().join("d");
    let home = temp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();

    let mut daemon = start_daemon(&data, &home, NEW_BUILD).await;
    daemon.wait_ready().await;

    let status = tokio::process::Command::new(agent())
        .arg("bridge")
        .args(data_args(&data))
        .args(["--host-id", "hub", "--no-start"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .expect("run bridge");
    assert!(status.success(), "bridge exited with {status}");

    // A direct client still reaches daemon.info (bridge should not have disturbed the daemon).
    let client = client_of(&data);
    let info = client.daemon_info(None).await.unwrap();
    assert_eq!(info.identity.build, NEW_BUILD);

    daemon.kill().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn automatic_policy_with_different_build_does_not_replace() {
    let temp = TempDir::new();
    let data = temp.path().join("d");
    let home = temp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();

    let mut old = start_daemon(&data, &home, OLD_BUILD).await;
    old.wait_ready().await;
    let client = client_of(&data);
    let pid = client.daemon_info(None).await.unwrap().pid;

    let status = tokio::process::Command::new(agent())
        .arg("serve")
        .args(data_args(&data))
        .args(serve_args())
        .envs(isolated_home_env(&home))
        .env("MARSAD_BUILD_ID", NEW_BUILD)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .expect("spawn serve different build");
    assert_eq!(
        status.code(),
        Some(3),
        "Automatic policy should keep unordered builds: {status}"
    );
    let info = client.daemon_info(None).await.unwrap();
    assert_eq!(
        info.pid, pid,
        "running daemon was replaced under Automatic policy"
    );

    old.kill().await;
}

// ── helpers ──────────────────────────────────────────────────────────────

struct Daemon {
    child: tokio::process::Child,
}

impl Daemon {
    async fn wait_ready(&mut self) {
        let mut line = String::new();
        let mut reader = tokio::io::BufReader::new(self.child.stdout.take().unwrap());
        let n = tokio::time::timeout(T, reader.read_line(&mut line))
            .await
            .expect("daemon readiness")
            .expect("read readiness");
        if n == 0 {
            let status = tokio::time::timeout(T, self.child.wait())
                .await
                .ok()
                .and_then(Result::ok)
                .expect("daemon exit status");
            panic!("daemon did not report ready (exited {status})");
        }
        assert!(
            line.contains("ready"),
            "daemon did not report ready: {line}"
        );
    }

    async fn kill(&mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

struct BootProcess {
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    stdout: tokio::io::Lines<tokio::io::BufReader<tokio::process::ChildStdout>>,
}

async fn start_boot(data: &Path, home: &Path, build: &str) -> BootProcess {
    let mut cmd = tokio::process::Command::new(agent());
    cmd.arg("boot")
        .args(data_args(data))
        .envs(isolated_home_env(home))
        .env("MARSAD_BUILD_ID", build)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = cmd.spawn().expect("spawn marsad-agent boot");
    let stdin = child.stdin.take().expect("boot stdin");
    let stdout = tokio::io::BufReader::new(child.stdout.take().expect("boot stdout")).lines();
    BootProcess {
        child,
        stdin,
        stdout,
    }
}

async fn stop_boot(mut boot: BootProcess) {
    let _ = boot.child.kill().await;
    let _ = boot.child.wait().await;
}

async fn start_daemon(data: &Path, home: &Path, build: &str) -> Daemon {
    spawn_serve(data, home, build, &["--hub"])
}

/// A daemon of this build with the host part only (no `--hub`), as `boot` starts one.
async fn start_host_daemon(data: &Path, home: &Path, build: &str) -> Daemon {
    spawn_serve(data, home, build, &[])
}

fn spawn_serve(data: &Path, home: &Path, build: &str, flags: &[&str]) -> Daemon {
    let mut cmd = tokio::process::Command::new(agent());
    cmd.arg("serve")
        .args(flags)
        .args(data_args(data))
        .args(serve_args())
        .envs(isolated_home_env(home))
        .env("MARSAD_BUILD_ID", build)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let child = cmd.spawn().expect("spawn marsad-agent serve");
    Daemon { child }
}

/// A session of the daemon's own host, created with `sessions.create` (what a host's runtime
/// serves without a hub), in a work directory under `base`, running the fake CLI's scenario.
async fn create_session(
    c: &MarsadClient,
    base: &std::path::Path,
) -> marsad_proto::runtime::SessionId {
    let work = base.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let mut req = CreateSession::new("claude");
    req.cwd = Some(work.to_string_lossy().into_owned());
    req.config.env = scenario_env(base, &wasit_fake_cli::scenario::Scenario::default());
    c.runtime(None).create(req).await.unwrap().id
}

fn run_dir(data: &Path) -> PathBuf {
    common::run_dir(data)
}

fn marsad_identity(build: &str) -> daemon::DaemonIdentity {
    let mut parts = std::collections::BTreeMap::new();
    parts.insert(
        "marsad.host".into(),
        PartIdentity {
            version: "0.2.0".into(),
            satisfies: vec![daemon::PRE_IDENTITY.into()],
        },
    );
    parts.insert(
        "marsad.hub".into(),
        PartIdentity {
            version: "0.2.0".into(),
            satisfies: Vec::new(),
        },
    );
    daemon::DaemonIdentity {
        core: "0.2.0".into(),
        build: build.into(),
        target: "x86_64-unknown-linux-gnu".into(),
        parts,
    }
}
