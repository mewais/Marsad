//! Hub services (the GUI machine's daemon, `serve --hub`): hosts and their links,
//! provisioning, the fleet topic, the store, effective config and session launch.

pub mod auth;
pub mod export;
pub mod fleet;
mod fleet_events;
pub mod gitwatch;
pub mod hostenv;
pub mod hosts;
pub mod ids;
pub mod master;
pub mod provision;
pub mod ring;
pub mod spawn;
pub mod transport;
pub mod workstreams;
mod ws_methods;
pub mod wsl;
pub mod wsl_hold;

use std::sync::Arc;
use std::time::Instant;

use async_trait::async_trait;
use futures::stream::StreamExt;
use marsad_proto::agent::{DaemonInfo, HostPartInfo};
use marsad_proto::agentconfig::{
    AutomaticItem, BaseConfig, BaseRequest, EffectiveConfig, EffectiveRequest, LaunchReply,
    LaunchRequest, LayerScope, OverrideLayer, WorkstreamNodeRef,
};
use marsad_proto::diag::MarsadEvent;
use marsad_proto::export::ExportRequest;
use marsad_proto::hosts::{
    AskpassReply, AskpassRequest, AuthAnswer, AuthCancel, HostDraft, HostEntry, HostEnvSettings,
    HostList, HostRef, LinkStates,
};
use marsad_proto::store::{
    LayerList, LayerSet, NotificationPrefs, RecentProject, RecentProjects, SeenMark, SeenMarkers,
    SettingSet,
};
use marsad_proto::workstream::{
    AddNode, Connect, EdgeHistoryRequest, EdgeRef, FromTemplate, NodeRef, SaveTemplate,
    TemplateList, TemplateRef, WorkstreamDraft, WorkstreamList, WorkstreamRef, WorkstreamState,
    WorkstreamUpdate,
};
use marsad_proto::{methods, topics, Ack, DriverId, HostId, MarsadError, SessionId};
use marsad_store::Store;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use wasit_control::{CallContext, CloseReason, Cursor, EventStream, RpcError, Service};
use wasit_core::DriverRegistry;
use wasit_diag::{Code, Ident, ProjectPath};
use wasit_runtime::wire::{
    methods as rt_methods, topics as rt_topics, CreateSession, CreateSessionReply,
    InventoryRequest, ResumeRequest,
};

use crate::diag;
use crate::util::{now_ms, ok, params, params_or_default};
use fleet::Fleet;
use hosts::Registry;

/// What a launch is for, as automatic-item providers see it.
#[derive(Debug, Clone)]
pub struct LaunchContext {
    pub host: HostId,
    pub driver: DriverId,
    pub project: Option<String>,
    pub session: SessionId,
    pub workstream: Option<WorkstreamNodeRef>,
    /// The daemon of the target host (its binary and socket, e.g. for an MCP server that
    /// talks back to it).
    pub daemon: DaemonInfo,
    /// What the driver's CLI can do (its descriptor's capabilities).
    pub capabilities: wasit_core::DriverCapabilities,
}

impl LaunchContext {
    /// The program a session's tool servers run from on the target host: the host's stable
    /// helper pointer when its daemon reports one (a continued session then follows an
    /// upgrade), else the daemon's own executable.
    pub fn helper(&self) -> String {
        HostPartInfo::of(&self.daemon)
            .and_then(|h| h.launcher)
            .unwrap_or_else(|| self.daemon.exe.clone())
    }
}

/// Supplies items Marsad injects into every launch (e.g. the orchestration MCP server). They
/// are applied after all override layers, locked, with provenance `automatic`.
pub trait AutomaticItems: Send + Sync {
    fn items(&self, ctx: &LaunchContext) -> Vec<AutomaticItem>;
}

/// Whether and how long to wait for a driver's base facts.
#[derive(Clone, Copy)]
struct BaseWait {
    /// At least one probe result is required (`refreshed_at_ms > 0`).
    require_facts: bool,
    /// The probes themselves must have finished (`refreshing == false`).
    require_settled: bool,
}

impl BaseWait {
    fn immediate() -> Self {
        Self {
            require_facts: false,
            require_settled: false,
        }
    }

    fn first_facts() -> Self {
        Self {
            require_facts: true,
            require_settled: false,
        }
    }

    fn settled() -> Self {
        Self {
            require_facts: true,
            require_settled: true,
        }
    }

    fn satisfied(&self, base: &BaseConfig) -> bool {
        let has_facts = base.refreshed_at_ms > 0;
        let settled = !base.refreshing;
        (!self.require_facts || has_facts) && (!self.require_settled || settled)
    }
}

/// The Wasl MCP server (`marsad-agent mcp`), injected into every session so its agent can
/// delegate as soon as a workstream connects it; pre-allowed (`trusted`), since Wasl gates
/// handoffs itself.
pub struct WaslMcp;

impl AutomaticItems for WaslMcp {
    fn items(&self, ctx: &LaunchContext) -> Vec<AutomaticItem> {
        let cfg = wasl_mcp::mcp_server_config(
            std::path::Path::new(&ctx.helper()),
            &["mcp".to_string()],
            std::path::Path::new(&ctx.daemon.socket),
            ctx.session.as_str(),
        );
        vec![AutomaticItem {
            provider: "wasl".into(),
            name: cfg.name,
            value: marsad_proto::agentconfig::ItemValue::McpServer {
                server: cfg.transport,
                waits_for_user: cfg.waits_for_user,
            },
        }]
    }
}

/// The `ask_user` MCP server (`marsad-agent ask-mcp`), injected into sessions whose CLI
/// cannot raise questions Marsad sees (descriptor capability `questions: false`): the agent
/// asks through it and the user answers a question gate like a native one.
pub struct AskUserMcp;

impl AutomaticItems for AskUserMcp {
    fn items(&self, ctx: &LaunchContext) -> Vec<AutomaticItem> {
        if ctx.capabilities.questions {
            return Vec::new();
        }
        let cfg = crate::askmcp::mcp_server_config(
            &ctx.helper(),
            &ctx.daemon.socket,
            ctx.session.as_str(),
        );
        vec![AutomaticItem {
            provider: "marsad".into(),
            name: cfg.name,
            value: marsad_proto::agentconfig::ItemValue::McpServer {
                server: cfg.transport,
                waits_for_user: cfg.waits_for_user,
            },
        }]
    }
}

/// The record's `resume` word for a launch request.
fn resume_code(r: &ResumeRequest) -> Code {
    match r {
        ResumeRequest::New => Code::st("fresh"),
        ResumeRequest::Latest => Code::st("continue"),
        ResumeRequest::Resume { .. } => Code::st("resume"),
    }
}

/// See the module docs.
pub struct HubServices {
    pub registry: Registry,
    pub prompts: auth::Prompts,
    pub store: Store,
    pub fleet: Fleet,
    /// Serves host services on any host (local or routed); used for base layers and creates.
    pub routing: Arc<dyn Service>,
    pub drivers: DriverRegistry,
    pub automatic: Vec<Arc<dyn AutomaticItems>>,
    pub workstreams: workstreams::Workstreams,
    pub git: gitwatch::GitWatch,
    pub envs: hostenv::HostEnvs,
    /// The diagnostics export (`diagnostics.export.start`, the `diagnostics.exports` topic).
    pub exports: export::Exports,
    /// Serialises spawn launches (a retried launch must find the first one's node).
    pub spawn_lock: tokio::sync::Mutex<()>,
}

impl HubServices {
    /// The hosts' aliases and daemon host ids, for the Wasl boundary (`ids`).
    fn host_ids(&self) -> ids::HostIds {
        ids::HostIds::from_entries(&self.registry.list())
    }

    fn host_of(&self, h: Option<HostId>) -> Result<HostId, MarsadError> {
        let id = h.unwrap_or_else(|| self.registry.local().id.clone());
        self.registry
            .get(&id)
            .map(|e| e.id)
            .ok_or_else(|| MarsadError::NotFound {
                what: format!("host {id}"),
            })
    }

    /// Call a host service on `host`.
    async fn on_host<P: Serialize, R: DeserializeOwned>(
        &self,
        ctx: &CallContext,
        host: &HostId,
        method: &str,
        p: P,
    ) -> Result<R, MarsadError> {
        let mut c = ctx.clone();
        c.host = Some(host.clone());
        let v = self
            .routing
            .call(c, method, serde_json::to_value(p).map_err(MarsadError::io)?)
            .await
            .map_err(|e| MarsadError::Upstream {
                message: format!("{method} on {host}: {e}"),
                cause: e,
            })?;
        serde_json::from_value(v).map_err(|e| MarsadError::io(format!("{method} reply: {e}")))
    }

    /// The driver's base configuration on `host` for a launch in `project`. The wait is decided
    /// by the host-wide facts for the driver (the discovery entry with no project): a launch
    /// needs them to exist (`wait`), and never waits for a folder's own probes, since the agent
    /// reads its project config itself at launch. The folder's base is fetched once the wait is
    /// over and returned as it is, even while its own probes still refresh.
    async fn settled_base(
        &self,
        ctx: &CallContext,
        host: &HostId,
        driver: &DriverId,
        project: Option<String>,
        wait: BaseWait,
    ) -> Result<BaseConfig, MarsadError> {
        self.await_host_facts(ctx, host, driver, wait).await?;
        self.on_host(
            ctx,
            host,
            methods::AGENTCONFIG_BASE,
            BaseRequest {
                driver: driver.clone(),
                project,
                refresh: false,
            },
        )
        .await
    }

    /// Returns once the host-wide base of `driver` satisfies `wait`, logging the wait once when
    /// it has to begin and once when it settles. The wait is event-driven: it re-reads the base
    /// on each change of the host's inventory (subscribed with no project, so only host-wide
    /// changes wake it). The subscription is opened before the check that follows, so a change
    /// after it is an event and a change before it is seen by that check.
    async fn await_host_facts(
        &self,
        ctx: &CallContext,
        host: &HostId,
        driver: &DriverId,
        wait: BaseWait,
    ) -> Result<(), MarsadError> {
        let request = BaseRequest {
            driver: driver.clone(),
            project: None,
            refresh: false,
        };
        let base: BaseConfig = self
            .on_host(ctx, host, methods::AGENTCONFIG_BASE, request.clone())
            .await?;
        if wait.satisfied(&base) {
            return Ok(());
        }

        let started = Instant::now();
        // Once per launch that has to wait: the host is still probing. Content-free (the host's id).
        crate::hub_events::launch_waiting_inventory(host);
        let mut c = ctx.clone();
        c.host = Some(host.clone());
        let params =
            serde_json::to_value(InventoryRequest { project: None }).map_err(MarsadError::io)?;
        let mut changes = self
            .routing
            .subscribe(c, rt_topics::DRIVERS_INVENTORY, params, None)
            .await
            .map_err(|e| MarsadError::Upstream {
                message: format!("{} on {host}: {e}", rt_topics::DRIVERS_INVENTORY),
                cause: e,
            })?;
        loop {
            let base: BaseConfig = self
                .on_host(ctx, host, methods::AGENTCONFIG_BASE, request.clone())
                .await?;
            if wait.satisfied(&base) {
                crate::hub_events::launch_inventory_settled(
                    host,
                    started.elapsed().as_millis() as u64,
                );
                return Ok(());
            }
            match changes.next().await {
                Some(Ok(_)) => {}
                Some(Err(reason)) => {
                    return Err(MarsadError::Upstream {
                        message: format!(
                            "{} on {host} ended before {driver}'s probes finished: {reason:?}",
                            rt_topics::DRIVERS_INVENTORY
                        ),
                        cause: RpcError::internal(format!("{reason:?}")),
                    })
                }
                None => {
                    return Err(MarsadError::Upstream {
                        message: format!(
                            "{} on {host} ended before {driver}'s probes finished",
                            rt_topics::DRIVERS_INVENTORY
                        ),
                        cause: RpcError::internal("inventory stream closed"),
                    })
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn effective(
        &self,
        ctx: &CallContext,
        host: &HostId,
        driver: &DriverId,
        project: Option<String>,
        workstream: Option<WorkstreamNodeRef>,
        session: &SessionId,
        stored_session: bool,
        overrides: Option<OverrideLayer>,
        resume: Option<&ResumeRequest>,
        need_probe_validation: bool,
    ) -> Result<EffectiveConfig, MarsadError> {
        let desc = self
            .drivers
            .get(driver)
            .map_err(|_| MarsadError::invalid(format!("unknown driver {driver}")))?;
        // Waiting policy:
        // - A stored session's effective settings already exist, as does a resume/continue launch:
        //   use the last known base immediately (even if the host is still probing).
        // - A fresh launch waits only until the host-wide facts for the driver exist (first_facts),
        //   never for a folder's own probes, or, when the request needs probe-only data to validate,
        //   until the host-wide probes settle. The only probe-only validation today is a chosen
        //   model (needs the probed model list).
        let wait = if stored_session
            || matches!(
                resume,
                Some(ResumeRequest::Latest | ResumeRequest::Resume { .. })
            ) {
            BaseWait::immediate()
        } else if need_probe_validation {
            BaseWait::settled()
        } else {
            BaseWait::first_facts()
        };
        let base = self
            .settled_base(ctx, host, driver, project.clone(), wait)
            .await?;
        let mut scopes = vec![LayerScope::Global, LayerScope::Host { host: host.clone() }];
        if let Some(w) = &workstream {
            scopes.push(LayerScope::WorkstreamNode {
                workstream: w.workstream.clone(),
                node: w.node.clone(),
            });
        }
        let session_scope = LayerScope::Session {
            host: host.clone(),
            session: session.clone(),
        };
        if stored_session {
            scopes.push(session_scope.clone());
        }
        let mut layers = Vec::new();
        for s in scopes {
            let l = self.store.layer(s.clone()).await?;
            if !l.is_empty() {
                layers.push((s, l));
            }
        }
        if let Some(o) = overrides.filter(|o| !o.is_empty()) {
            layers.push((session_scope, o));
        }
        let daemon: DaemonInfo = self.on_host(ctx, host, methods::DAEMON_INFO, ()).await?;
        let lctx = LaunchContext {
            host: host.clone(),
            driver: driver.clone(),
            project,
            session: session.clone(),
            workstream,
            daemon,
            capabilities: desc.capabilities(),
        };
        let automatic: Vec<AutomaticItem> =
            self.automatic.iter().flat_map(|p| p.items(&lctx)).collect();
        Ok(wasit_core::settings::merge(
            driver,
            &base.items,
            &layers,
            &automatic,
            desc.as_ref(),
        ))
    }

    /// `sessions.launch`, recorded once (`launch`) whether it succeeds or fails.
    async fn launch(
        &self,
        ctx: &CallContext,
        r: LaunchRequest,
    ) -> Result<LaunchReply, MarsadError> {
        let started = Instant::now();
        let host = Ident::new(
            &r.host
                .clone()
                .unwrap_or_else(|| self.registry.local().id.clone())
                .to_string(),
        );
        let driver = Ident::new(&r.driver.to_string());
        let resume = resume_code(&r.resume);
        let first_prompt = r.first_prompt.as_deref().is_some_and(|p| !p.is_empty());
        let cwd = r.cwd.as_deref().map(ProjectPath::new);
        let named = r.id.as_ref().map(|s| Ident::new(&s.to_string()));
        let res = self.launch_session(ctx, r).await;
        let (session, outcome, error) = match &res {
            Ok(reply) => (
                Some(Ident::new(&reply.id.to_string())),
                Code::st("ok"),
                None,
            ),
            Err(e) => {
                let rpc = e.clone().into_rpc();
                (
                    named,
                    Code::st("error"),
                    Some(diag::foreign(&rpc.code, &rpc.message)),
                )
            }
        };
        diag::emit(MarsadEvent::Launch {
            trace: ctx.trace.clone(),
            host,
            session,
            driver,
            resume,
            first_prompt,
            cwd,
            ms: diag::ms(started),
            outcome,
            error,
        });
        res
    }

    async fn launch_session(
        &self,
        ctx: &CallContext,
        r: LaunchRequest,
    ) -> Result<LaunchReply, MarsadError> {
        let host = self.host_of(r.host.clone())?;
        if let Some(snap) = self.existing_launch(ctx, &host, &r).await {
            // Launched before under this id (a repeated launch after a hub restart).
            let eff = self
                .effective(
                    ctx,
                    &host,
                    &r.driver,
                    r.cwd.clone(),
                    r.workstream.clone(),
                    &snap.id,
                    true,
                    None,
                    Some(&r.resume),
                    false,
                )
                .await?;
            return Ok(LaunchReply {
                host,
                id: snap.id,
                effective: eff,
                unsupported: Vec::new(),
            });
        }
        // The session starts in the host's environment settings as stored now.
        self.envs.ensure(&host).await?;
        // The id is chosen here so the session layer can be stored under it.
        let id = r.id.clone().unwrap_or_else(SessionId::random);
        let eff = self
            .effective(
                ctx,
                &host,
                &r.driver,
                r.cwd.clone(),
                r.workstream.clone(),
                &id,
                false,
                Some(r.overrides.clone()),
                Some(&r.resume),
                r.model.is_some(),
            )
            .await?;
        let mut create = CreateSession::new(r.driver.clone());
        create.id = Some(id.clone());
        create.cwd = r.cwd.clone();
        create.model = r.model;
        create.mode = r.mode;
        create.first_prompt = r.first_prompt;
        create.name = r.name;
        create.resume = r.resume;
        create.labels = r.labels;
        create.config = eff.agent_config();
        let reply: CreateSessionReply = self
            .on_host(ctx, &host, rt_methods::SESSIONS_CREATE, create)
            .await?;
        if !r.overrides.is_empty() {
            self.store
                .set_layer(
                    LayerScope::Session {
                        host: host.clone(),
                        session: reply.id.clone(),
                    },
                    r.overrides,
                )
                .await?;
        }
        // Remember the directory the host actually used (`~` expanded, canonical); the request's
        // text is only the fallback when the host reported none.
        let used_cwd = reply
            .cwd
            .filter(|c| !c.trim().is_empty())
            .or_else(|| r.cwd.clone());
        if let Some(path) = used_cwd {
            self.store
                .add_recent(RecentProject {
                    host: host.clone(),
                    path,
                    last_used_ms: 0,
                })
                .await?;
        }
        Ok(LaunchReply {
            host,
            id: reply.id,
            effective: eff,
            unsupported: reply.unsupported,
        })
    }

    async fn mark_all_seen(&self) -> Result<SeenMarkers, MarsadError> {
        let now = now_ms();
        let marks: Vec<SeenMark> = self
            .fleet
            .snapshot()
            .await
            .into_iter()
            .flat_map(|h| {
                let host = h.host.id.clone();
                h.sessions.into_iter().map(move |s| SeenMark {
                    host: host.clone(),
                    session: s.id,
                    cursor: s.cursor,
                    at_ms: now,
                })
            })
            .collect();
        Ok(SeenMarkers {
            markers: self.store.mark_seen(marks).await?,
        })
    }

    async fn dispatch(
        &self,
        ctx: &CallContext,
        method: &str,
        p: Value,
    ) -> Result<Value, MarsadError> {
        let enc = |v: Result<Value, RpcError>| v.map_err(|e| MarsadError::io(e.message));
        let dec = |e: RpcError| {
            MarsadError::from_rpc(&e).unwrap_or_else(|| MarsadError::invalid(e.message))
        };
        match method {
            methods::HOSTS_LIST => enc(ok(HostList {
                hosts: self.registry.list(),
            })),
            methods::HOSTS_ADD => {
                let d: HostDraft = params(p).map_err(dec)?;
                enc(ok(self.registry.add(d).await?))
            }
            methods::HOSTS_UPDATE => {
                let e: HostEntry = params(p).map_err(dec)?;
                enc(ok(self.registry.update(e).await?))
            }
            methods::HOSTS_REMOVE => {
                let r: HostRef = params(p).map_err(dec)?;
                self.registry.remove(&r.id).await?;
                enc(ok(Ack {}))
            }
            methods::FLEET_GIT_REFRESH => {
                let r: marsad_proto::fleet::GitRefresh = params(p).map_err(dec)?;
                let host = self.host_of(Some(r.host))?;
                self.git.touch(host, r.cwd);
                enc(ok(Ack {}))
            }
            methods::HOSTS_RECONNECT => {
                let r: HostRef = params(p).map_err(dec)?;
                self.registry.reconnect(&r.id).await?;
                enc(ok(Ack {}))
            }
            methods::HOSTS_PIN => {
                let r: marsad_proto::hosts::HostPin = params(p).map_err(dec)?;
                self.registry.pin(&r.id, r.node).await?;
                enc(ok(Ack {}))
            }
            methods::HOSTS_DISCONNECT => {
                let r: HostRef = params(p).map_err(dec)?;
                self.registry.disconnect(&r.id).await?;
                enc(ok(Ack {}))
            }
            methods::HOSTS_SIGNOUT => {
                let r: HostRef = params(p).map_err(dec)?;
                self.registry.signout(&r.id).await?;
                enc(ok(Ack {}))
            }
            methods::HOSTS_AUTH_ANSWER => {
                let r: AuthAnswer = params(p).map_err(dec)?;
                let already_answered = self.prompts.answer(&r.host, r.id, r.answer)?;
                enc(ok(marsad_proto::hosts::AuthAnswered { already_answered }))
            }
            methods::HOSTS_AUTH_CANCEL => {
                let r: AuthCancel = params(p).map_err(dec)?;
                let already_answered = self.prompts.cancel(&r.host, r.id)?;
                enc(ok(marsad_proto::hosts::AuthAnswered { already_answered }))
            }
            methods::HOSTS_ASKPASS => {
                let r: AskpassRequest = params(p).map_err(dec)?;
                if self.registry.get(&r.host).is_none() {
                    return Err(MarsadError::NotFound {
                        what: format!("host {}", r.host),
                    });
                }
                let answer = self.prompts.ask(r.host, r.attempt, r.prompt).await?;
                enc(ok(AskpassReply { answer }))
            }
            methods::HOSTS_ENVIRONMENT_GET => {
                let r: HostRef = params(p).map_err(dec)?;
                let host = self.host_of(Some(r.id))?;
                enc(ok(self.envs.get(&host).await?))
            }
            methods::HOSTS_ENVIRONMENT_SET => {
                // Not `params`: a decoding error could quote a secret value.
                let mut s: HostEnvSettings = serde_json::from_value(p)
                    .map_err(|_| MarsadError::invalid("not host environment settings"))?;
                s.host = self.host_of(Some(s.host))?;
                enc(ok(self.envs.set(s).await?))
            }
            methods::HOSTS_ENVIRONMENT_TEST => {
                let r: HostRef = params(p).map_err(dec)?;
                let host = self.host_of(Some(r.id))?;
                enc(ok(self.envs.test(&host).await?))
            }
            methods::HOSTS_ENVIRONMENT_SECRETS => enc(ok(self.store.secrets_location().clone())),
            methods::HOSTS_IMPORT_SUGGESTIONS => enc(ok(self.registry.import_suggestions().await)),
            methods::HOSTS_WSL_DISTROS => enc(ok(wsl::distros().await)),
            methods::AGENTCONFIG_EFFECTIVE => {
                let r: EffectiveRequest = params(p).map_err(dec)?;
                let host = self.host_of(r.host)?;
                let (session, stored) = match r.session {
                    Some(s) => (s, true),
                    None => (SessionId::random(), false),
                };
                enc(ok(self
                    .effective(
                        ctx,
                        &host,
                        &r.driver,
                        r.project,
                        r.workstream,
                        &session,
                        stored,
                        r.overrides,
                        None,
                        false,
                    )
                    .await?))
            }
            methods::SESSIONS_LAUNCH => {
                let r: LaunchRequest = params(p).map_err(dec)?;
                enc(ok(self.launch(ctx, r).await?))
            }
            methods::DIAGNOSTICS_EXPORT_START => {
                let r: ExportRequest = params_or_default(p).map_err(dec)?;
                enc(ok(self.exports.start(r).await?))
            }
            methods::STORE_SETTINGS_GET => enc(ok(self.store.settings().await?)),
            methods::STORE_SETTINGS_SET => {
                let r: SettingSet = params(p).map_err(dec)?;
                enc(ok(self.store.set_setting(r.key, r.value).await?))
            }
            methods::STORE_NOTIFICATIONS_GET => enc(ok(self.store.notifications().await?)),
            methods::STORE_NOTIFICATIONS_SET => {
                let r: NotificationPrefs = params(p).map_err(dec)?;
                self.store.set_notifications(r).await?;
                enc(ok(r))
            }
            methods::STORE_LAYERS_LIST => enc(ok(LayerList {
                layers: self.store.layers().await?,
            })),
            methods::STORE_LAYERS_GET => {
                let s: LayerScope = params(p).map_err(dec)?;
                enc(ok(self.store.layer(s).await?))
            }
            methods::STORE_LAYERS_SET => {
                let r: LayerSet = params(p).map_err(dec)?;
                self.store.set_layer(r.scope, r.layer).await?;
                enc(ok(Ack {}))
            }
            methods::STORE_SEEN_LIST => enc(ok(SeenMarkers {
                markers: self.store.seen().await?,
            })),
            methods::STORE_SEEN_MARK => {
                let m: SeenMark = params(p).map_err(dec)?;
                self.store.mark_seen(vec![m]).await?;
                enc(ok(Ack {}))
            }
            methods::STORE_SEEN_MARK_ALL => enc(ok(self.mark_all_seen().await?)),
            methods::STORE_RECENT_LIST => enc(ok(RecentProjects {
                projects: self.store.recent().await?,
            })),
            methods::STORE_RECENT_ADD => {
                let r: RecentProject = params(p).map_err(dec)?;
                enc(ok(RecentProjects {
                    projects: self.store.add_recent(r).await?,
                }))
            }
            methods::WS_SPAWN_PLAN => {
                let a: wasl_proto::SpawnAsk = params(p).map_err(dec)?;
                enc(ok(self.spawn_plan(ctx, a).await?))
            }
            methods::WS_SPAWN_LAUNCH => {
                let l: wasl_proto::SpawnLaunch = params(p).map_err(dec)?;
                enc(ok(self.spawn_launch(ctx, l).await?))
            }
            methods::WS_SPAWN_DISMISS => {
                let d: wasl_proto::DismissAsk = params(p).map_err(dec)?;
                enc(ok(self.spawn_dismiss(ctx, d).await?))
            }
            methods::WS_SPAWNABLE => {
                let a: wasl_proto::SpawnableAsk = params(p).map_err(dec)?;
                enc(ok(self.spawnable(ctx, a).await?))
            }
            methods::WS_LIST => enc(ok(WorkstreamList {
                workstreams: self.workstreams.list().await?,
            })),
            methods::WS_GET => {
                let r: WorkstreamRef = params(p).map_err(dec)?;
                enc(ok(self.workstreams.get(&r.id).await?))
            }
            methods::WS_CREATE => {
                let d: WorkstreamDraft = params(p).map_err(dec)?;
                enc(ok(self.ws_create(d).await?))
            }
            methods::WS_UPDATE => {
                let u: WorkstreamUpdate = params(p).map_err(dec)?;
                enc(ok(self.ws_update(u).await?))
            }
            methods::WS_DELETE => {
                let r: WorkstreamRef = params(p).map_err(dec)?;
                self.workstreams.delete(&r.id).await?;
                enc(ok(Ack {}))
            }
            methods::WS_LAUNCH => {
                let r: WorkstreamRef = params(p).map_err(dec)?;
                enc(ok(self.ws_launch(ctx, &r.id).await?))
            }
            methods::WS_ADD_NODE => {
                let a: AddNode = params(p).map_err(dec)?;
                enc(ok(self.ws_add_node(ctx, a).await?))
            }
            methods::WS_REMOVE_NODE => {
                let r: NodeRef = params(p).map_err(dec)?;
                enc(ok(self.ws_remove_node(r).await?))
            }
            methods::WS_CONNECT => {
                let c: Connect = params(p).map_err(dec)?;
                enc(ok(self.ws_connect(c, true).await?))
            }
            methods::WS_SET_POLICY => {
                let c: Connect = params(p).map_err(dec)?;
                enc(ok(self.ws_connect(c, false).await?))
            }
            methods::WS_DISCONNECT => {
                let r: EdgeRef = params(p).map_err(dec)?;
                enc(ok(self.ws_disconnect(r).await?))
            }
            methods::WS_PAUSE | methods::WS_RESUME | methods::WS_ARCHIVE => {
                let r: WorkstreamRef = params(p).map_err(dec)?;
                let to = match method {
                    methods::WS_PAUSE => WorkstreamState::Paused,
                    methods::WS_RESUME => WorkstreamState::Running,
                    _ => WorkstreamState::Archived,
                };
                enc(ok(self.ws_set_state(ctx, &r.id, to).await?))
            }
            methods::WS_SAVE_TEMPLATE => {
                let s: SaveTemplate = params(p).map_err(dec)?;
                enc(ok(self.ws_save_template(s).await?))
            }
            methods::WS_FROM_TEMPLATE => {
                let f: FromTemplate = params(p).map_err(dec)?;
                enc(ok(self.ws_from_template(f).await?))
            }
            methods::WS_TEMPLATES_LIST => enc(ok(TemplateList {
                templates: self.store.templates().await?,
            })),
            methods::WS_TEMPLATES_DELETE => {
                let r: TemplateRef = params(p).map_err(dec)?;
                self.store.delete_template(r.id).await?;
                enc(ok(Ack {}))
            }
            methods::WS_HISTORY => {
                let r: EdgeHistoryRequest = params(p).map_err(dec)?;
                enc(ok(self.ws_history(ctx, r).await?))
            }
            other => Err(MarsadError::NotFound {
                what: format!("method {other}"),
            }),
        }
    }

    /// `hosts.links`: the full map first, then again on every change.
    fn links(&self, from: Option<Cursor>) -> EventStream {
        let rx = self.registry.hub().states();
        let start = from
            .as_ref()
            .and_then(|c| c.as_str().rsplit('.').next())
            .and_then(|n| n.parse::<u64>().ok())
            .unwrap_or(0);
        futures::stream::unfold((rx, start, true), |(mut rx, n, first)| async move {
            if !first && rx.changed().await.is_err() {
                return None;
            }
            let states = rx.borrow_and_update().clone();
            let v = serde_json::to_value(LinkStates { states }).map_err(|e| CloseReason::Error {
                error: RpcError::internal(e.to_string()),
            });
            let n = n + 1;
            Some((
                v.map(|v| (Cursor::new(format!("links.{n}")), v)),
                (rx, n, false),
            ))
        })
        .boxed()
    }
}

#[async_trait]
impl Service for HubServices {
    async fn call(&self, ctx: CallContext, method: &str, p: Value) -> Result<Value, RpcError> {
        self.dispatch(&ctx, method, p).await.map_err(|e| match e {
            MarsadError::NotFound { what } if what == format!("method {method}") => {
                RpcError::method_not_found(method)
            }
            e => e.into_rpc(),
        })
    }

    async fn subscribe(
        &self,
        _ctx: CallContext,
        topic: &str,
        _params: Value,
        from: Option<Cursor>,
    ) -> Result<EventStream, RpcError> {
        match topic {
            topics::FLEET => self.fleet.subscribe(from).await,
            topics::HOSTS_LINKS => Ok(self.links(from)),
            topics::WORKSTREAMS => self.workstreams.subscribe(from).await,
            topics::DIAGNOSTICS_EXPORTS => self.exports.subscribe(from).await,
            _ => Err(RpcError::topic_not_found(topic)),
        }
    }
}
