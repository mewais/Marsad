//! marsad-client — the typed async client of the local Marsad daemon (the hub). This is what
//! the Tauri shell (and later phones) use.
//!
//! * [`MarsadClient::connect`] supervises one link to the daemon's local endpoint
//!   (`wasit_control::Supervised`: reconnect with backoff, durable subscriptions resume from
//!   their cursors). Before each connect it makes sure a hub daemon of the agent's build or a
//!   newer one serves (`wasl_daemon::ensure_daemon`: `marsad-agent serve --hub …` is started
//!   detached when none runs, and replaces an older one).
//! * Every Marsad method and topic is a typed method here; the Wasit runtime's methods
//!   (sessions, commands, history, session events) are reached through
//!   [`MarsadClient::runtime`] for any host.

#![forbid(unsafe_code)]

mod diag;

use std::ffi::OsString;
use std::marker::PhantomData;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use marsad_proto::agent::DaemonInfo;
use marsad_proto::agentconfig::{
    BaseConfig, BaseRequest, EffectiveConfig, EffectiveRequest, LaunchReply, LaunchRequest,
    LayerScope, OverrideLayer,
};
use marsad_proto::fleet::FleetEvent;
use marsad_proto::fs::{FsExists, FsHome, FsListRequest, FsListing, FsPathRequest};
use marsad_proto::git::{
    DiffSide, GitCommitReply, GitCommitRequest, GitDiff, GitDiffRequest, GitDiscardRequest,
    GitStatus, GitStatusRequest, GitTarget,
};
use marsad_proto::hosts::{
    HostDraft, HostEntry, HostList, HostPin, HostRef, ImportSuggestions, LinkStates,
};
use marsad_proto::pty::{
    PtyEvent, PtyInfo, PtyInputRequest, PtyList, PtyRef, PtyResizeRequest, PtyStartRequest,
    PtyStarted,
};
use marsad_proto::store::{
    NotificationPrefs, RecentProject, RecentProjects, SeenMark, SeenMarkers, SettingSet, Settings,
    StoredLayer,
};
use marsad_proto::workstream::{
    AddNode, Connect, EdgeHistoryPage, EdgeHistoryRequest, EdgeRef, FromTemplate,
    LaunchWorkstreamReply, NodeRef, SaveTemplate, TemplateList, TemplateRef, Workstream,
    WorkstreamDraft, WorkstreamList, WorkstreamRef, WorkstreamTemplate, WorkstreamUpdate,
    WorkstreamsEvent,
};
use marsad_proto::{methods, topics, Ack, DriverId, HostId, MarsadError, SessionId};
use serde::de::DeserializeOwned;
use serde::Serialize;
use wasit_control::{
    connector, CallError, ClientOptions, ConnectError, ControlClient, Cursor, DurableOpts,
    DurableSubscription, Endpoint, Hello, RequestOpts, RpcError, Supervised, SupervisedOptions,
    TraceId, UPDATE_REQUIRED,
};
use wasit_runtime::wire::{methods as rt_methods, ContinueReply, ContinueRequest};
use wasit_runtime::RuntimeClient;
use wasl_daemon::{EnsureError, EnsureSpec, Ensured, Layout};
use wasl_proto::daemon::{DaemonIdentity, ReplacePolicy, CLIENT_FEATURE};

/// A failed call.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum ClientError {
    /// The daemon refused or failed the operation.
    #[error(transparent)]
    Marsad(MarsadError),
    /// Transport / protocol failure, or an error without typed data.
    #[error(transparent)]
    Call(CallError),
}

impl ClientError {
    fn from_call(e: CallError) -> Self {
        match &e {
            CallError::Rpc(rpc) => match MarsadError::from_rpc(rpc) {
                Some(m) => ClientError::Marsad(m),
                None => ClientError::Call(e),
            },
            _ => ClientError::Call(e),
        }
    }
}

/// How to reach (and if needed start) the local daemon.
#[derive(Debug, Clone)]
pub struct ClientConfig {
    /// The data root (`wasl_daemon::default_root()` for the user's daemon).
    pub data_dir: PathBuf,
    /// The machine-local runtime directory of the daemon (its `daemon.sock`, the lock beside
    /// it, its shims' endpoints). `None`: this machine's default for `data_dir`
    /// (`$WASL_RUNTIME_DIR` or the platform's runtime base, see `wasl_daemon::layout`).
    /// Every path the client derives from the layout (the endpoint it dials, the daemon's log)
    /// and the `--run-dir` of a daemon it starts come from this one value, resolved by
    /// [`ClientConfig::layout`] (also when `None`, with `$WASL_RUNTIME_DIR`), so the client and
    /// its daemon cannot disagree about where the daemon lives.
    pub run_dir: Option<PathBuf>,
    /// Endpoint path (default: the layout's, see `run_dir`).
    pub socket: Option<PathBuf>,
    /// Make sure a daemon of the agent's build (or a newer one) serves before each connect:
    /// start one when none runs, replace one that is older (`wasl_daemon::ensure_daemon`).
    pub start_daemon: bool,
    /// The daemon binary (default: `$MARSAD_AGENT_BIN`, else `marsad-agent` next to the
    /// running executable, else on `PATH`).
    pub agent_bin: Option<PathBuf>,
    /// Extra arguments for `serve` (e.g. `--driver-bin`).
    pub serve_args: Vec<String>,
    /// Environment set on a daemon this client starts (on top of its own environment).
    pub daemon_env: Vec<(String, String)>,
    /// The hello of every connection; [`ClientConfig::new`] adds the daemon protocol feature the
    /// daemon admits clients by.
    pub hello: Hello,
    /// Per-call deadline.
    pub deadline: Duration,
    /// How long a call waits for a disconnected link.
    pub wait_connected: Duration,
    pub supervise: wasit_control::SupervisedConfig,
    /// This machine's key, asked for once (see [`MachineKey`]).
    machine: Arc<MachineKey>,
    /// The identity the agent's daemon serves with, asked of the agent once.
    own: Arc<tokio::sync::OnceCell<DaemonIdentity>>,
}

/// This machine's key, asked for once per configuration. Asking the machine runs processes
/// (`ioreg`, `reg`, `getconf`), so it must not run on every dial. The clones of a configuration
/// share it: the key depends on the machine, not on the paths.
#[derive(Default, Debug)]
struct MachineKey(OnceLock<Result<String, (std::io::ErrorKind, String)>>);

impl MachineKey {
    fn get_or_resolve(
        &self,
        resolve: impl FnOnce() -> std::io::Result<String>,
    ) -> std::io::Result<String> {
        self.0
            .get_or_init(|| resolve().map_err(|e| (e.kind(), e.to_string())))
            .clone()
            .map_err(|(kind, msg)| std::io::Error::new(kind, msg))
    }
}

impl ClientConfig {
    pub fn new(data_dir: impl Into<PathBuf>, mut hello: Hello) -> Self {
        if !hello.features.iter().any(|f| f == CLIENT_FEATURE) {
            hello.features.push(CLIENT_FEATURE.to_string());
        }
        ClientConfig {
            data_dir: data_dir.into(),
            run_dir: None,
            socket: None,
            start_daemon: true,
            agent_bin: None,
            serve_args: Vec::new(),
            daemon_env: Vec::new(),
            hello,
            deadline: Duration::from_secs(120),
            wait_connected: Duration::from_secs(30),
            supervise: wasit_control::SupervisedConfig::default(),
            machine: Arc::default(),
            own: Arc::default(),
        }
    }

    pub fn socket_path(&self) -> PathBuf {
        match self.layout() {
            Ok(l) => l.socket(),
            Err(e) => {
                // The daemon refuses to start in this state too and logs why; this path only
                // names where it would have listened.
                diag::runtime_dir_failed(&e);
                self.socket
                    .clone()
                    .unwrap_or_else(|| self.data_dir.join("daemon.sock"))
            }
        }
    }

    /// This machine's layout of `data_dir` with the runtime directory of `run_dir` and the
    /// endpoint of `socket`: the one place the client computes it, as the daemon does.
    ///
    /// The machine key is asked for once; the runtime directory is checked and created on every
    /// call (it may have been removed meanwhile, e.g. by a temp-file cleaner).
    pub fn layout(&self) -> std::io::Result<Layout> {
        let mut first = None;
        let machine = self.machine.get_or_resolve(|| {
            let l = Layout::resolve(self.data_dir.clone(), self.run_dir.clone())?;
            let key = l.machine.clone();
            first = Some(l);
            Ok(key)
        })?;
        let layout = match first {
            Some(l) => l,
            None => {
                Layout::resolve_with_machine(self.data_dir.clone(), self.run_dir.clone(), machine)?
            }
        };
        Ok(layout.with_socket(self.socket.clone()))
    }

    /// The hello this client connects with: the configured one, carrying this installation's
    /// client id ([`marsad_proto::INSTALL_PART`]) unless it names one itself.
    fn hello(&self) -> std::io::Result<Hello> {
        if self.hello.client_id().is_some() {
            return Ok(self.hello.clone());
        }
        let file = self
            .layout()?
            .part_dir(marsad_proto::INSTALL_PART)
            .join(marsad_proto::INSTALL_ID_FILE);
        let id = wasit_control::client_id::load_or_create(&file)?;
        Ok(self.hello.clone().with_client(id))
    }

    pub fn endpoint(&self) -> Endpoint {
        wasit_control::local_endpoint(&self.socket_path())
    }

    fn agent(&self) -> PathBuf {
        if let Some(p) = &self.agent_bin {
            return p.clone();
        }
        if let Some(p) = std::env::var_os("MARSAD_AGENT_BIN") {
            return PathBuf::from(p);
        }
        let name = format!("marsad-agent{}", std::env::consts::EXE_SUFFIX);
        std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(|d| d.join(&name)))
            .filter(|p| p.is_file())
            .unwrap_or_else(|| PathBuf::from(name))
    }

    /// The flags of the hub daemon this client starts in `layout`.
    fn serve_flags(&self, layout: &Layout) -> Vec<OsString> {
        let mut flags: Vec<OsString> = vec![
            "--hub".into(),
            "--root".into(),
            self.data_dir.clone().into(),
            "--run-dir".into(),
            layout.run.clone().into(),
        ];
        if let Some(s) = &self.socket {
            flags.extend(["--socket".into(), s.clone().into()]);
        }
        flags.extend(self.serve_args.iter().map(OsString::from));
        flags
    }
}

/// Makes sure a hub daemon of the agent's build, or a newer one, serves `cfg`'s layout (starts
/// one when none runs, replaces an older one) and returns its endpoint. No deadline: a daemon's
/// start takes as long as the host's login environment does; dropping the dial gives up.
async fn ensure(cfg: &ClientConfig) -> Result<PathBuf, ConnectError> {
    // The first layout asks the machine for its key (a process on some platforms): off the
    // async path.
    let layout_cfg = cfg.clone();
    let layout = tokio::task::spawn_blocking(move || layout_cfg.layout())
        .await
        .map_err(|e| ConnectError::Spawn(format!("runtime directory: {e}")))?
        .map_err(|e| ConnectError::Spawn(format!("runtime directory: {e}")))?;
    // The daemon's stderr file lives in its data directory.
    tokio::fs::create_dir_all(&layout.data)
        .await
        .map_err(|e| ConnectError::Spawn(format!("{}: {e}", layout.data.display())))?;
    let agent = cfg.agent();
    let flags = cfg.serve_flags(&layout);
    let own = cfg
        .own
        .get_or_try_init(|| wasl_daemon::identity_of_exe(&agent, &flags))
        .await
        .map_err(|e| ConnectError::Spawn(format!("{}: {e}", agent.display())))?
        .clone();
    let spec = EnsureSpec {
        layout,
        exe: agent,
        args: std::iter::once(OsString::from("serve"))
            .chain(flags)
            .collect(),
        env: cfg
            .daemon_env
            .iter()
            .map(|(k, v)| (OsString::from(k), OsString::from(v)))
            .collect(),
        own,
        policy: ReplacePolicy::Automatic,
        hello: cfg.hello.clone(),
    };
    match wasl_daemon::ensure_daemon(spec).await {
        Ok(e) => {
            if let Ensured::Started(i) | Ensured::Replaced { now: i, .. } = &e {
                diag::daemon_started(i.pid, &i.identity.build);
            }
            Ok(PathBuf::from(&e.info().socket))
        }
        Err(EnsureError::UpdateRequired(words)) => {
            Err(ConnectError::Refused(RpcError::new(UPDATE_REQUIRED, words)))
        }
        Err(EnsureError::Connect(e)) => Err(e),
        Err(e) => Err(ConnectError::Spawn(e.to_string())),
    }
}

async fn dial(
    cfg: Arc<ClientConfig>,
    starting: Arc<tokio::sync::Mutex<()>>,
) -> Result<ControlClient, ConnectError> {
    let socket = if cfg.start_daemon {
        // One start at a time from this client; the daemon's own lock handles others.
        let _g = starting.lock().await;
        ensure(&cfg).await?
    } else {
        let endpoint_cfg = cfg.clone();
        tokio::task::spawn_blocking(move || endpoint_cfg.socket_path())
            .await
            .map_err(|e| ConnectError::Io(format!("endpoint: {e}")))?
    };
    let hello_cfg = cfg.clone();
    let hello = tokio::task::spawn_blocking(move || hello_cfg.hello())
        .await
        .map_err(|e| ConnectError::Io(format!("client id: {e}")))?
        .map_err(|e| ConnectError::Io(format!("client id: {e}")))?;
    let opts = ClientOptions::new(hello);
    ControlClient::connect_endpoint(&wasit_control::local_endpoint(&socket), opts).await
}

/// A durable, typed subscription (resubscribes from its last cursor across reconnects and
/// `Lagged` closes).
pub struct Subscription<T> {
    inner: DurableSubscription,
    _t: PhantomData<fn() -> T>,
}

impl<T: DeserializeOwned> Subscription<T> {
    /// Next event; `Some(Err)` once for a terminal error; `None` when the topic ended.
    pub async fn next(&mut self) -> Option<Result<(Cursor, T), ClientError>> {
        match self.inner.next().await? {
            Ok((c, v)) => Some(
                serde_json::from_value(v)
                    .map(|t| (c, t))
                    .map_err(|e| ClientError::Call(CallError::Decode(e.to_string()))),
            ),
            Err(e) => Some(Err(ClientError::from_call(CallError::Rpc(e)))),
        }
    }

    pub fn last_cursor(&self) -> Option<&Cursor> {
        self.inner.last_cursor()
    }

    pub fn subscribe_count(&self) -> u64 {
        self.inner.subscribe_count()
    }
}

/// See the crate docs. Cheap to clone.
#[derive(Clone)]
pub struct MarsadClient {
    link: Supervised,
    deadline: Duration,
    wait_connected: Duration,
}

impl MarsadClient {
    /// Supervise a link to the local daemon (starting it on demand).
    pub fn connect(cfg: ClientConfig) -> Self {
        let deadline = cfg.deadline;
        let wait_connected = cfg.wait_connected;
        let supervise = cfg.supervise.clone();
        let cfg = Arc::new(cfg);
        let starting = Arc::new(tokio::sync::Mutex::new(()));
        let conn = connector(move || dial(cfg.clone(), starting.clone()));
        MarsadClient {
            link: Supervised::spawn(
                conn,
                SupervisedOptions {
                    config: supervise,
                    ..SupervisedOptions::default()
                },
            ),
            deadline,
            wait_connected,
        }
    }

    pub fn link(&self) -> &Supervised {
        &self.link
    }

    /// The Wasit runtime client for `host` (`None` = the hub's own host).
    pub fn runtime(&self, host: Option<HostId>) -> RuntimeClient {
        let c = RuntimeClient::new(self.link.clone())
            .with_deadlines(self.deadline, self.wait_connected);
        match host {
            Some(h) => c.with_host(h),
            None => c,
        }
    }

    async fn call<P: Serialize, R: DeserializeOwned>(
        &self,
        host: Option<&HostId>,
        method: &str,
        params: P,
    ) -> Result<R, ClientError> {
        self.call_traced(host, method, params, None).await
    }

    /// Any method, typed, carrying `trace` (the user intent the request serves; `None`: none).
    /// Every hop that serves the request records it under that trace.
    pub async fn call_traced<P: Serialize, R: DeserializeOwned>(
        &self,
        host: Option<&HostId>,
        method: &str,
        params: P,
        trace: Option<TraceId>,
    ) -> Result<R, ClientError> {
        let mut opts = RequestOpts::new(self.deadline).trace(trace);
        opts.host = host.cloned();
        self.link
            .request(method, params, opts, self.wait_connected)
            .await
            .map_err(ClientError::from_call)
    }

    fn subscribe<T>(
        &self,
        host: Option<&HostId>,
        topic: String,
        from: Option<Cursor>,
    ) -> Subscription<T> {
        self.subscribe_with(host, topic, from, serde_json::Value::Null)
    }

    /// Any topic, typed, with the parameters the topic takes (`Null`: none), the one place a
    /// subscription is made. The daemon applies the parameters (a topic that takes none ignores
    /// them) and every resubscribe, after a reconnect or a lag, carries them again.
    fn subscribe_with<T>(
        &self,
        host: Option<&HostId>,
        topic: String,
        from: Option<Cursor>,
        params: serde_json::Value,
    ) -> Subscription<T> {
        Subscription {
            inner: self.link.subscribe_durable(
                topic,
                DurableOpts {
                    host: host.cloned(),
                    params,
                    from,
                    ..DurableOpts::default()
                },
            ),
            _t: PhantomData,
        }
    }

    // ── daemon ──────────────────────────────────────────────────────────────

    pub async fn daemon_info(&self, host: Option<&HostId>) -> Result<DaemonInfo, ClientError> {
        self.call(host, methods::DAEMON_INFO, ()).await
    }

    // ── git ─────────────────────────────────────────────────────────────────

    pub async fn git_status(
        &self,
        host: Option<&HostId>,
        target: GitTarget,
    ) -> Result<GitStatus, ClientError> {
        self.call(host, methods::GIT_STATUS, GitStatusRequest { target })
            .await
    }

    pub async fn git_diff(
        &self,
        host: Option<&HostId>,
        target: GitTarget,
        path: &str,
        side: DiffSide,
        max_bytes: Option<u32>,
    ) -> Result<GitDiff, ClientError> {
        self.call(
            host,
            methods::GIT_DIFF,
            GitDiffRequest {
                target,
                path: path.into(),
                side,
                max_bytes,
            },
        )
        .await
    }

    pub async fn git_commit(
        &self,
        host: Option<&HostId>,
        target: GitTarget,
        message: &str,
        files: Vec<String>,
    ) -> Result<GitCommitReply, ClientError> {
        self.call(
            host,
            methods::GIT_COMMIT,
            GitCommitRequest {
                target,
                message: message.into(),
                files,
            },
        )
        .await
    }

    pub async fn git_discard(
        &self,
        host: Option<&HostId>,
        target: GitTarget,
        files: Vec<String>,
    ) -> Result<(), ClientError> {
        let _: Ack = self
            .call(
                host,
                methods::GIT_DISCARD,
                GitDiscardRequest { target, files },
            )
            .await?;
        Ok(())
    }

    // ── pty ─────────────────────────────────────────────────────────────────

    /// Open the session's terminal (a live one is returned as it is) or start a directory's.
    pub async fn pty_start(
        &self,
        host: Option<&HostId>,
        req: PtyStartRequest,
    ) -> Result<PtyStarted, ClientError> {
        self.call(host, methods::PTY_START, req).await
    }

    pub async fn pty_input(
        &self,
        host: Option<&HostId>,
        id: &str,
        data: &str,
    ) -> Result<(), ClientError> {
        let _: Ack = self
            .call(
                host,
                methods::PTY_INPUT,
                PtyInputRequest {
                    id: id.into(),
                    data: data.into(),
                },
            )
            .await?;
        Ok(())
    }

    pub async fn pty_resize(
        &self,
        host: Option<&HostId>,
        id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(), ClientError> {
        let _: Ack = self
            .call(
                host,
                methods::PTY_RESIZE,
                PtyResizeRequest {
                    id: id.into(),
                    cols,
                    rows,
                },
            )
            .await?;
        Ok(())
    }

    pub async fn pty_close(&self, host: Option<&HostId>, id: &str) -> Result<(), ClientError> {
        let _: Ack = self
            .call(host, methods::PTY_CLOSE, PtyRef { id: id.into() })
            .await?;
        Ok(())
    }

    pub async fn pty_list(&self, host: Option<&HostId>) -> Result<Vec<PtyInfo>, ClientError> {
        let l: PtyList = self.call(host, methods::PTY_LIST, ()).await?;
        Ok(l.ptys)
    }

    /// Terminal output after byte offset `from` (from the scrollback start when `None`).
    pub fn pty_output(
        &self,
        host: Option<&HostId>,
        id: &str,
        from: Option<u64>,
    ) -> Subscription<PtyEvent> {
        self.subscribe(host, topics::pty_output(id), from.map(Cursor::from_u64))
    }

    // ── fs ──────────────────────────────────────────────────────────────────

    pub async fn fs_list(
        &self,
        host: Option<&HostId>,
        req: FsListRequest,
    ) -> Result<FsListing, ClientError> {
        self.call(host, methods::FS_LIST, req).await
    }

    pub async fn fs_home(&self, host: Option<&HostId>) -> Result<String, ClientError> {
        let h: FsHome = self.call(host, methods::FS_HOME, ()).await?;
        Ok(h.path)
    }

    /// Ask the user a question on a session's behalf (what the `ask_user` MCP tool does);
    /// returns once answered, withdrawn, or the turn ends. No deadline of its own beyond the
    /// client's per-call one.
    pub async fn ask_user(
        &self,
        host: Option<&HostId>,
        req: marsad_proto::ask::AskUserRequest,
    ) -> Result<marsad_proto::ask::AskUserReply, ClientError> {
        self.call(host, methods::ASK_USER, req).await
    }

    pub async fn fs_exists(
        &self,
        host: Option<&HostId>,
        path: &str,
    ) -> Result<FsExists, ClientError> {
        self.call(
            host,
            methods::FS_EXISTS,
            FsPathRequest { path: path.into() },
        )
        .await
    }

    // ── agent config / launch ───────────────────────────────────────────────

    pub async fn agentconfig_base(
        &self,
        host: Option<&HostId>,
        driver: impl Into<DriverId>,
        project: Option<String>,
        refresh: bool,
    ) -> Result<BaseConfig, ClientError> {
        self.call(
            host,
            methods::AGENTCONFIG_BASE,
            BaseRequest {
                driver: driver.into(),
                project,
                refresh,
            },
        )
        .await
    }

    pub async fn agentconfig_effective(
        &self,
        req: EffectiveRequest,
    ) -> Result<EffectiveConfig, ClientError> {
        self.call(None, methods::AGENTCONFIG_EFFECTIVE, req).await
    }

    pub async fn launch(&self, req: LaunchRequest) -> Result<LaunchReply, ClientError> {
        self.call(None, methods::SESSIONS_LAUNCH, req).await
    }

    /// `sessions.continue` on `host`: the next process of an ended session. `takeover` hands over a session another node may
    /// still be running or whose state is unknown (`ContinueRequest`); without it those are refused, so the default is `false`.
    pub async fn continue_session(
        &self,
        host: Option<&HostId>,
        id: SessionId,
        takeover: bool,
    ) -> Result<ContinueReply, ClientError> {
        self.call(
            host,
            rt_methods::SESSIONS_CONTINUE,
            ContinueRequest { id, takeover },
        )
        .await
    }

    /// Refresh one directory's git summary in the `fleet` topic now.
    pub async fn git_refresh(
        &self,
        host: HostId,
        cwd: impl Into<String>,
    ) -> Result<(), ClientError> {
        let _: Ack = self
            .call(
                None,
                methods::FLEET_GIT_REFRESH,
                marsad_proto::fleet::GitRefresh {
                    host,
                    cwd: cwd.into(),
                },
            )
            .await?;
        Ok(())
    }

    // ── hosts ───────────────────────────────────────────────────────────────

    pub async fn hosts(&self) -> Result<Vec<HostEntry>, ClientError> {
        let l: HostList = self.call(None, methods::HOSTS_LIST, ()).await?;
        Ok(l.hosts)
    }

    pub async fn add_host(&self, draft: HostDraft) -> Result<HostEntry, ClientError> {
        self.call(None, methods::HOSTS_ADD, draft).await
    }

    pub async fn update_host(&self, entry: HostEntry) -> Result<HostEntry, ClientError> {
        self.call(None, methods::HOSTS_UPDATE, entry).await
    }

    pub async fn remove_host(&self, id: &HostId) -> Result<(), ClientError> {
        let _: Ack = self
            .call(None, methods::HOSTS_REMOVE, HostRef { id: id.clone() })
            .await?;
        Ok(())
    }

    pub async fn reconnect_host(&self, id: &HostId) -> Result<(), ClientError> {
        let _: Ack = self
            .call(None, methods::HOSTS_RECONNECT, HostRef { id: id.clone() })
            .await?;
        Ok(())
    }

    /// Switch a host to its known node `node` (by key) for one reconnect, made at once (the
    /// choice is not stored; later connects go through the host's route as configured).
    pub async fn pin_host(&self, id: &HostId, node: String) -> Result<(), ClientError> {
        let _: Ack = self
            .call(
                None,
                methods::HOSTS_PIN,
                HostPin {
                    id: id.clone(),
                    node,
                },
            )
            .await?;
        Ok(())
    }

    /// Disconnect a host: its link stops and nothing connects it again until
    /// [`reconnect_host`](Self::reconnect_host). The host stays (it is not forgotten).
    pub async fn disconnect_host(&self, id: &HostId) -> Result<(), ClientError> {
        let _: Ack = self
            .call(None, methods::HOSTS_DISCONNECT, HostRef { id: id.clone() })
            .await?;
        Ok(())
    }

    /// Sign out of a host: end its shared ssh connection (Linux and macOS hubs). Its link drops
    /// and the host waits for the user to connect it again.
    pub async fn sign_out_host(&self, id: &HostId) -> Result<(), ClientError> {
        let _: Ack = self
            .call(None, methods::HOSTS_SIGNOUT, HostRef { id: id.clone() })
            .await?;
        Ok(())
    }

    /// Answer a sign-in prompt (the answer goes to ssh only; never logged or stored). A prompt
    /// that already stopped waiting is a success with `already_answered`.
    pub async fn answer_auth(
        &self,
        host: &HostId,
        id: u64,
        answer: &str,
    ) -> Result<marsad_proto::hosts::AuthAnswered, ClientError> {
        self.call(
            None,
            methods::HOSTS_AUTH_ANSWER,
            marsad_proto::hosts::AuthAnswer {
                host: host.clone(),
                id,
                answer: answer.into(),
            },
        )
        .await
    }

    /// Give up a sign-in prompt (the link goes `auth_needed`); see [`Self::answer_auth`].
    pub async fn cancel_auth(
        &self,
        host: &HostId,
        id: u64,
    ) -> Result<marsad_proto::hosts::AuthAnswered, ClientError> {
        self.call(
            None,
            methods::HOSTS_AUTH_CANCEL,
            marsad_proto::hosts::AuthCancel {
                host: host.clone(),
                id,
            },
        )
        .await
    }

    /// A host's environment settings (secret values left out).
    pub async fn host_env(
        &self,
        id: &HostId,
    ) -> Result<marsad_proto::hosts::HostEnvSettings, ClientError> {
        self.call(
            None,
            methods::HOSTS_ENVIRONMENT_GET,
            HostRef { id: id.clone() },
        )
        .await
    }

    /// Store a host's environment settings and apply them when it is reachable.
    pub async fn set_host_env(
        &self,
        s: marsad_proto::hosts::HostEnvSettings,
    ) -> Result<marsad_proto::hosts::HostEnvSaved, ClientError> {
        self.call(None, methods::HOSTS_ENVIRONMENT_SET, s).await
    }

    /// Where the hub keeps secret variable values.
    pub async fn secrets_location(
        &self,
    ) -> Result<marsad_proto::hosts::SecretsLocation, ClientError> {
        self.call(None, methods::HOSTS_ENVIRONMENT_SECRETS, ())
            .await
    }

    /// Re-run a host's setup and report what it then finds.
    pub async fn test_host_env(
        &self,
        id: &HostId,
    ) -> Result<marsad_proto::runtime::EnvironmentTest, ClientError> {
        self.call(
            None,
            methods::HOSTS_ENVIRONMENT_TEST,
            HostRef { id: id.clone() },
        )
        .await
    }

    pub async fn import_suggestions(&self) -> Result<ImportSuggestions, ClientError> {
        self.call(None, methods::HOSTS_IMPORT_SUGGESTIONS, ()).await
    }

    /// The WSL distributions installed on the hub's machine (Windows hubs only).
    pub async fn wsl_distros(&self) -> Result<marsad_proto::hosts::WslDistros, ClientError> {
        self.call(None, methods::HOSTS_WSL_DISTROS, ()).await
    }

    pub fn link_states(&self) -> Subscription<LinkStates> {
        self.subscribe(None, topics::HOSTS_LINKS.into(), None)
    }

    /// Everything a dashboard needs across all hosts.
    pub fn fleet(&self, from: Option<Cursor>) -> Subscription<FleetEvent> {
        self.subscribe(None, topics::FLEET.into(), from)
    }

    // ── store ───────────────────────────────────────────────────────────────

    pub async fn settings(&self) -> Result<Settings, ClientError> {
        self.call(None, methods::STORE_SETTINGS_GET, ()).await
    }

    pub async fn set_setting(
        &self,
        key: &str,
        value: serde_json::Value,
    ) -> Result<Settings, ClientError> {
        self.call(
            None,
            methods::STORE_SETTINGS_SET,
            SettingSet {
                key: key.into(),
                value,
            },
        )
        .await
    }

    pub async fn notification_prefs(&self) -> Result<NotificationPrefs, ClientError> {
        self.call(None, methods::STORE_NOTIFICATIONS_GET, ()).await
    }

    pub async fn set_notification_prefs(
        &self,
        p: NotificationPrefs,
    ) -> Result<NotificationPrefs, ClientError> {
        self.call(None, methods::STORE_NOTIFICATIONS_SET, p).await
    }

    pub async fn layers(&self) -> Result<Vec<StoredLayer>, ClientError> {
        let l: marsad_proto::store::LayerList =
            self.call(None, methods::STORE_LAYERS_LIST, ()).await?;
        Ok(l.layers)
    }

    pub async fn layer(&self, scope: LayerScope) -> Result<OverrideLayer, ClientError> {
        self.call(None, methods::STORE_LAYERS_GET, scope).await
    }

    pub async fn set_layer(
        &self,
        scope: LayerScope,
        layer: OverrideLayer,
    ) -> Result<(), ClientError> {
        let _: Ack = self
            .call(
                None,
                methods::STORE_LAYERS_SET,
                StoredLayer { scope, layer },
            )
            .await?;
        Ok(())
    }

    pub async fn seen(&self) -> Result<Vec<SeenMark>, ClientError> {
        let m: SeenMarkers = self.call(None, methods::STORE_SEEN_LIST, ()).await?;
        Ok(m.markers)
    }

    pub async fn mark_seen(&self, mark: SeenMark) -> Result<(), ClientError> {
        let _: Ack = self.call(None, methods::STORE_SEEN_MARK, mark).await?;
        Ok(())
    }

    pub async fn mark_all_seen(&self) -> Result<Vec<SeenMark>, ClientError> {
        let m: SeenMarkers = self.call(None, methods::STORE_SEEN_MARK_ALL, ()).await?;
        Ok(m.markers)
    }

    pub async fn recent_projects(&self) -> Result<Vec<RecentProject>, ClientError> {
        let r: RecentProjects = self.call(None, methods::STORE_RECENT_LIST, ()).await?;
        Ok(r.projects)
    }

    pub async fn add_recent_project(
        &self,
        p: RecentProject,
    ) -> Result<Vec<RecentProject>, ClientError> {
        let r: RecentProjects = self.call(None, methods::STORE_RECENT_ADD, p).await?;
        Ok(r.projects)
    }

    // ── generic (for bridges such as the desktop shell) ─────────────────────

    /// Any method, untyped (`host` routes it like the typed calls).
    pub async fn call_raw(
        &self,
        host: Option<&HostId>,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, ClientError> {
        self.call(host, method, params).await
    }

    /// Any topic, untyped and durable, with no parameters.
    pub fn subscribe_raw(
        &self,
        host: Option<&HostId>,
        topic: impl Into<String>,
        from: Option<Cursor>,
    ) -> Subscription<serde_json::Value> {
        self.subscribe(host, topic.into(), from)
    }

    /// Any topic, untyped and durable, with the parameters the topic takes (`diag.tail`'s
    /// filter, say): they travel with the subscription to the daemon that serves it.
    pub fn subscribe_raw_with(
        &self,
        host: Option<&HostId>,
        topic: impl Into<String>,
        from: Option<Cursor>,
        params: serde_json::Value,
    ) -> Subscription<serde_json::Value> {
        self.subscribe_with(host, topic.into(), from, params)
    }

    // ── workstreams ─────────────────────────────────────────────────────────

    /// The `workstreams` topic.
    pub fn workstreams_topic(&self, from: Option<Cursor>) -> Subscription<WorkstreamsEvent> {
        self.subscribe(None, topics::WORKSTREAMS.into(), from)
    }

    pub async fn workstreams(&self) -> Result<Vec<Workstream>, ClientError> {
        let l: WorkstreamList = self.call(None, methods::WS_LIST, ()).await?;
        Ok(l.workstreams)
    }

    pub async fn workstream(&self, id: &str) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_GET, WorkstreamRef { id: id.into() })
            .await
    }

    pub async fn create_workstream(&self, d: WorkstreamDraft) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_CREATE, d).await
    }

    pub async fn update_workstream(&self, u: WorkstreamUpdate) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_UPDATE, u).await
    }

    pub async fn delete_workstream(&self, id: &str) -> Result<(), ClientError> {
        let _: Ack = self
            .call(None, methods::WS_DELETE, WorkstreamRef { id: id.into() })
            .await?;
        Ok(())
    }

    pub async fn launch_workstream(&self, id: &str) -> Result<LaunchWorkstreamReply, ClientError> {
        self.call(None, methods::WS_LAUNCH, WorkstreamRef { id: id.into() })
            .await
    }

    pub async fn add_node(&self, a: AddNode) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_ADD_NODE, a).await
    }

    pub async fn remove_node(&self, r: NodeRef) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_REMOVE_NODE, r).await
    }

    pub async fn connect_nodes(&self, c: Connect) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_CONNECT, c).await
    }

    pub async fn set_edge_policy(&self, c: Connect) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_SET_POLICY, c).await
    }

    pub async fn disconnect_nodes(&self, r: EdgeRef) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_DISCONNECT, r).await
    }

    pub async fn pause_workstream(&self, id: &str) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_PAUSE, WorkstreamRef { id: id.into() })
            .await
    }

    pub async fn resume_workstream(&self, id: &str) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_RESUME, WorkstreamRef { id: id.into() })
            .await
    }

    pub async fn archive_workstream(&self, id: &str) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_ARCHIVE, WorkstreamRef { id: id.into() })
            .await
    }

    pub async fn save_template(&self, s: SaveTemplate) -> Result<WorkstreamTemplate, ClientError> {
        self.call(None, methods::WS_SAVE_TEMPLATE, s).await
    }

    pub async fn from_template(&self, f: FromTemplate) -> Result<Workstream, ClientError> {
        self.call(None, methods::WS_FROM_TEMPLATE, f).await
    }

    pub async fn templates(&self) -> Result<Vec<WorkstreamTemplate>, ClientError> {
        let l: TemplateList = self.call(None, methods::WS_TEMPLATES_LIST, ()).await?;
        Ok(l.templates)
    }

    pub async fn delete_template(&self, id: &str) -> Result<(), ClientError> {
        let _: Ack = self
            .call(
                None,
                methods::WS_TEMPLATES_DELETE,
                TemplateRef { id: id.into() },
            )
            .await?;
        Ok(())
    }

    pub async fn edge_history(
        &self,
        r: EdgeHistoryRequest,
    ) -> Result<EdgeHistoryPage, ClientError> {
        self.call(None, methods::WS_HISTORY, r).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn continue_sends_the_takeover_flag_the_runtime_reads() {
        let id = SessionId::parse("abcdefghijkl").unwrap();
        let plain = serde_json::to_value(ContinueRequest {
            id: id.clone(),
            takeover: false,
        })
        .unwrap();
        let forced = serde_json::to_value(ContinueRequest { id, takeover: true }).unwrap();
        assert_eq!(plain["takeover"], serde_json::json!(false));
        assert_eq!(forced["takeover"], serde_json::json!(true));
        assert_eq!(plain["id"], forced["id"]);
    }

    #[test]
    fn the_machine_key_is_asked_once_and_every_clone_sees_it() {
        let asked = Cell::new(0);
        let key = MachineKey::default();
        let first = key.get_or_resolve(|| {
            asked.set(asked.get() + 1);
            Ok("machine-a".to_string())
        });
        let again = key.get_or_resolve(|| {
            asked.set(asked.get() + 1);
            Ok("machine-b".to_string())
        });
        assert_eq!(asked.get(), 1, "the lookup ran again");
        assert_eq!(first.expect("key"), "machine-a");
        assert_eq!(again.expect("key"), "machine-a");
    }

    #[test]
    fn a_failed_lookup_is_kept_with_its_kind() {
        let key = MachineKey::default();
        let e = key
            .get_or_resolve(|| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "no ioreg",
                ))
            })
            .expect_err("the lookup failed");
        assert_eq!(e.kind(), std::io::ErrorKind::NotFound);
        assert!(key.get_or_resolve(|| Ok("late".into())).is_err());
    }

    #[test]
    fn the_runtime_directory_is_recreated_when_it_was_removed() {
        let base = std::env::temp_dir().join(format!("marsad-client-test-{}", std::process::id()));
        let run = base.join("run");
        let cfg = ClientConfig {
            run_dir: Some(run.clone()),
            ..ClientConfig::new(base.join("data"), Hello::new("test", "gui-test", "gui"))
        };
        cfg.layout().expect("first layout");
        std::fs::remove_dir_all(&run).expect("remove the runtime directory");
        let second = cfg.layout().expect("second layout");
        assert!(
            second.run.is_dir(),
            "the runtime directory was not recreated"
        );
        let _ = std::fs::remove_dir_all(&base);
    }
}
