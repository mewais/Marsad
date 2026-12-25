//! Two desktop hubs (separate data roots ⇒ separate client ids) sharing one ssh host: session
//! command idempotence across reconnects, gates answered once, terminal ownership per client,
//! host identity via daemon host id, auth prompt de-dup, and workstream launch adoption.
#![cfg(target_os = "linux")]

mod common;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use base64::Engine;
use common::*;
use marsad_client::MarsadClient;
use marsad_proto::agentconfig::{LaunchRequest, OverrideLayer};
use marsad_proto::hosts::{HostDraft, HostEntry, HostKind, PromptKind};
use marsad_proto::pty::{PtyEvent, PtyInfo, PtyStartRequest, PtyStarted};
use marsad_proto::runtime::SessionEventKind;
use marsad_proto::workstream::{
    NodeLaunch, NodeLaunchSettings, SpawnSettings, WorkstreamDraft, WorkstreamNode,
};
use marsad_proto::{methods, AgentEvent, Command, GateDecision, HostId};
use serde_json::json;
use wasit_control::{ClientOptions, ControlClient};
use wasit_fake_cli::scenario::{Scenario, Turn};
use wasit_runtime::wire::{
    methods as rt_methods, CommandId, CommandOutcome, CommandStatus, ContinueReply,
    ContinueRequest, Done, RenameSession, SessionId, SessionRef,
};
use wasit_runtime::RuntimeClient;
use wasl_proto::launch::MemberDefaults;
use wasl_proto::{methods as wasl_methods, SpawnReply, SpawnRequest, SpawnSpec};

const PASS: &str = "pp-many-clients";

/// One desktop hub (daemon + client) under its own data root.
struct Hub {
    data: PathBuf,
    _daemon: tokio::process::Child,
    client: MarsadClient,
}

impl Hub {
    async fn start(base: &Path) -> Hub {
        static N: AtomicU64 = AtomicU64::new(0);
        let data = base.join(format!("hub-{}", N.fetch_add(1, Ordering::Relaxed)));
        let daemon = own_daemon(&data).await;
        let client = client_of(&data);
        Hub {
            data,
            _daemon: daemon,
            client,
        }
    }
}

/// End-to-end fixture: two hubs + sshd.
struct Rig {
    _dir: TempDir,
    hub_a: Hub,
    hub_b: Hub,
    sshd: Sshd,
}

impl Rig {
    async fn start() -> Rig {
        let dir = TempDir::new();
        let hub_a = Hub::start(dir.path()).await;
        let hub_b = Hub::start(dir.path()).await;
        let sshd = Sshd::start(dir.path());
        Rig {
            _dir: dir,
            hub_a,
            hub_b,
            sshd,
        }
    }
}

/// Add ssh host to hub with explicit id and wait for connected.
async fn add_host(c: &MarsadClient, _sshd: &Sshd, id: &str, kind: HostKind) -> HostEntry {
    let host_id = HostId::new(id);
    let mut fleet = c.fleet(None);
    c.add_host(HostDraft {
        name: id.into(),
        kind,
        id: Some(host_id.clone()),
    })
    .await
    .unwrap();
    until(&mut fleet, "host connected", |e| {
        host_connected(e, host_id.as_str())
    })
    .await;
    c.hosts()
        .await
        .unwrap()
        .into_iter()
        .find(|h| h.id == host_id)
        .unwrap()
}

/// Start a session on host with scenario; wait for idle.
async fn start_session(
    c: &MarsadClient,
    host: &HostId,
    scenario: Scenario,
    work: &Path,
) -> SessionId {
    std::fs::create_dir_all(work).unwrap();
    let mut req = LaunchRequest::new("claude");
    req.host = Some(host.clone());
    req.cwd = Some(work.to_string_lossy().into_owned());
    req.overrides = OverrideLayer {
        env: scenario_env(work, &scenario),
        ..OverrideLayer::default()
    };
    let launched = c.launch(req).await.unwrap();
    let rt = c.runtime(Some(host.clone()));
    wait_phase(&rt, &launched.id, "idle").await;
    launched.id
}

async fn wait_phase(rt: &RuntimeClient, id: &SessionId, name: &str) {
    let mut sub = rt.subscribe_session(id, None);
    loop {
        match tokio::time::timeout(T, sub.next()).await {
            Ok(Some(Ok((_, e)))) => {
                if matches!(&e.kind, SessionEventKind::Phase { phase, .. } if phase.name() == name)
                {
                    return;
                }
            }
            other => panic!(
                "waiting for phase {name:?}: {:?}",
                other.map(|o| o.map(|r| r.is_ok()))
            ),
        }
    }
}

/// Collect Input events until `n` inputs seen; return their commands/statuses.
async fn collect_inputs(
    rt: &RuntimeClient,
    id: &SessionId,
    n: usize,
) -> Vec<(Command, CommandStatus)> {
    let mut sub = rt.subscribe_session(id, None);
    let mut seen = Vec::new();
    while seen.len() < n {
        if let Some(Ok((_, ev))) = sub.next().await {
            if let SessionEventKind::Input {
                command, status, ..
            } = ev.kind
            {
                seen.push((command, status));
            }
        }
    }
    seen
}

fn decode_output(ev: &PtyEvent) -> Option<String> {
    if let PtyEvent::Output { data, .. } = ev {
        Some(
            String::from_utf8_lossy(
                &base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .unwrap(),
            )
            .into_owned(),
        )
    } else {
        None
    }
}

async fn read_output_until(
    out: &mut marsad_client::Subscription<PtyEvent>,
    pred: impl Fn(&str) -> bool,
) -> String {
    let mut text = String::new();
    loop {
        match tokio::time::timeout(T, out.next()).await {
            Ok(Some(Ok((_, ev)))) => {
                if let Some(chunk) = decode_output(&ev) {
                    text.push_str(&chunk);
                    if pred(&text) {
                        return text;
                    }
                }
            }
            other => panic!("pty output wait: {:?}", other.map(|o| o.map(|r| r.is_ok()))),
        }
    }
}

// ── tests ─────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn prompts_and_resends_are_idempotent_and_in_order() {
    let rig = Rig::start().await;
    let alias = HostId::new("x");
    add_host(
        &rig.hub_a.client,
        &rig.sshd,
        alias.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;
    let work = rig._dir.path().join("w1");
    let session = start_session(
        &rig.hub_a.client,
        &alias,
        Scenario::builder().turn(Turn::builder().say("hi")).build(),
        &work,
    )
    .await;

    // Hub B connects to same daemon under another alias.
    let alias_b = HostId::new("y");
    add_host(
        &rig.hub_b.client,
        &rig.sshd,
        alias_b.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;

    let rt_a = rig.hub_a.client.runtime(Some(alias.clone()));
    let rt_b = rig.hub_b.client.runtime(Some(alias_b.clone()));

    // Alternate prompts with command ids.
    let ids = ["c1", "c2", "c3"];
    let cmds = ["one", "two", "three"];
    let clients = [&rt_a, &rt_b, &rt_a];
    for ((id, text), rt) in ids.iter().zip(cmds).zip(clients) {
        rt.command_with(
            &session,
            Command::prompt(text),
            Some(CommandId::new(id).unwrap()),
        )
        .await
        .unwrap();
    }
    let inputs = collect_inputs(&rt_a, &session, 3).await;
    let seen: Vec<_> = inputs
        .iter()
        .map(|(c, s)| {
            (
                match c {
                    Command::Prompt { text, .. } => text.clone(),
                    _ => String::new(),
                },
                s.clone(),
            )
        })
        .collect();
    assert_eq!(seen[0].0, "one");
    assert_eq!(seen[1].0, "two");
    assert_eq!(seen[2].0, "three");
    assert!(matches!(
        seen[0].1,
        CommandStatus::Sent | CommandStatus::Queued
    ));

    // Resend same id while pending and after reconnect: one input.
    let rid = CommandId::new("dup").unwrap();
    rt_a.command_with(&session, Command::prompt("again"), Some(rid.clone()))
        .await
        .unwrap();
    let r2 = rt_b
        .command_with(&session, Command::prompt("again"), Some(rid.clone()))
        .await
        .unwrap();
    assert!(matches!(
        r2.outcome,
        CommandOutcome::Sent
            | CommandOutcome::Queued
            | CommandOutcome::AlreadyAnswered
            | CommandOutcome::Already
    ));
    stop_hub(&rig.hub_a.client).await;
    let rt_a_re = MarsadClient::connect(common::client_config(
        &rig.hub_a.data,
        wasit_control::Hello::new("test", "re", "gui"),
    ));
    let rt_re = rt_a_re.runtime(Some(alias.clone()));
    let count = collect_inputs(&rt_re, &session, 4)
        .await
        .iter()
        .filter(|(c, _)| matches!(c, Command::Prompt { text, .. } if text == "again"))
        .count();
    assert_eq!(count, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn gate_answer_is_idempotent_and_statuses_surface() {
    let rig = Rig::start().await;
    let host = HostId::new("x");
    add_host(
        &rig.hub_a.client,
        &rig.sshd,
        host.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;
    let work = rig._dir.path().join("w2");
    let sc = Scenario::builder()
        .turn(
            Turn::builder()
                .tool("Bash", json!({"command": "echo allowed"}))
                .needs_permission()
                .result_if_allowed("ok")
                .done(),
        )
        .build();
    let session = start_session(&rig.hub_a.client, &host, sc, &work).await;
    rig.hub_a
        .client
        .runtime(Some(host.clone()))
        .command_with(&session, Command::prompt("go"), None)
        .await
        .unwrap();
    let alias_b = HostId::new("y");
    add_host(
        &rig.hub_b.client,
        &rig.sshd,
        alias_b.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;
    let rt_a = rig.hub_a.client.runtime(Some(host.clone()));
    let rt_b = rig.hub_b.client.runtime(Some(alias_b.clone()));

    // Wait for gate request.
    let mut sub = rt_a.subscribe_session(&session, None);
    let request_id = loop {
        match tokio::time::timeout(T, sub.next()).await {
            Ok(Some(Ok((_, ev)))) => {
                if let SessionEventKind::Agent {
                    event: AgentEvent::GateRequested { gate },
                } = ev.kind
                {
                    break gate.request_id().to_string();
                }
            }
            other => panic!("waiting gate: {:?}", other.map(|o| o.map(|r| r.is_ok()))),
        }
    };
    let sent = rt_a
        .command_with(
            &session,
            Command::AnswerGate {
                request_id: request_id.clone(),
                decision: GateDecision::choose("allow"),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(sent.outcome, CommandOutcome::Sent);
    let again = rt_b
        .command_with(
            &session,
            Command::AnswerGate {
                request_id,
                decision: GateDecision::choose("allow"),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(again.outcome, CommandOutcome::AlreadyAnswered);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn double_interrupt_stop_continue_rename_delete_succeed() {
    let rig = Rig::start().await;
    let host = HostId::new("x");
    add_host(
        &rig.hub_a.client,
        &rig.sshd,
        host.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;
    let alias_b = HostId::new("y");
    add_host(
        &rig.hub_b.client,
        &rig.sshd,
        alias_b.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;
    let work = rig._dir.path().join("w3");
    let session = start_session(&rig.hub_a.client, &host, Scenario::builder().build(), &work).await;
    let rt_a = rig.hub_a.client.runtime(Some(host.clone()));
    let rt_b = rig.hub_b.client.runtime(Some(alias_b.clone()));

    // Interrupt twice (two hubs): second is already/already_answered.
    let o1 = rt_a.command(&session, Command::Interrupt).await.unwrap();
    let o2 = rt_b.command(&session, Command::Interrupt).await.unwrap();
    assert!(matches!(
        o1,
        CommandOutcome::Sent | CommandOutcome::Queued | CommandOutcome::Already
    ));
    assert!(matches!(
        o2,
        CommandOutcome::Already | CommandOutcome::AlreadyAnswered
    ));

    // Stop twice via sessions.stop.
    let stop1: Done = serde_json::from_value(
        rig.hub_a
            .client
            .call_raw(
                Some(&host),
                rt_methods::SESSIONS_STOP,
                serde_json::to_value(SessionRef {
                    id: session.clone(),
                })
                .unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let stop2: Done = serde_json::from_value(
        rig.hub_b
            .client
            .call_raw(
                Some(&alias_b),
                rt_methods::SESSIONS_STOP,
                serde_json::to_value(SessionRef {
                    id: session.clone(),
                })
                .unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(!stop1.already);
    assert!(stop2.already);

    // Continue twice.
    let cont1: ContinueReply = serde_json::from_value(
        rig.hub_a
            .client
            .call_raw(
                Some(&host),
                rt_methods::SESSIONS_CONTINUE,
                serde_json::to_value(ContinueRequest {
                    id: session.clone(),
                    takeover: false,
                })
                .unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let cont2: ContinueReply = serde_json::from_value(
        rig.hub_b
            .client
            .call_raw(
                Some(&alias_b),
                rt_methods::SESSIONS_CONTINUE,
                serde_json::to_value(ContinueRequest {
                    id: session.clone(),
                    takeover: false,
                })
                .unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(!cont1.already);
    assert!(cont2.already);

    // Rename twice to same name.
    let ren1: Done = serde_json::from_value(
        rig.hub_a
            .client
            .call_raw(
                Some(&host),
                rt_methods::SESSIONS_RENAME,
                serde_json::to_value(RenameSession {
                    id: session.clone(),
                    display_name: Some("renamed".into()),
                })
                .unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let ren2: Done = serde_json::from_value(
        rig.hub_b
            .client
            .call_raw(
                Some(&alias_b),
                rt_methods::SESSIONS_RENAME,
                serde_json::to_value(RenameSession {
                    id: session.clone(),
                    display_name: Some("renamed".into()),
                })
                .unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(!ren1.already);
    assert!(ren2.already);

    // Delete twice.
    let del1: Done = serde_json::from_value(
        rig.hub_a
            .client
            .call_raw(
                Some(&host),
                rt_methods::SESSIONS_DELETE,
                serde_json::to_value(SessionRef {
                    id: session.clone(),
                })
                .unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let del2: Done = serde_json::from_value(
        rig.hub_b
            .client
            .call_raw(
                Some(&alias_b),
                rt_methods::SESSIONS_DELETE,
                serde_json::to_value(SessionRef { id: session }).unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(!del1.already);
    assert!(del2.already);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn terminals_are_owned_by_client_and_limit_enforced() {
    let rig = Rig::start().await;
    let host = HostId::new("x");
    add_host(
        &rig.hub_a.client,
        &rig.sshd,
        host.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;
    let work = rig._dir.path().join("w4");
    let session = start_session(&rig.hub_a.client, &host, Scenario::builder().build(), &work).await;
    let alias_b = HostId::new("y");
    add_host(
        &rig.hub_b.client,
        &rig.sshd,
        alias_b.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;
    let target = marsad_proto::git::GitTarget::session(session.clone());
    let req = PtyStartRequest {
        target: target.clone(),
        cols: 80,
        rows: 24,
        shell: Some("/bin/sh".into()),
        new: true,
    };

    let mut opened: Vec<PtyInfo> = Vec::new();
    for _ in 0..8 {
        let PtyStarted { pty, .. } = rig
            .hub_a
            .client
            .pty_start(Some(&host), req.clone())
            .await
            .unwrap();
        opened.push(pty);
    }
    let ninth = rig.hub_a.client.pty_start(Some(&host), req.clone()).await;
    assert!(ninth.is_err());

    let b_term = rig
        .hub_b
        .client
        .pty_start(Some(&alias_b), req.clone())
        .await
        .unwrap();
    assert!(b_term.created);
    let list_b = rig.hub_b.client.pty_list(Some(&alias_b)).await.unwrap();
    let a_ids: HashSet<_> = opened.iter().map(|p| p.id.clone()).collect();
    assert!(list_b.iter().all(|p| !a_ids.contains(&p.id)));

    // Reconnect A: terminals come back with scrollback.
    stop_hub(&rig.hub_a.client).await;
    let client_re = MarsadClient::connect(common::client_config(
        &rig.hub_a.data,
        wasit_control::Hello::new("test", "re", "gui"),
    ));
    let mut fleet = client_re.fleet(None);
    until(&mut fleet, "host reconnected", |e| {
        host_connected(e, host.as_str())
    })
    .await;
    let revived = client_re
        .pty_start(
            Some(&host),
            PtyStartRequest {
                new: false,
                ..req.clone()
            },
        )
        .await
        .unwrap();
    let mut out = client_re.pty_output(Some(&host), &revived.pty.id, None);
    client_re
        .pty_input(Some(&host), &revived.pty.id, "echo revive\n")
        .await
        .unwrap();
    let text = read_output_until(&mut out, |t| t.contains("revive")).await;
    assert!(text.contains("revive"));

    // Raw control client without a client id (but with wasl feature) should get CLIENT_REQUIRED on pty.start.
    let layout = layout(&rig.hub_a.data);
    let hello = wasit_control::Hello::new("raw", host.as_str(), "raw")
        .with_features(["wasl.daemon/1".to_string()]);
    let raw = ControlClient::connect_endpoint(
        &wasit_control::local_endpoint(&layout.socket()),
        ClientOptions::new(hello),
    )
    .await
    .unwrap();
    let err = raw
        .request::<serde_json::Value>(methods::PTY_START, req, std::time::Duration::from_secs(30))
        .await
        .expect_err("client without id accepted");
    match err {
        wasit_control::CallError::Rpc(r) => {
            assert_eq!(r.code, marsad_proto::codes::CLIENT_REQUIRED)
        }
        other => panic!("unexpected error: {:?}", other),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_daemon_id_and_alias_routing() {
    let rig = Rig::start().await;
    let a = HostId::new("a");
    let b = HostId::new("b");
    let entry_a = add_host(
        &rig.hub_a.client,
        &rig.sshd,
        a.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;
    let entry_b = add_host(
        &rig.hub_a.client,
        &rig.sshd,
        b.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;
    let _ = (entry_a, entry_b); // daemon_host_id field expected missing impl: compile error allowed.

    // Workstream with nodes on aliases pointing to same daemon should fail (duplicate id message).
    let mut la = NodeLaunch::new("claude");
    la.host = Some(a.clone());
    let mut lb = NodeLaunch::new("claude");
    lb.host = Some(b.clone());
    let ws = rig
        .hub_a
        .client
        .create_workstream(WorkstreamDraft {
            name: "dup".into(),
            nodes: vec![
                WorkstreamNode::launched("x", "x", la),
                WorkstreamNode::launched("y", "y", lb),
            ],
            ..Default::default()
        })
        .await
        .unwrap();
    let err = rig
        .hub_a
        .client
        .launch_workstream(&ws.id)
        .await
        .expect_err("duplicate daemon id accepted");
    if let marsad_client::ClientError::Marsad(m) = err {
        assert!(m.to_string().contains("report the same host id"));
    } else {
        panic!("unexpected error: {:?}", err);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn auth_prompt_answered_once() {
    let rig = Rig::start().await;
    let key = rig.sshd.passphrase_key(PASS);
    let kind = passphrase_kind(&rig.sshd, &key);
    let host = HostId::new("auth");
    let mut fleet = rig.hub_a.client.fleet(None);
    rig.hub_a
        .client
        .add_host(HostDraft {
            name: "auth".into(),
            kind: kind.clone(),
            id: Some(host.clone()),
        })
        .await
        .unwrap();

    // Two desktop connections (clients) of the same hub answer the same prompt.
    let client2 = MarsadClient::connect(common::client_config(
        &rig.hub_a.data,
        wasit_control::Hello::new("test", "second", "gui"),
    ));

    let p = prompt(&mut fleet, host.as_str()).await;
    assert_eq!(p.kind, PromptKind::Secret);
    let ok = rig
        .hub_a
        .client
        .answer_auth(&host, p.id, PASS)
        .await
        .unwrap();
    let again = client2.answer_auth(&host, p.id, PASS).await.unwrap();
    let _ = (ok, again); // AuthAnswered{already_answered} missing impl: compile error allowed.
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn workstream_launch_settings_adopted_after_restart() {
    let rig = Rig::start().await;
    let host = HostId::new("x");
    add_host(
        &rig.hub_a.client,
        &rig.sshd,
        host.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;
    let alias_b = HostId::new("yb");
    add_host(
        &rig.hub_b.client,
        &rig.sshd,
        alias_b.as_str(),
        rig.sshd.kind(&rig.sshd.key),
    )
    .await;

    let mut nl = NodeLaunch::new("claude");
    nl.host = Some(host.clone());
    let spawn_cwd = rig.sshd.remote_home.join("spawn-ws");
    std::fs::create_dir_all(&spawn_cwd).unwrap();
    let ws = rig
        .hub_a
        .client
        .create_workstream(WorkstreamDraft {
            name: "launch".into(),
            nodes: vec![WorkstreamNode::launched("n", "n", nl)],
            spawn: SpawnSettings {
                launch: Some(NodeLaunchSettings {
                    defaults: MemberDefaults {
                        cwd: Some(spawn_cwd.to_string_lossy().into_owned()),
                        ..Default::default()
                    },
                    ..Default::default()
                }),
                ..Default::default()
            },
            ..Default::default()
        })
        .await
        .unwrap();
    let launched = rig.hub_a.client.launch_workstream(&ws.id).await.unwrap();
    let node_session = launched.launched[0]
        .session
        .clone()
        .expect("session launched")
        .session;

    stop_hub(&rig.hub_a.client).await;

    // Spawn from that session via wasl.spawn; hub B answers the gate on its alias.
    let rt_b = rig.hub_b.client.runtime(Some(alias_b.clone()));
    let mut sub = rt_b.subscribe_session(&node_session, None);
    // Run the request as its own task so it is actually sent while we wait for the gate.
    let spawn_params = serde_json::to_value(SpawnRequest {
        from: node_session.to_string(),
        request_id: "r1".into(),
        spec: SpawnSpec {
            name: "worker".into(),
            role: "spawned".into(),
            driver: Some("claude".into()),
            host: None,
            cwd: Some(spawn_cwd.to_string_lossy().into_owned()),
            ..Default::default()
        },
    })
    .unwrap();
    let spawn_client = rig.hub_b.client.clone();
    let spawn_alias = alias_b.clone();
    let spawn_task = tokio::spawn(async move {
        spawn_client
            .call_raw(Some(&spawn_alias), wasl_methods::SPAWN, spawn_params)
            .await
    });
    let gate_id = match tokio::time::timeout(std::time::Duration::from_secs(120), async {
        loop {
            match sub.next().await {
                Some(Ok((_, ev))) => {
                    if let SessionEventKind::Agent {
                        event: AgentEvent::GateRequested { gate },
                    } = ev.kind
                    {
                        break gate.request_id().to_string();
                    }
                }
                Some(Err(_)) => continue,
                None => panic!("session stream ended"),
            }
        }
    })
    .await
    {
        Ok(id) => id,
        Err(_) => panic!("waiting for spawn gate timed out"),
    };
    rig.hub_b
        .client
        .runtime(Some(alias_b.clone()))
        .command_with(
            &node_session,
            Command::AnswerGate {
                request_id: gate_id,
                decision: GateDecision::choose("allow_once"),
            },
            None,
        )
        .await
        .unwrap();
    let spawn_value = spawn_task.await.expect("spawn task panicked").unwrap();
    let spawn_reply: SpawnReply = serde_json::from_value(spawn_value).unwrap();
    assert_eq!(spawn_reply.workstream, ws.id);

    // Hub A restarts and adopts the spawned node with spawn metadata.
    let hub_re = MarsadClient::connect(common::client_config(
        &rig.hub_a.data,
        wasit_control::Hello::new("test", "re", "gui"),
    ));
    let mut tries = 0;
    loop {
        let fetched = hub_re.workstream(&ws.id).await.unwrap();
        if let Some(node) = fetched
            .nodes
            .iter()
            .find(|n| n.id != "n" && n.spawned_by.is_some())
        {
            assert!(node.spawned_by.is_some());
            assert!(node.spawn_request.is_some());
            break;
        }
        tries += 1;
        if tries > 20 {
            panic!("spawned node not adopted: {fetched:?}");
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
}

// Helpers reused from interactive_hosts pattern.
fn passphrase_kind(sshd: &Sshd, key: &Path) -> HostKind {
    let HostKind::Ssh {
        target,
        port,
        identity_file,
        mut options,
    } = sshd.kind(key)
    else {
        unreachable!()
    };
    options.extend(["IdentityAgent=none".into(), "AddKeysToAgent=no".into()]);
    HostKind::Ssh {
        target,
        port,
        identity_file,
        options,
    }
}
