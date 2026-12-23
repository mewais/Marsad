//! The `marsad-agent` binary as clients see it: its `--version` line, the names of the parts it
//! adds to the Wasl daemon core (`wasl_daemon`), and what those parts report in `daemon.info`.
//!
//! `daemon.info` and `daemon.shutdown` are the core's (`wasl_proto::daemon`); the reply type is
//! re-exported here because Marsad's own API ([`crate::methods::DAEMON_INFO`]) returns it.

use serde::{Deserialize, Serialize};

pub use wasl_proto::daemon::{DaemonIdentity, DaemonInfo, PartIdentity};

/// The host part: Marsad's services for its own machine (git, terminals, commands, files,
/// agent config). Every `marsad-agent` daemon has it.
pub const HOST_PART: &str = "marsad.host";
/// The hub part (`serve --hub`): hosts, provisioning, fleet, store, workstreams. Present only on
/// the GUI machine's daemon.
pub const HUB_PART: &str = "marsad.hub";

/// What `marsad-agent --version` prints (one JSON line).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct VersionInfo {
    /// Exact build identifier (compared to decide provisioning).
    pub build: String,
    /// Rust target triple the binary was built for.
    pub target: String,
}

/// The host part's entry in `daemon.info`'s `parts` ([`HOST_PART`]).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct HostPartInfo {
    /// The host's stable helper pointer (`<home>/.marsad/bin/marsad-agent`), given only when it
    /// exists and resolves to the daemon's executable. Sessions launch their MCP servers through
    /// it, so a continued session follows an upgrade; without it (Windows, an older daemon) the
    /// hub uses the daemon's `exe`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub launcher: Option<String>,
}

impl HostPartInfo {
    /// The host part's entry of `info` (`None` when the daemon has no host part or its entry
    /// does not decode).
    pub fn of(info: &DaemonInfo) -> Option<HostPartInfo> {
        info.parts
            .get(HOST_PART)
            .and_then(|v| serde_json::from_value(v.clone()).ok())
    }
}

/// Whether the daemon of `info` is a hub (has the [`HUB_PART`]).
pub fn is_hub(info: &DaemonInfo) -> bool {
    info.parts.contains_key(HUB_PART) || info.identity.parts.contains_key(HUB_PART)
}
