//! A launch's wait for the host's base agent config. Continue and resume use the base the host
//! returns at once, refreshing or not; a fresh launch waits only while the host has no facts
//! for the driver, or while a chosen model waits for the probed model list. The wait is
//! event-driven (the host-wide inventory, no project) and logged once (`launch.waiting_inventory`)
//! and settled once (`launch.inventory_settled`).
//!
//! The claude driver of these daemons is a wrapper script: while the gate file exists, each
//! invocation sleeps for the number of seconds the gate file holds, so a test decides exactly
//! when discovery's probes are still running.
#![cfg(unix)]

mod common;

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use common::*;
use marsad_client::MarsadClient;
use marsad_proto::agentconfig::{BaseConfig, LaunchRequest};
use marsad_proto::runtime::ResumeRequest;
use serde_json::Value;
use wasit_control::Hello;

/// The sleep of a probe while the gate is closed by a test that wants probes still running.
const LONG: &str = "25";

/// Writes the claude wrapper into `dir`. Discovery's probes (no session id, no resume) sleep for
/// the seconds in `gate` while the gate file exists; a session's own process (started with
/// `--session-id`, `--resume` or `--continue`) runs at once, so a slow probe cannot slow the
/// launch that the test measures. Then it runs the fake CLI with the same arguments.
fn gated_claude(dir: &Path, gate: &Path) -> PathBuf {
    let script = dir.join("gated-claude");
    let body = format!(
        "#!/bin/sh\n\
         case \" $* \" in\n  *\" --session-id \"*|*\" --resume \"*|*\" --continue \"*) exec '{f}' \"$@\";;\nesac\n\
         if [ -e '{g}' ]; then sleep \"$(cat '{g}')\"; fi\n\
         exec '{f}' \"$@\"\n",
        g = gate.display(),
        f = fake().display()
    );
    std::fs::write(&script, body).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    script
}

/// Opens the gate: every claude invocation from now on sleeps `secs` seconds first.
fn close_gate(gate: &Path, secs: &str) {
    std::fs::write(gate, secs).unwrap();
}

/// A hub daemon whose claude is the gated wrapper, started on demand by its client.
fn gated_client(data: &Path, claude: &Path) -> MarsadClient {
    let mut cfg = client_config(data, Hello::new("test", "gui-test", "gui"));
    cfg.serve_args = serve_args();
    cfg.serve_args.extend([
        "--driver-bin".into(),
        format!("claude={}", claude.display()),
    ]);
    cfg.supervise.backoff.initial = Duration::from_millis(50);
    cfg.supervise.backoff.max = Duration::from_millis(500);
    MarsadClient::connect(cfg)
}

/// Polls the claude base of `project` until its probes have settled (facts exist and nothing
/// refreshes). Discovery keys its inventory by project directory, so each directory is warmed.
async fn until_settled(c: &MarsadClient, project: Option<String>) -> BaseConfig {
    tokio::time::timeout(T, async {
        loop {
            let b = c
                .agentconfig_base(None, "claude", project.clone(), false)
                .await
                .unwrap();
            if !b.refreshing && b.refreshed_at_ms > 0 {
                return b;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the claude probes settle")
}

/// Asks the host to re-probe claude for `project`: the base must then be refreshing, or the
/// test would not be testing a launch during a probe.
async fn start_reprobe(c: &MarsadClient, project: Option<String>) {
    let b = c
        .agentconfig_base(None, "claude", project, true)
        .await
        .unwrap();
    assert!(b.refreshing, "the re-probe is running: {b:?}");
}

/// Every diagnostics record of the daemon of `data` (read after it has stopped).
fn daemon_records(data: &Path) -> Vec<Value> {
    records(&layout(data).diag().join("daemon.ndjson"))
}

fn count(recs: &[Value], ev: &str) -> usize {
    of(recs, ev).len()
}

/// A fresh claude launch of `work`, optionally with a model.
fn fresh(work: &Path, model: Option<&str>) -> LaunchRequest {
    let mut req = LaunchRequest::new("claude");
    req.cwd = Some(work.to_string_lossy().into_owned());
    req.model = model.map(str::to_owned);
    req
}

/// `continue` (the latest conversation of the directory) does not wait for a refreshing base:
/// the first launch of the directory has already waited for its facts, and the re-probe that
/// follows is still running when the continue launches.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn continue_does_not_wait_for_refreshing_probes() {
    let d = TempDir::new();
    let data = d.path().join("d");
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let w = Some(work.to_string_lossy().into_owned());
    let gate = d.path().join("gate");
    let claude = gated_claude(d.path(), &gate);
    close_gate(&gate, "2");

    let c = gated_client(&data, &claude);
    // A conversation in the directory: a first prompt whose turn completes, so there is
    // something to continue.
    // The conversations of the claude config directory this test owns (empty to start with).
    let config = d.path().join("claude-config");
    std::fs::create_dir_all(&config).unwrap();
    let with_config = |mut req: LaunchRequest| {
        req.overrides.env = vec![(
            "CLAUDE_CONFIG_DIR".into(),
            config.to_string_lossy().into_owned(),
        )];
        req
    };
    let mut first = with_config(fresh(&work, None));
    first.first_prompt = Some("say hello".into());
    let launched = c.launch(first).await.unwrap();
    let rt = c.runtime(None);
    let mut sub = rt.subscribe_session(&launched.id, None);
    tokio::time::timeout(T, async {
        loop {
            match sub.next().await {
                Some(Ok((_, e))) if is_turn_completed(&e) => return,
                Some(Ok(_)) => {}
                other => panic!(
                    "the session ended before its turn: {:?}",
                    other.map(|r| r.map(|_| ()))
                ),
            }
        }
    })
    .await
    .expect("the first turn completes");
    drop(sub);
    drop(rt);

    close_gate(&gate, LONG);
    start_reprobe(&c, w.clone()).await;

    let mut req = with_config(fresh(&work, None));
    req.resume = ResumeRequest::Latest;
    let began = Instant::now();
    c.launch(req).await.unwrap();
    let took = began.elapsed();
    assert!(
        took < Duration::from_secs(6),
        "continue waited {took:?} for the probes"
    );
    stop(&data).await;

    // Only the first launch waited (for its directory's first facts).
    let recs = daemon_records(&data);
    assert_eq!(count(&recs, "launch.waiting_inventory"), 1, "{recs:#?}");
    assert_eq!(count(&recs, "launch.inventory_settled"), 1, "{recs:#?}");
}

/// A fresh launch on a host that has never produced facts for claude waits until the first
/// facts, then settles once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_launch_without_any_base_waits_until_first_facts() {
    let d = TempDir::new();
    let data = d.path().join("d");
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let gate = d.path().join("gate");
    let claude = gated_claude(d.path(), &gate);
    close_gate(&gate, "2");

    let c = gated_client(&data, &claude);
    let began = Instant::now();
    c.launch(fresh(&work, None)).await.unwrap();
    let took = began.elapsed();
    // The probes take two seconds: the launch cannot have answered before they finished.
    assert!(took >= Duration::from_secs(1), "launched after {took:?}");
    stop(&data).await;

    let recs = daemon_records(&data);
    assert_eq!(count(&recs, "launch.waiting_inventory"), 1, "{recs:#?}");
    let settled = of(&recs, "launch.inventory_settled");
    assert_eq!(settled.len(), 1, "{recs:#?}");
    assert!(settled[0]["ms"].as_u64().unwrap() >= 1000, "{}", settled[0]);
}

/// A fresh launch whose host already has facts for claude does not wait, even while a
/// re-probe is running.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_launch_with_known_base_does_not_wait() {
    let d = TempDir::new();
    let data = d.path().join("d");
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let w = Some(work.to_string_lossy().into_owned());
    let gate = d.path().join("gate");
    let claude = gated_claude(d.path(), &gate);

    let c = gated_client(&data, &claude);
    until_settled(&c, w.clone()).await;
    close_gate(&gate, LONG);
    start_reprobe(&c, w.clone()).await;

    let began = Instant::now();
    c.launch(fresh(&work, None)).await.unwrap();
    let took = began.elapsed();
    assert!(
        took < Duration::from_secs(10),
        "a fresh launch with a known base waited {took:?}"
    );
    stop(&data).await;

    let recs = daemon_records(&data);
    assert_eq!(count(&recs, "launch.waiting_inventory"), 0, "{recs:#?}");
}

/// A chosen model is validated against the probed model list, so the launch waits for the
/// probes to settle even though the host has facts.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn model_validation_waits_for_model_list() {
    let d = TempDir::new();
    let data = d.path().join("d");
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let w = Some(work.to_string_lossy().into_owned());
    let gate = d.path().join("gate");
    let claude = gated_claude(d.path(), &gate);

    let c = gated_client(&data, &claude);
    until_settled(&c, w.clone()).await;
    close_gate(&gate, "3");
    start_reprobe(&c, None).await;

    c.launch(fresh(&work, Some("claude-sonnet"))).await.unwrap();
    stop(&data).await;

    let recs = daemon_records(&data);
    assert_eq!(count(&recs, "launch.waiting_inventory"), 1, "{recs:#?}");
    assert_eq!(count(&recs, "launch.inventory_settled"), 1, "{recs:#?}");
}

/// A fresh launch in a folder the host has never probed does not wait when the host already
/// has facts for claude: the folder's own probes are never waited for.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_launch_in_new_folder_does_not_wait_when_driver_known() {
    let d = TempDir::new();
    let data = d.path().join("d");
    let known = d.path().join("known");
    let fresh_dir = d.path().join("new");
    std::fs::create_dir_all(&known).unwrap();
    std::fs::create_dir_all(&fresh_dir).unwrap();
    let gate = d.path().join("gate");
    let claude = gated_claude(d.path(), &gate);

    let c = gated_client(&data, &claude);
    until_settled(&c, Some(known.to_string_lossy().into_owned())).await;
    close_gate(&gate, LONG);

    let began = Instant::now();
    c.launch(fresh(&fresh_dir, None)).await.unwrap();
    let took = began.elapsed();
    assert!(
        took < Duration::from_secs(10),
        "a fresh launch in a new folder waited {took:?} for the folder's probes"
    );
    stop(&data).await;

    let recs = daemon_records(&data);
    assert_eq!(count(&recs, "launch.waiting_inventory"), 0, "{recs:#?}");
}

/// Across launches the wait is logged once when it begins and settled once when it ends: a
/// later launch with the facts in hand logs nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn waiting_logs_once_and_settles_once() {
    let d = TempDir::new();
    let data = d.path().join("d");
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let gate = d.path().join("gate");
    let claude = gated_claude(d.path(), &gate);
    close_gate(&gate, "2");

    let c = gated_client(&data, &claude);
    c.launch(fresh(&work, None)).await.unwrap();
    c.launch(fresh(&work, None)).await.unwrap();
    stop(&data).await;

    let recs = daemon_records(&data);
    assert_eq!(count(&recs, "launch.waiting_inventory"), 1, "{recs:#?}");
    assert_eq!(count(&recs, "launch.inventory_settled"), 1, "{recs:#?}");
}
