//! The hub part (`marsad.hub`, `serve --hub`): the GUI machine's daemon also serves the hub
//! services ([`crate::hub`]) and routes every request that names another host to that host's
//! daemon over the hub's links.
//!
//! * `mount` prepares the hub's durable state: its store (`<part dir>/store`; a store of a
//!   build before parts, `<machine data>/store`, is moved there once), the secrets a host's ssh
//!   may echo, and the shared ssh connections of hosts removed while no hub ran.
//! * `wrap` starts the hub over the daemon's whole service (the core's and the host part's
//!   methods): a [`RoutingService`] in front of it, the hub's own methods beside it, and the
//!   hub supervises the Wasl node (its links are the node's uplink; it is the spawn authority).
//! * `shutdown` ends the hub's links.
//!
//! Flags: `--hub` enables the part; `--export-cap-bytes` (the size cap of a diagnostics export's
//! compressed file, default 20 MiB) and `--export-host-budget-bytes` (the raw bytes one source
//! contributes, default 16 MiB).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use marsad_proto::agent::HUB_PART;
use marsad_proto::hosts::{HostEntry, HostKind};
use marsad_proto::{HostId, DAEMON_ROUTES, HOST_ROUTES, HUB_ROUTES};
use marsad_store::Store;
use wasit_control::{
    connector, ClientOptions, ConnConfig, ControlClient, ControlServer, Hello, Hub, HubConfig,
    LinkGate, RoutingService, Service, ServiceMux, Supervised, SupervisedOptions, Uplink,
};
use wasl_daemon::{
    DaemonPart, FlagSpec, PartArgs, PartBuild, PartCtx, PartError, PartSpec, SupervisionClaim,
};

use super::{foreign_error, own_error};
use crate::hub::auth::Prompts;
use crate::hub::export::job::{HubFacts, Limits};
use crate::hub::export::{ExportEnv, Exports};
use crate::hub::fleet::Fleet;
use crate::hub::gitwatch::GitWatch;
use crate::hub::hosts::{Registry, RegistryParts};
use crate::hub::master::Masters;
use crate::hub::provision::{BootstrapConnector, Switches, BIN_DIR_ENV};
use crate::hub::workstreams::Workstreams;
use crate::hub::{AskUserMcp, HubServices, WaslMcp};
use crate::version;

const HUB_FLAG: &str = "--hub";
const EXPORT_CAP_FLAG: &str = "--export-cap-bytes";
const EXPORT_BUDGET_FLAG: &str = "--export-host-budget-bytes";

static FLAGS: &[FlagSpec] = &[
    FlagSpec {
        name: HUB_FLAG,
        takes_value: false,
    },
    FlagSpec {
        name: EXPORT_CAP_FLAG,
        takes_value: true,
    },
    FlagSpec {
        name: EXPORT_BUDGET_FLAG,
        takes_value: true,
    },
];

/// The part's spec: built with `--hub`.
pub fn spec() -> PartSpec {
    PartSpec {
        name: HUB_PART,
        version: env!("CARGO_PKG_VERSION"),
        satisfies: &[],
        flags: FLAGS,
        build,
    }
}

fn build(args: &PartArgs) -> PartBuild {
    let bytes = |flag: &str| {
        args.value(flag)
            .map(|v| v.parse::<u64>().map_err(|e| format!("{flag}: {e}")))
            .transpose()
    };
    let (cap, budget) = (bytes(EXPORT_CAP_FLAG)?, bytes(EXPORT_BUDGET_FLAG)?);
    if !args.has(HUB_FLAG) {
        return Ok(None);
    }
    let mut limits = Limits::default();
    if let Some(cap) = cap {
        limits.cap = cap;
    }
    if let Some(budget) = budget {
        limits.host_budget = budget;
    }
    Ok(Some(Box::new(MarsadHub {
        limits,
        prepared: Mutex::new(None),
        hub: OnceLock::new(),
    })))
}

/// See the module docs.
pub struct MarsadHub {
    limits: Limits,
    /// What `mount` prepared, taken by `wrap`.
    prepared: Mutex<Option<Prepared>>,
    /// The running hub, ended by `shutdown`.
    hub: OnceLock<Hub>,
}

/// The hub's durable state, ready before any link starts.
struct Prepared {
    store: Store,
    masters: Masters,
}

#[async_trait]
impl DaemonPart for MarsadHub {
    fn name(&self) -> &'static str {
        HUB_PART
    }

    async fn mount(&self, ctx: &PartCtx, mux: ServiceMux) -> Result<ServiceMux, PartError> {
        let path = ctx.part_dir.join("store");
        adopt_store(&ctx.layout.data.join("store"), &path)
            .await
            .map_err(|e| own_error("store_move", &e))?;
        let store = Store::open(path)
            .await
            .map_err(|e| foreign_error("store", &e))?;
        // Before any link starts: what a host's ssh prints may echo a stored secret.
        crate::hub::hostenv::register_stored_secrets(&store, &HostId::new(&ctx.host_id)).await;
        // The shared ssh connections of the hub's ssh hosts live in `<run>/ssh` and outlive this
        // daemon (ssh owns them); this only finds them again. Those of hosts removed or edited
        // while no hub ran are ended now, before any link starts.
        let masters = Masters::new(ctx.layout.ssh_dir());
        if Masters::AVAILABLE {
            let hosts = store.hosts().await.map_err(|e| foreign_error("hub", &e))?;
            masters.sweep_orphans(&hosts).await;
        }
        *self.prepared.lock().unwrap_or_else(|e| e.into_inner()) =
            Some(Prepared { store, masters });
        Ok(mux)
    }

    async fn wrap(
        &self,
        ctx: &PartCtx,
        root: Arc<dyn Service>,
    ) -> Result<Arc<dyn Service>, PartError> {
        let prepared = self
            .prepared
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| own_error("hub", &"the hub part was not mounted"))?;
        let (top, hub) = start_hub(ctx, prepared, root, self.limits.clone())
            .await
            .map_err(|e| foreign_error("hub", &e))?;
        // The hub is the supervisor: handoffs always raise gates here, other hosts are reached
        // over its own links, and its node (and through it every other host's) asks the hub's
        // `workstreams.spawn.*` methods.
        let build = version::build_id();
        let install = version::install_id(&ctx.layout).map_err(|e| own_error("client_id", &e))?;
        ctx.supervision
            .claim(SupervisionClaim {
                uplink: Uplink::via_hub(hub.clone()),
                spawn_authority: Arc::new(crate::hub::spawn::HubSpawner::new(loopback(
                    top.clone(),
                    &build,
                    &ctx.host_id,
                    &install,
                ))),
            })
            .map_err(|e| own_error("supervision", &e))?;
        self.hub
            .set(hub)
            .map_err(|_| own_error("hub", &"the hub part was wrapped twice"))?;
        Ok(top)
    }

    async fn shutdown(&self) {
        if let Some(hub) = self.hub.get() {
            hub.shutdown().await;
        }
    }
}

/// Moves the store of a build before parts (`old`, in the machine's data directory) to `new`,
/// once: only when `new` does not exist yet. A rename, so the store's files are never copied.
async fn adopt_store(old: &Path, new: &Path) -> std::io::Result<()> {
    if tokio::fs::try_exists(new).await? || !tokio::fs::try_exists(old).await? {
        return Ok(());
    }
    if let Some(parent) = new.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::rename(old, new).await
}

/// Starts the hub over `local` (the daemon's own service): its links, registry, fleet, store
/// services and workstreams. Returns the service the daemon serves and the hub.
async fn start_hub(
    ctx: &PartCtx,
    prepared: Prepared,
    local: Arc<dyn Service>,
    limits: Limits,
) -> Result<(Arc<dyn Service>, Hub), String> {
    let Prepared { store, masters } = prepared;
    let host_id = ctx.host_id.as_str();
    let build = version::build_id();
    let machine = ctx.layout.machine.clone();
    let fleet = Fleet::spawn();
    let entries = Arc::new(RwLock::new(Default::default()));
    let switches: Switches = Arc::new(Mutex::new(HashMap::new()));
    let (ltx, lrx) = tokio::sync::mpsc::channel(16);
    let prompts = Prompts::new(fleet.clone());
    let connector = BootstrapConnector {
        entries: entries.clone(),
        switches: switches.clone(),
        learned: ltx,
        prompts: prompts.clone(),
        links: Default::default(),
        masters: masters.clone(),
        own: version::info(),
        bin_dir: std::env::var_os(BIN_DIR_ENV)
            .filter(|v| !v.is_empty())
            .map(|v| wasit_process::plain_path(&PathBuf::from(v))),
        socket: ctx.socket.clone(),
        diag_dir: ctx.diag_dir.clone(),
    };
    // The hello the hub's links carry into the hosts' daemons, which admit it by its features.
    // They carry this installation's client id: the hosts' daemons trust the client a request
    // names only on a link whose hello names one, and keep per-client state (terminals,
    // answered commands) by it.
    let install = version::install_id(&ctx.layout).map_err(|e| format!("client id: {e}"))?;
    let mut hcfg = HubConfig::new(
        version::client_hello(host_id, "hub")
            .with_machine(machine.clone())
            .with_client(install.clone()),
    );
    // No bound on an attempt as a whole (U3/G9): `None` arms no timer. Its steps are bounded by
    // progress (each waits for the host's next line or the connection's end, which ssh's
    // keep-alives detect), its prompts by the user's deadline. A slow login, helper start or
    // upload only takes longer.
    hcfg.supervise.connect_timeout = None;
    // A daemon of another build is restarted inside the attempt (the bootstrap's decision):
    // no provisioning round after the hello.
    let hub = Hub::new(hcfg, Arc::new(connector), None);
    // A request may name a host by its alias (the link id) or by its daemon's host id: Wasit's
    // router resolves both.
    let routing: Arc<dyn Service> = Arc::new(RoutingService::new(hub.clone(), local));
    // A remote daemon's link may call only the Wasl routes it needs (see `remote_link_allows`):
    // the gate sits on the link slot only, so this host's own clients keep the full service.
    hub.set_inbound_service(Arc::new(LinkGate::new(
        HostId::new(host_id),
        routing.clone(),
        Arc::new(marsad_proto::remote_link_allows),
    )));
    let local_id = HostId::new(host_id);
    fleet.feed_links(hub.clone());
    // A WSL distribution with live sessions keeps a session holder attached (`hub::wsl_hold`).
    crate::hub::wsl_hold::watch(
        fleet.clone(),
        Arc::new(crate::hub::wsl_hold::WslLauncher::new(&build)),
    );
    let local_entry = HostEntry {
        id: local_id.clone(),
        name: host_id.to_string(),
        kind: HostKind::Local,
        // This machine's platform is known without probing.
        platform: Some(marsad_proto::hosts::HostPlatform {
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            target: version::target().to_string(),
        }),
        created_at_ms: 0,
        interactive_auth: false,
        ask_before_connecting: false,
        nodes: Vec::new(),
        local_files: true,
        shared_connection: false,
        signed_out: false,
        disconnected: false,
        machine: Some(machine.clone()),
        // This daemon is the local host: its id is its own.
        daemon_host_id: Some(host_id.to_string()),
    };
    let registry = Registry::start(
        RegistryParts {
            store: store.clone(),
            hub: hub.clone(),
            fleet: fleet.clone(),
            entries,
            switches,
            local: local_entry,
            prompts: prompts.clone(),
            masters,
        },
        lrx,
    )
    .await
    .map_err(|e| e.to_string())?;
    // Only now: the registry has put the local host into the fleet, which drops the session
    // feed of a host it does not know (the feed's first event, the full session list, would
    // be lost and the fleet would show the host without sessions until one changed).
    fleet.feed_local(local_id.clone(), ctx.sessions.clone());
    let link = loopback(routing.clone(), &build, host_id, &install);
    let git = GitWatch::spawn(link.clone(), fleet.clone());
    let drivers = ctx.drivers.clone();
    let envs = crate::hub::hostenv::HostEnvs::start(
        store.clone(),
        link.clone(),
        drivers.clone(),
        &hub,
        local_id.clone(),
    );
    let exports = Exports::spawn(ExportEnv {
        fleet: fleet.clone(),
        link: link.clone(),
        diag_dir: ctx.diag_dir.clone(),
        hub: HubFacts {
            host_id: host_id.to_string(),
            build: build.clone(),
            target: version::target().to_string(),
            machine,
            pid: std::process::id(),
        },
        limits,
    });
    fleet.set_git_watch(git.clone()).await;
    let workstreams = Workstreams::start(store.clone(), link, fleet.clone(), local_id.clone())
        .await
        .map_err(|e| e.to_string())?;
    let gated: Arc<dyn Service> = Arc::new(crate::hub::hostenv::EnvGated {
        envs: envs.clone(),
        inner: routing.clone(),
        local: local_id,
    });
    let svc = HubServices {
        registry,
        prompts,
        store,
        fleet,
        routing: routing.clone(),
        drivers,
        automatic: vec![Arc::new(WaslMcp), Arc::new(AskUserMcp)],
        workstreams,
        git,
        envs,
        exports,
        spawn_lock: tokio::sync::Mutex::new(()),
    };
    // Every method a host serves is routed by its `host`; the hub's own are served here.
    let top = ServiceMux::new()
        .with(
            wasit_runtime::wire::ROUTES
                .iter()
                .chain(HOST_ROUTES)
                .chain(DAEMON_ROUTES)
                .chain(wasl_proto::ROUTES)
                .chain(wasit_runtime::wire::DIAG_ROUTES)
                .copied(),
            routing,
        )
        .and_then(|m| m.with(HUB_ROUTES.iter().copied(), Arc::new(svc)))
        .and_then(|m| m.with(crate::hub::hostenv::ENV_GATED.iter().copied(), gated))
        .map_err(|e| e.to_string())?;
    Ok((Arc::new(top), hub))
}

/// An in-process supervised connection to `routing`: the hub's actors talk to every host's
/// services (local or remote) through it, with `host` on each request.
///
/// It speaks for `install` (this installation's client id), like the hub's links.
pub(crate) fn loopback(
    routing: Arc<dyn Service>,
    build: &str,
    host_id: &str,
    install: &wasit_control::ClientId,
) -> Supervised {
    let server = ControlServer::in_process(
        routing,
        Hello::new(build, host_id, "hub").with_client(install.clone()),
        ConnConfig::default(),
    );
    let hello = Hello::new(build, host_id, "hub-internal").with_client(install.clone());
    let conn = connector(move || {
        let server = server.clone();
        let hello = hello.clone();
        async move {
            let (a, b) = tokio::io::duplex(1 << 16);
            // The server side ends when the client side closes.
            drop(server.serve_connection(Box::new(a)));
            ControlClient::connect(Box::new(b), ClientOptions::new(hello)).await
        }
    });
    let mut opts = SupervisedOptions::default();
    opts.config.backoff.initial = Duration::from_millis(100);
    opts.config.backoff.max = Duration::from_secs(2);
    Supervised::spawn(conn, opts)
}
