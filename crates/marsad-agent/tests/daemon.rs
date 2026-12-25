//! The daemon through real processes: readiness and single instance, `--version`, the Wasl
//! `mcp` server, `stop`; and through `marsad-client`: launch → prompt → gate → answer, store access,
//! and a `kill -9` of the daemon mid-turn with the client restarting it on demand.

mod common;

use std::process::Stdio;

use common::*;
use marsad_client::{ClientError, MarsadClient};
#[cfg(unix)]
use marsad_proto::agent::HostPartInfo;
use marsad_proto::agentconfig::{
    ItemOverride, ItemValue, LaunchRequest, LayerScope, OverrideAction, OverrideLayer,
};
use marsad_proto::runtime::{Phase, SessionEvent, SessionEventKind};
use marsad_proto::store::{NotificationPrefs, RecentProject, SeenMark};
use marsad_proto::{
    codes, methods, AgentEvent, Command, ConfigItemKind, GateDecision, HostId, McpTransport,
};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use wasit_control::{CallError, Hello};
use wasit_fake_cli::scenario::{Scenario, Turn};
use wasit_runtime::wire::{codes as engine, ResumeRequest};

/// A client told its runtime directory starts its hub daemon there: the endpoint and the lock
/// (and the endpoints of its shims) are inside it and nothing is made at the machine's default
/// place for the data root; a second client with the same configuration reaches the same
/// daemon.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_given_a_runtime_directory_keeps_its_daemon_there() {
    let d = TempDir::new();
    let data = d.path().join("d");
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let run = d.path().join("elsewhere");
    let mut cfg = client_config(&data, Hello::new("test", "gui-test", "gui"));
    cfg.run_dir = Some(run.clone());
    cfg.serve_args = serve_args();
    assert_eq!(cfg.socket_path(), run.join("daemon.sock"));
    assert_eq!(cfg.layout().unwrap().run, run);

    let c = MarsadClient::connect(cfg.clone());
    let info = c.daemon_info(None).await.unwrap();
    assert_eq!(info.socket, run.join("daemon.sock").display().to_string());
    assert!(run.join("daemon.sock").exists());
    assert!(run.join("daemon.sock.lock").exists());
    // A session's shim keeps its endpoint there too.
    let mut req = LaunchRequest::new("claude");
    req.cwd = Some(work.to_string_lossy().into_owned());
    req.overrides = OverrideLayer {
        env: scenario_env(d.path(), &Scenario::default()),
        ..OverrideLayer::default()
    };
    let id = c.launch(req).await.unwrap().id;
    assert!(run
        .join("sessions")
        .join(id.as_str())
        .join("ctl.sock")
        .exists());

    // The default place for this data root, and the harness's, were never made.
    assert!(!default_run_dir(&data).exists());
    assert!(!run_dir(&data).exists());

    // Same configuration: the same daemon, not another one.
    let again = MarsadClient::connect(cfg);
    assert_eq!(again.daemon_info(None).await.unwrap().pid, info.pid);
}

/// The stable pointer is repointed while the daemon runs (another bootstrap: an upgrade or a
/// downgrade, last writer wins). `daemon.info` follows it per request: its `launcher` names the
/// pointer only while the pointer resolves to this daemon's build, and is absent otherwise, so the
/// hub falls back to the daemon's `exe`. Repointing back restores it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_info_follows_the_stable_pointer_as_it_is_repointed() {
    let d = TempDir::new();
    let home = d.path().join("home");
    let bin = home.join(".marsad").join("bin");
    let plat = platform_dir();
    // Two helpers in the account's layout, each a copy of this build (a copy: a symlinked daemon
    // would report its target as `current_exe`).
    let helper = |build: &str| {
        let p = bin.join(build).join(&plat).join("marsad-agent");
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::copy(agent(), &p).unwrap();
        p
    };
    let running = helper("0.2.0+new");
    let other = helper("0.1.0+old");
    let pointer = bin.join(marsad_agent::launcher::POINTER);
    let pointer_str = pointer.display().to_string();
    marsad_agent::launcher::publish(&running).unwrap();

    let data = d.path().join("d");
    let mut child = tokio::process::Command::new(&running)
        .arg("serve")
        .args(data_args(&data))
        .args(serve_args())
        .envs(isolated_home_env(&home))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut line = String::new();
    tokio::time::timeout(
        T,
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line),
    )
    .await
    .expect("the daemon said it is ready")
    .unwrap();
    assert!(line.contains("ready"), "{line}");

    let c = client_of(&data);
    let info = c.daemon_info(None).await.unwrap();
    assert_eq!(
        HostPartInfo::of(&info).and_then(|h| h.launcher).as_deref(),
        Some(pointer_str.as_str()),
        "the pointer resolves to this daemon"
    );

    marsad_agent::launcher::publish(&other).unwrap();
    let info = c.daemon_info(None).await.unwrap();
    assert_eq!(
        HostPartInfo::of(&info).and_then(|h| h.launcher),
        None,
        "the pointer names another build: no launcher"
    );
    assert_eq!(
        info.exe,
        running.display().to_string(),
        "items fall back to exe"
    );

    marsad_agent::launcher::publish(&running).unwrap();
    let info = c.daemon_info(None).await.unwrap();
    assert_eq!(
        HostPartInfo::of(&info).and_then(|h| h.launcher).as_deref(),
        Some(pointer_str.as_str()),
        "repointed back: the launcher is reported again"
    );

    end_own_daemon(child).await;
}

#[tokio::test]
async fn readiness_single_instance_version_mcp_and_stop() {
    let d = TempDir::new();
    let data = d.path().join("d");
    let mut child = tokio::process::Command::new(agent())
        .arg("serve")
        .args(data_args(&data))
        .args(serve_args())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut line = String::new();
    tokio::time::timeout(
        T,
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line),
    )
    .await
    .expect("readiness line")
    .unwrap();
    let ready: wasit_control::Readiness = serde_json::from_str(line.trim()).unwrap();
    assert!(ready.ready);

    // A second daemon on the same endpoint refuses to start.
    let second = tokio::process::Command::new(agent())
        .arg("serve")
        .args(data_args(&data))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .unwrap();
    assert_eq!(second.code(), Some(3));

    let v = std::process::Command::new(agent())
        .arg("--version")
        .output()
        .unwrap();
    let info: marsad_proto::agent::VersionInfo =
        serde_json::from_str(String::from_utf8_lossy(&v.stdout).trim()).unwrap();
    assert_eq!(Some(info.build.as_str()), ready.extra["build"].as_str());
    assert!(info.target.contains('-'));

    // `mcp` is the Wasl MCP server: it speaks MCP on stdio and asks this daemon's node.
    let bad = std::process::Command::new(agent())
        .arg("mcp")
        .output()
        .unwrap();
    assert_eq!(bad.status.code(), Some(2), "missing --socket/--session");
    let mut mcp = tokio::process::Command::new(agent())
        .arg("mcp")
        .arg("--socket")
        .arg(layout(&data).socket())
        .arg("--session")
        .arg("aaaaaaaaaaaa")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = mcp.stdin.take().unwrap();
    let mut out = BufReader::new(mcp.stdout.take().unwrap()).lines();
    use tokio::io::AsyncWriteExt;
    let rpc = |v: serde_json::Value| {
        let mut l = v.to_string();
        l.push('\n');
        l
    };
    stdin
        .write_all(
            rpc(
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
            "protocolVersion":"2025-06-18","capabilities":{},
            "clientInfo":{"name":"test","version":"0"}}}),
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let init = tokio::time::timeout(T, out.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(init.contains("\"wasl\""), "{init}");
    stdin
        .write_all(rpc(json!({"jsonrpc":"2.0","method":"notifications/initialized"})).as_bytes())
        .await
        .unwrap();
    stdin
        .write_all(rpc(json!({"jsonrpc":"2.0","id":2,"method":"tools/list"})).as_bytes())
        .await
        .unwrap();
    let tools = tokio::time::timeout(T, out.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    for t in ["list_peers", "delegate", "task_wait"] {
        assert!(tools.contains(t), "{t} missing: {tools}");
    }
    stdin
        .write_all(
            rpc(json!({"jsonrpc":"2.0","id":3,"method":"tools/call",
            "params":{"name":"list_peers","arguments":{}}}))
            .as_bytes(),
        )
        .await
        .unwrap();
    let call = tokio::time::timeout(T, out.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        call.contains("no session aaaaaaaaaaaa"),
        "the node answered for the unknown session: {call}"
    );
    drop(stdin);
    let _ = mcp.wait().await;

    // `stop` makes the daemon exit and frees its lock.
    let st = tokio::process::Command::new(agent())
        .arg("stop")
        .args(data_args(&data))
        .output()
        .await
        .unwrap();
    assert!(
        st.status.success(),
        "{}",
        String::from_utf8_lossy(&st.stderr)
    );
    let code = tokio::time::timeout(T, child.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(code.success());
    let again = tokio::process::Command::new(agent())
        .arg("stop")
        .args(data_args(&data))
        .output()
        .await
        .unwrap();
    assert!(String::from_utf8_lossy(&again.stdout).contains("no daemon running"));
}

fn gate_scenario() -> Scenario {
    Scenario::builder()
        .turn(
            Turn::builder()
                .tool("Bash", json!({"command": "ls"}))
                .needs_permission()
                .result_if_allowed("listed")
                .done()
                .say("finished listing"),
        )
        .build()
}

async fn next_event(sub: &mut wasit_runtime::TypedSubscription<SessionEvent>) -> SessionEvent {
    match tokio::time::timeout(T, sub.next()).await {
        Ok(Some(Ok((_, e)))) => e,
        other => panic!(
            "no session event: {:?}",
            other.map(|o| o.map(|r| r.map(|(c, _)| c)))
        ),
    }
}

fn is_phase(e: &SessionEvent, name: &str) -> bool {
    matches!(&e.kind, SessionEventKind::Phase { phase, .. } if phase.name() == name)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn launch_prompt_gate_answer_and_kill9_restart() {
    let d = TempDir::new();
    let data = d.path().join("d");
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let c = client(&data); // starts the daemon on demand

    // Session layer with an added MCP server and the scenario environment.
    let mut req = LaunchRequest::new("claude");
    req.cwd = Some(work.to_string_lossy().into_owned());
    req.overrides = OverrideLayer {
        items: vec![ItemOverride {
            kind: ConfigItemKind::McpServer,
            name: "extra".into(),
            driver: None,
            action: OverrideAction::Set {
                value: ItemValue::McpServer {
                    server: McpTransport::Stdio {
                        command: "cat".into(),
                        args: vec![],
                        env: Default::default(),
                    },
                    waits_for_user: false,
                },
            },
        }],
        env: scenario_env(d.path(), &gate_scenario()),
        ..OverrideLayer::default()
    };
    let launched = c.launch(req).await.unwrap();
    assert_eq!(launched.host, HostId::new("hub"));
    let extra = launched
        .effective
        .item(ConfigItemKind::McpServer, "extra")
        .expect("the added server is in the effective config");
    assert_eq!(extra.state, marsad_proto::agentconfig::ItemState::Added);
    let id = launched.id.clone();
    // The session layer was stored under the new session.
    let stored = c
        .layer(LayerScope::Session {
            host: launched.host.clone(),
            session: id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(stored.items.len(), 1);
    assert_eq!(
        c.recent_projects().await.unwrap()[0].path,
        work.to_string_lossy()
    );

    let rt = c.runtime(None);
    let mut sub = rt.subscribe_session(&id, None);
    let mut seen: Vec<SessionEvent> = Vec::new();
    loop {
        let e = next_event(&mut sub).await;
        let idle = is_phase(&e, "idle");
        seen.push(e);
        if idle {
            break;
        }
    }
    rt.command(&id, Command::prompt("list")).await.unwrap();
    let request_id = loop {
        let e = next_event(&mut sub).await;
        let rid = match &e.kind {
            SessionEventKind::Agent {
                event: AgentEvent::GateRequested { gate },
            } => Some(gate.request_id().to_string()),
            _ => None,
        };
        seen.push(e);
        if let Some(r) = rid {
            break r;
        }
    };
    assert_eq!(rt.snapshot(&id).await.unwrap().phase, Phase::NeedsYou);

    // kill -9 the daemon mid-turn; the session (held by its shim) keeps waiting on the gate,
    // and the client starts a new daemon on demand.
    let pid = c.daemon_info(None).await.unwrap().pid;
    let mut state = c.link().state();
    kill_pid(pid);
    // The link notices (signalled), then reconnects to a daemon the client started.
    tokio::time::timeout(T, state.wait_for(|s| !s.is_connected()))
        .await
        .unwrap()
        .unwrap();
    tokio::time::timeout(T, state.wait_for(|s| s.is_connected()))
        .await
        .unwrap()
        .unwrap();
    rt.command(
        &id,
        Command::AnswerGate {
            request_id,
            decision: GateDecision::choose("allow"),
        },
    )
    .await
    .unwrap();
    assert_ne!(
        c.daemon_info(None).await.unwrap().pid,
        pid,
        "a new daemon serves"
    );
    loop {
        let e = next_event(&mut sub).await;
        let done = matches!(
            &e.kind,
            SessionEventKind::Agent {
                event: AgentEvent::TurnCompleted { .. }
            }
        );
        seen.push(e);
        if done {
            break;
        }
    }
    assert!(
        sub.subscribe_count() >= 2,
        "the durable subscription resubscribed"
    );
    let page = rt.history(&id, None, 2000).await.unwrap();
    assert_eq!(
        &page.events[..seen.len()],
        &seen[..],
        "no gap, no duplicate across the restart"
    );
    assert_eq!(rt.snapshot(&id).await.unwrap().turns_completed, 1);

    // Store access through the restarted daemon (state persisted).
    assert_eq!(c.recent_projects().await.unwrap().len(), 1);
    let prefs = NotificationPrefs {
        finished: false,
        ..NotificationPrefs::default()
    };
    assert_eq!(c.set_notification_prefs(prefs).await.unwrap(), prefs);
    assert_eq!(c.notification_prefs().await.unwrap(), prefs);
    c.set_setting("theme", json!("dark")).await.unwrap();
    assert_eq!(c.settings().await.unwrap().values["theme"], json!("dark"));
    c.mark_seen(SeenMark {
        host: HostId::new("hub"),
        session: id.clone(),
        cursor: 1,
        at_ms: 0,
    })
    .await
    .unwrap();
    let all = c.mark_all_seen().await.unwrap();
    let m = all.iter().find(|m| m.session == id).unwrap();
    assert_eq!(m.cursor, rt.snapshot(&id).await.unwrap().cursor);
    c.add_recent_project(RecentProject {
        host: HostId::new("hub"),
        path: "/x".into(),
        last_used_ms: 0,
    })
    .await
    .unwrap();
    assert_eq!(c.recent_projects().await.unwrap()[0].path, "/x");

    // Typed errors survive the wire.
    let err = c.launch(LaunchRequest::new("nope")).await.unwrap_err();
    assert!(
        matches!(
            err,
            marsad_client::ClientError::Marsad(marsad_proto::MarsadError::InvalidRequest { .. })
        ),
        "{err:?}"
    );
    rt.delete(&id).await.unwrap();
}

#[tokio::test]
async fn fs_and_base_config() {
    let d = TempDir::new();
    let data = d.path().join("d");
    // The daemon reads its drivers' homes: they are this test's own and empty.
    let home = d.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let c = client_with_home(&data, &home);
    std::fs::create_dir_all(d.path().join("proj/.git")).unwrap();
    std::fs::write(d.path().join("file.txt"), "x").unwrap();
    let l = c
        .fs_list(
            None,
            marsad_proto::fs::FsListRequest {
                path: d.path().to_string_lossy().into_owned(),
                show_hidden: false,
                dirs_only: true,
            },
        )
        .await
        .unwrap();
    let proj = l.entries.iter().find(|e| e.name == "proj").unwrap();
    assert!(proj.is_dir && proj.is_git_repo);
    assert!(l.entries.iter().all(|e| e.is_dir));
    assert!(
        c.fs_exists(None, &d.path().join("file.txt").to_string_lossy())
            .await
            .unwrap()
            .exists
    );
    assert!(!c.fs_home(None).await.unwrap().is_empty());
    let err = c
        .fs_list(
            None,
            marsad_proto::fs::FsListRequest {
                path: d
                    .path()
                    .join("definitely/not/here")
                    .to_string_lossy()
                    .into_owned(),
                show_hidden: false,
                dirs_only: false,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        marsad_client::ClientError::Marsad(marsad_proto::MarsadError::NotFound { .. })
    ));
    // The fake CLI has no config commands: the base layer comes back with the probe errors,
    // never silently empty. The call answers at once; the probes that fill it run on, so wait
    // for them to settle.
    // Each change of the inventory is published on its topic: a refreshing answer is asked again
    // after the next change, not after a timer.
    let mut changes = c.subscribe_raw_with(
        None,
        wasit_runtime::wire::topics::DRIVERS_INVENTORY,
        None,
        json!({}),
    );
    let base = loop {
        let b = c
            .agentconfig_base(None, "claude", None, false)
            .await
            .unwrap();
        if !b.refreshing {
            break b;
        }
        tokio::time::timeout(T, next(&mut changes))
            .await
            .expect("the probes settle");
    };
    assert!(!base.refreshing);
    assert!(!base.errors.is_empty(), "{base:?}");
}

/// `ask_user` (the MCP tool for CLIs that cannot ask themselves): injected only for drivers
/// whose descriptor reports no native questions; the question gate it raises is answered like
/// a native one and the answer comes back to the caller.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ask_user_injected_by_capability_and_round_trips() {
    use marsad_proto::ask::AskUserRequest;
    use marsad_proto::QuestionAnswer;
    use wasit_core::{QuestionOption, QuestionPrompt};
    let d = TempDir::new();
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let c = client(&d.path().join("d"));
    let launch = |driver: &str| {
        let mut req = LaunchRequest::new(driver);
        req.cwd = Some(work.to_string_lossy().into_owned());
        req
    };
    let claude = c.launch(launch("claude")).await.unwrap();
    assert!(claude
        .effective
        .item(ConfigItemKind::McpServer, "marsad")
        .is_none());
    let oc = c.launch(launch("opencode")).await.unwrap();
    let item = oc
        .effective
        .item(ConfigItemKind::McpServer, "marsad")
        .expect("ask_user is injected for OpenCode");
    assert!(item.locked);
    let rt = c.runtime(None);
    let id = oc.id.clone();
    let idle = async {
        loop {
            if rt.snapshot(&id).await.unwrap().phase == Phase::Idle {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(T, idle).await.expect("session idle");

    let question = QuestionPrompt {
        id: String::new(),
        question: "Which database should the service use?".into(),
        header: "Database".into(),
        multi_select: false,
        options: vec![
            QuestionOption {
                label: "Postgres".into(),
                description: String::new(),
            },
            QuestionOption {
                label: "SQLite".into(),
                description: String::new(),
            },
        ],
        allow_other: false,
        secret: false,
    };
    let asking = tokio::spawn({
        let c = c.clone();
        let req = AskUserRequest {
            session: id.to_string(),
            request_id: "ask-1".into(),
            question,
        };
        async move { c.ask_user(None, req).await }
    });
    let gate = tokio::time::timeout(T, async {
        loop {
            let s = rt.snapshot(&id).await.unwrap();
            if let Some(g) = s.pending_gates.first() {
                break g.gate.clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("a question gate");
    let marsad_proto::GateRequest::Question { questions, .. } = &gate else {
        panic!("expected a question, got {gate:?}");
    };
    assert_eq!(rt.snapshot(&id).await.unwrap().phase, Phase::NeedsYou);
    let qid = questions[0].id.clone();
    rt.command(
        &id,
        Command::AnswerQuestion {
            request_id: "ask-1".into(),
            answer: QuestionAnswer {
                answers: [(qid, vec!["Postgres".to_string()])].into(),
            },
        },
    )
    .await
    .unwrap();
    let reply = tokio::time::timeout(T, asking)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(reply.answers, ["Postgres"]);
    assert_eq!(reply.cancelled, None);
    assert!(rt.snapshot(&id).await.unwrap().pending_gates.is_empty());
}

/// `ask_user` while the user interrupts the asking turn: the fake OpenCode calls the injected
/// `marsad` MCP server's `ask_user` and, like a real CLI, waits for the tool call before it
/// can act on the cancel. The interrupt itself withdraws the question gate and answers the
/// tool ("interrupted"), so the turn can end; before, the gate stayed up and the turn hung.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ask_user_gate_is_withdrawn_when_the_turn_is_interrupted() {
    let d = TempDir::new();
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let c = client(&d.path().join("d"));
    let sc = Scenario::builder()
        .turn(
            Turn::builder()
                .say("I need to ask first.")
                .mcp_call(
                    "marsad",
                    "ask_user",
                    json!({"question": "Ship it?", "options": [{"label": "yes"}, {"label": "no"}]}),
                    None,
                )
                .wait_for_interrupt(),
        )
        .build();
    let mut req = LaunchRequest::new("opencode");
    req.cwd = Some(work.to_string_lossy().into_owned());
    req.first_prompt = Some("deploy".into());
    req.overrides = OverrideLayer {
        env: scenario_env(d.path(), &sc),
        ..OverrideLayer::default()
    };
    let id = c.launch(req).await.unwrap().id;
    let rt = c.runtime(None);
    let mut sub = rt.subscribe_session(&id, None);
    let request_id = loop {
        if let SessionEventKind::Agent {
            event: AgentEvent::GateRequested { gate },
        } = next_event(&mut sub).await.kind
        {
            break gate.request_id().to_string();
        }
    };
    assert!(request_id.starts_with("ask-"), "{request_id}");
    rt.command(&id, Command::Interrupt).await.unwrap();
    let (mut withdrawn, mut tool_result, mut interrupted) = (None, None, None);
    while interrupted.is_none() {
        match next_event(&mut sub).await.kind {
            SessionEventKind::Agent {
                event:
                    AgentEvent::GateResolved {
                        request_id: r,
                        reason,
                    },
            } if r == request_id => withdrawn = reason,
            SessionEventKind::Agent {
                event: AgentEvent::ToolCallFinished { name, result, .. },
            } if name.contains("ask_user") => tool_result = result,
            SessionEventKind::Agent {
                event:
                    AgentEvent::TurnCompleted {
                        was_interrupted, ..
                    },
            } => interrupted = Some(was_interrupted),
            _ => {}
        }
    }
    // Withdrawn because the turn was interrupted, and it says so.
    let withdrawn = withdrawn.expect("the gate was resolved with a reason");
    assert_eq!(withdrawn.code, "turn_interrupted");
    assert_eq!(
        withdrawn.detail.as_deref(),
        Some("the user interrupted the turn")
    );
    let text = tool_result.map(|v| v.to_string()).unwrap_or_default();
    assert!(text.contains("interrupted"), "the tool's answer: {text}");
    assert_eq!(interrupted, Some(true));
    assert!(rt.snapshot(&id).await.unwrap().pending_gates.is_empty());
}

/// `ask_user` while the asking turn ends on its own without an answer (the turn waits at a
/// permission gate of the CLI and is let go): the session resolves the question gate itself, in
/// the step that ends the turn, so `gate_resolved{turn_ended}` comes before the turn's
/// completion, and the tool call is told the turn ended. The test reads the events exactly as
/// they come: no waiting for the gate to be withdrawn by anyone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ask_user_gate_is_withdrawn_before_the_turn_that_ended_unanswered_completes() {
    use marsad_proto::ask::AskUserRequest;
    use wasit_core::QuestionPrompt;
    let d = TempDir::new();
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let c = client(&d.path().join("d"));
    let mut req = LaunchRequest::new("claude");
    req.cwd = Some(work.to_string_lossy().into_owned());
    req.first_prompt = Some("list".into());
    req.overrides = OverrideLayer {
        env: scenario_env(d.path(), &gate_scenario()),
        ..OverrideLayer::default()
    };
    let id = c.launch(req).await.unwrap().id;
    let rt = c.runtime(None);
    let mut sub = rt.subscribe_session(&id, None);
    // The turn waits at the CLI's own permission gate.
    let cli_gate = loop {
        if let SessionEventKind::Agent {
            event: AgentEvent::GateRequested { gate },
        } = next_event(&mut sub).await.kind
        {
            break gate.request_id().to_string();
        }
    };
    let asking = tokio::spawn({
        let c = c.clone();
        let req = AskUserRequest {
            session: id.to_string(),
            request_id: "ask-1".into(),
            question: QuestionPrompt {
                id: String::new(),
                question: "Ship it?".into(),
                header: String::new(),
                multi_select: false,
                options: vec![],
                allow_other: true,
                secret: false,
            },
        };
        async move { c.ask_user(None, req).await }
    });
    loop {
        if let SessionEventKind::Agent {
            event: AgentEvent::GateRequested { gate },
        } = next_event(&mut sub).await.kind
        {
            if gate.request_id() == "ask-1" {
                break;
            }
        }
    }
    // The CLI's gate is answered: the turn runs to its end with the question unanswered.
    rt.command(
        &id,
        Command::AnswerGate {
            request_id: cli_gate,
            decision: GateDecision::choose("allow"),
        },
    )
    .await
    .unwrap();
    let (mut resolved, mut resolution) = (None, None);
    let completed_at = loop {
        let e = next_event(&mut sub).await;
        match e.kind {
            SessionEventKind::Agent {
                event: AgentEvent::GateResolved { request_id, reason },
            } if request_id == "ask-1" => {
                resolved = Some(e.cursor);
                resolution = reason;
            }
            SessionEventKind::Agent {
                event:
                    AgentEvent::TurnCompleted {
                        was_interrupted, ..
                    },
            } => {
                assert!(!was_interrupted);
                break e.cursor;
            }
            _ => {}
        }
    };
    let resolved = resolved.expect("the question gate was resolved before the turn completed");
    assert!(resolved < completed_at);
    let resolution = resolution.expect("the session says why");
    assert_eq!(resolution.code, "turn_ended");
    assert_eq!(
        resolution.detail.as_deref(),
        Some("the turn ended before an answer")
    );
    let reply = tokio::time::timeout(T, asking)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(reply.answers.is_empty());
    assert_eq!(
        reply.cancelled.as_deref(),
        Some("the turn ended before an answer")
    );
    assert!(rt.snapshot(&id).await.unwrap().pending_gates.is_empty());
}

/// The name a launch gives is the session's display name: the hub passes it to the host, which
/// sets it at creation, so the snapshot shows it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn launch_name_reaches_the_session_snapshot() {
    let d = TempDir::new();
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let c = client(&d.path().join("d"));
    let mut req = LaunchRequest::new("claude");
    req.cwd = Some(work.to_string_lossy().into_owned());
    req.name = Some("My named session".into());
    let launched = c.launch(req).await.unwrap();
    let rt = c.runtime(None);
    let snap = rt.snapshot(&launched.id).await.unwrap();
    assert_eq!(snap.display_name.as_deref(), Some("My named session"));
    rt.delete(&launched.id).await.unwrap();
}

/// A launch remembers the directory the host used, not the text the user typed: a directory
/// given through a symlink is stored canonical.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recent_project_is_the_host_normalised_directory() {
    let d = TempDir::new();
    let real = d.path().join("real");
    std::fs::create_dir_all(&real).unwrap();
    let link = d.path().join("link");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let c = client(&d.path().join("d"));
    let typed = link.to_string_lossy().into_owned();
    let mut req = LaunchRequest::new("claude");
    req.cwd = Some(typed.clone());
    c.launch(req).await.unwrap();
    let canonical = wasit_process::plain_path(&std::fs::canonicalize(&real).unwrap());
    let recent = c.recent_projects().await.unwrap();
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0].path, canonical.to_string_lossy());
    assert_ne!(recent[0].path, typed);
}

/// What the desktop bridge's `rpc` rejects with for a failed call: `From<ClientError> for
/// BridgeError` in `apps/desktop/src-tauri/src/bridge.rs` (`ClientError::Marsad(m)` becomes
/// `m.into_rpc()`, `ClientError::Call(CallError::Rpc(r))` becomes `r`), serialised as the webview
/// gets it. The call is `call_traced`, the one the bridge makes.
async fn refused_launch(c: &MarsadClient, req: LaunchRequest) -> Value {
    let reply: Result<Value, ClientError> = c
        .call_traced(None, methods::SESSIONS_LAUNCH, req, None)
        .await;
    let e = reply.expect_err("the launch is refused");
    let rpc = match e {
        ClientError::Marsad(m) => m.into_rpc(),
        ClientError::Call(CallError::Rpc(r)) => r,
        other => panic!("not a refusal of the daemon: {other:?}"),
    };
    serde_json::to_value(rpc).unwrap()
}

/// The message the app's `runtimeRefusal(e, code)` returns for a refusal with `code`
/// (`apps/desktop/src/bridge/api.ts`):
///
/// ```ts
/// const r = e as Partial<W.RpcError> | undefined;
/// if (r?.code === code) return r.message ?? null;
/// const data = r?.data as { marsad_error?: string; cause?: Partial<W.RpcError> } | null | undefined;
/// return data?.marsad_error === "upstream" && data.cause?.code === code ? data.cause.message ?? null : null;
/// ```
fn runtime_refusal<'a>(e: &'a Value, code: &str) -> Option<&'a str> {
    if e["code"] == code {
        return e["message"].as_str();
    }
    let data = &e["data"];
    if data["marsad_error"] == codes::UPSTREAM && data["cause"]["code"] == code {
        return data["cause"]["message"].as_str();
    }
    None
}

/// A launch in a folder that does not exist is refused by the host with the engine's
/// `bad_working_directory`, which reaches the app through the hub as an `upstream` error (its
/// `cause` is the host's error), and nothing is created.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn launching_in_a_missing_folder_is_refused_with_the_engines_reason() {
    let d = TempDir::new();
    let c = client(&d.path().join("d"));
    let missing = d.path().join("no-such-folder");
    let mut req = LaunchRequest::new("claude");
    req.cwd = Some(missing.to_string_lossy().into_owned());
    let e = refused_launch(&c, req).await;
    assert_eq!(e["code"], codes::UPSTREAM, "{e:#}");
    assert!(
        runtime_refusal(&e, engine::BAD_WORKING_DIRECTORY).is_some(),
        "the app does not find the engine's code: {e:#}"
    );
    let named = format!("{:?}", missing.to_string_lossy());
    let msg = runtime_refusal(&e, engine::BAD_WORKING_DIRECTORY).unwrap();
    assert!(msg.contains(&named), "{msg}");
    assert!(
        runtime_refusal(&e, engine::NOTHING_TO_CONTINUE).is_none(),
        "{e:#}"
    );
    assert!(c.runtime(None).list().await.unwrap().is_empty());
}

/// "Continue the most recent conversation" in an existing, empty folder, where the stand-in agent
/// has no conversation (its config directory is this test's own, empty): refused with the
/// engine's `nothing_to_continue`, reaching the app as the same `upstream` shape, and no session
/// is created.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn continue_most_recent_with_nothing_to_continue_is_refused_with_the_engines_reason() {
    let d = TempDir::new();
    let c = client(&d.path().join("d"));
    let folder = d.path().join("empty");
    std::fs::create_dir_all(&folder).unwrap();
    let config = d.path().join("claude-config");
    std::fs::create_dir_all(&config).unwrap();
    let mut req = LaunchRequest::new("claude");
    req.cwd = Some(folder.to_string_lossy().into_owned());
    req.resume = ResumeRequest::Latest;
    req.overrides = OverrideLayer {
        env: vec![(
            "CLAUDE_CONFIG_DIR".into(),
            config.to_string_lossy().into_owned(),
        )],
        ..OverrideLayer::default()
    };
    let e = refused_launch(&c, req).await;
    assert_eq!(e["code"], codes::UPSTREAM, "{e:#}");
    let msg = runtime_refusal(&e, engine::NOTHING_TO_CONTINUE)
        .unwrap_or_else(|| panic!("the app does not find the engine's code: {e:#}"));
    assert!(msg.contains(folder.to_string_lossy().as_ref()), "{msg}");
    assert!(
        runtime_refusal(&e, engine::BAD_WORKING_DIRECTORY).is_none(),
        "{e:#}"
    );
    assert!(
        c.runtime(None).list().await.unwrap().is_empty(),
        "a session was created for the refused launch"
    );
}

/// A daemon (started by a client) with one idle fake session. Returns the client, the daemon's
/// pid and the session's shim and CLI pids.
#[cfg(target_os = "linux")]
async fn daemon_with_an_idle_session(
    d: &TempDir,
    data: &std::path::Path,
) -> (MarsadClient, u32, u32, u32) {
    let work = d.path().join("w");
    std::fs::create_dir_all(&work).unwrap();
    let c = client(data);
    let daemon = c.daemon_info(None).await.unwrap().pid;
    let mut req = LaunchRequest::new("claude");
    req.cwd = Some(work.to_string_lossy().into_owned());
    req.overrides = OverrideLayer {
        env: scenario_env(d.path(), &Scenario::default()),
        ..OverrideLayer::default()
    };
    let id = c.launch(req).await.unwrap().id;
    let mut sub = c.runtime(None).subscribe_session(&id, None);
    while !is_phase(&next_event(&mut sub).await, "idle") {}
    let dir = run_dir(data).join("sessions").join(id.as_str());
    let shim = wasit_shim::ShimClient::connect(&dir).await.unwrap();
    (c, daemon, shim.shim_pid(), shim.child_pid())
}

/// The files process `pid` has open (`/proc/<pid>/fd`).
#[cfg(target_os = "linux")]
fn open_files(pid: u32) -> Vec<std::path::PathBuf> {
    std::fs::read_dir(format!("/proc/{pid}/fd"))
        .unwrap()
        .flatten()
        .filter_map(|e| std::fs::read_link(e.path()).ok())
        .collect()
}

/// The daemon's single-instance lock (and the run directory's guard) are not inherited by what
/// it starts: a session's shim and CLI outlive the daemon on purpose, so a copy of the lock in
/// them would keep "a daemon is running" true after the daemon exited.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lock_fd_not_inherited_by_children() {
    let d = TempDir::new();
    let data = d.path().join("d");
    let (_c, daemon, shim, cli) = daemon_with_an_idle_session(&d, &data).await;
    let lock = wasit_control::lock_path_for(&layout(&data).socket());
    assert!(
        open_files(daemon).contains(&lock),
        "the daemon holds {}",
        lock.display()
    );
    for (what, pid) in [("shim", shim), ("CLI", cli)] {
        let held: Vec<_> = open_files(pid)
            .into_iter()
            .filter(|p| p.to_string_lossy().ends_with(".lock"))
            .filter(|p| {
                p.starts_with(run_dir(&data)) && !p.starts_with(run_dir(&data).join("sessions"))
            })
            .collect();
        assert!(
            held.is_empty(),
            "the {what} holds the daemon's locks: {held:?}"
        );
    }
}

/// `stop` with a running session: the daemon process exits (its lock is free, `stop` succeeds)
/// while the session's shim, which outlives daemons on purpose, stays alive. The aux record
/// shows each step of the stop.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_exits_after_shutdown_with_live_sessions() {
    use wasit_fake_cli::harness::PidWatch;
    let d = TempDir::new();
    let data = d.path().join("d");
    let (c, daemon, shim, _cli) = daemon_with_an_idle_session(&d, &data).await;
    let daemon_watch = PidWatch::open(daemon).expect("the daemon runs");
    let shim_watch = PidWatch::open(shim).expect("the shim runs");
    let st = tokio::time::timeout(
        T,
        tokio::process::Command::new(agent())
            .arg("stop")
            .args(data_args(&data))
            .output(),
    )
    .await
    .expect("stop returned")
    .unwrap();
    assert!(
        st.status.success(),
        "{}",
        String::from_utf8_lossy(&st.stderr)
    );
    assert!(daemon_watch.exited(T).await, "the daemon {daemon} exited");
    assert!(
        !shim_watch.is_gone(),
        "the session's shim outlives the daemon"
    );
    drop(c);
    let aux = std::fs::read_to_string(layout(&data).diag().join("aux.ndjson")).unwrap();
    let steps: Vec<String> = aux
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|r| r["ev"] == "wasl.stop.step")
        .map(|r| r["step"].as_str().unwrap_or_default().to_owned())
        .collect();
    // The close may come before or after the lock is free; the lock ends the wait.
    assert_eq!(steps.first().map(String::as_str), Some("acked"), "{aux}");
    assert_eq!(steps.last().map(String::as_str), Some("lock_free"), "{aux}");
    let log = std::fs::read_to_string(layout(&data).diag().join("daemon.ndjson")).unwrap();
    let ended: Vec<String> = log
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|r| r["ev"] == "wasl.daemon.stop_step")
        .map(|r| r["step"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert_eq!(
        ended,
        [
            "links",
            "peers",
            "connections",
            "marsad.hub",
            "marsad.host",
            "exiting"
        ],
        "{log}"
    );
}
