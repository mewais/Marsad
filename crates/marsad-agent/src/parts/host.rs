//! The host part (`marsad.host`): Marsad's services for the daemon's own machine
//! ([`crate::host::HostServices`] on [`HOST_ROUTES`]), on every `marsad-agent` daemon.
//!
//! It stands in for the daemons of builds before daemon identities (`satisfies` the
//! `pre-identity` part), so a new `marsad-agent` replaces such a daemon while plain `wasl` never
//! does. It refuses Marsad clients of those builds, which do not speak the daemon protocol, with
//! words that name what to update. Its `daemon.info` entry is [`HostPartInfo`].

use std::sync::OnceLock;

use async_trait::async_trait;
use marsad_proto::agent::{HostPartInfo, HOST_PART};
use marsad_proto::HOST_ROUTES;
use serde_json::Value;
use std::sync::Arc;
use wasit_control::{Hello, RpcError, ServiceMux, UPDATE_REQUIRED};
use wasl_daemon::{DaemonPart, PartBuild, PartCtx, PartError, PartSpec};
use wasl_proto::daemon::{CLIENT_FEATURE, PRE_IDENTITY};

use crate::host::{exec::Execs, pty::Ptys, HostServices};

/// The part's spec: always built, no flags.
pub fn spec() -> PartSpec {
    PartSpec {
        name: HOST_PART,
        version: env!("CARGO_PKG_VERSION"),
        satisfies: &[PRE_IDENTITY],
        flags: &[],
        build,
    }
}

fn build(_: &wasl_daemon::PartArgs) -> PartBuild {
    Ok(Some(Box::new(MarsadHost::default())))
}

/// See the module docs.
#[derive(Default)]
pub struct MarsadHost {
    /// The terminals and commands this daemon runs, once mounted: ended with the daemon.
    running: OnceLock<(Ptys, Execs)>,
}

#[async_trait]
impl DaemonPart for MarsadHost {
    fn name(&self) -> &'static str {
        HOST_PART
    }

    /// The stable helper pointer, looked up per request: another bootstrap may repoint it (an
    /// upgrade or a downgrade, last writer wins) while this daemon runs, and the hub launches
    /// through it only while it resolves to this build (`launcher::launcher_of`). The lookup
    /// touches the filesystem, so it runs on a blocking thread; one that fails reports no
    /// pointer, the safe fallback to the daemon's `exe`.
    async fn info(&self) -> Value {
        let launcher = tokio::task::spawn_blocking(|| {
            std::env::current_exe()
                .ok()
                .and_then(|exe| crate::launcher::launcher_of(&exe))
        })
        .await
        .ok()
        .flatten();
        serde_json::to_value(HostPartInfo {
            launcher: launcher.map(|p| p.display().to_string()),
        })
        .unwrap_or(Value::Null)
    }

    /// A Marsad client of a build before the daemon protocol is refused before the core's own
    /// check, so that its words name Marsad rather than Wasl.
    fn admit(&self, client: &Hello) -> Result<(), RpcError> {
        if client.features.iter().any(|f| f == CLIENT_FEATURE) {
            return Ok(());
        }
        Err(RpcError::new(
            UPDATE_REQUIRED,
            format!("update Marsad on {}", client.host_id.0),
        ))
    }

    async fn mount(&self, ctx: &PartCtx, mux: ServiceMux) -> Result<ServiceMux, PartError> {
        // Terminals end with their session, and with this daemon (`shutdown`).
        let ptys = Ptys::default();
        let execs = Execs::default();
        ptys.follow_sessions(ctx.sessions.clone());
        let host = HostServices {
            manager: ctx.sessions.clone(),
            discovery: ctx.discovery.clone(),
            ptys: ptys.clone(),
            execs: execs.clone(),
        };
        let mux = mux
            .with(HOST_ROUTES.iter().copied(), Arc::new(host))
            .map_err(|e| super::own_error("services", &e))?;
        self.running
            .set((ptys, execs))
            .map_err(|_| super::own_error("mount", &"the host part was mounted twice"))?;
        Ok(mux)
    }

    /// No shell or command outlives the daemon that owns it: terminals are hung up first, then
    /// the commands are ended.
    async fn shutdown(&self) {
        if let Some((ptys, execs)) = self.running.get() {
            ptys.shutdown().await;
            execs.shutdown().await;
        }
    }
}
