//! Agent configuration (ARCHITECTURE §6): what each CLI already has (the base layer, from the
//! CLI itself), Marsad's override layers on top (Global → Host → Workstream node → Session),
//! automatic items appended by Marsad itself, and the merge that produces the effective config.
//!
//! The settings types and the merge itself live in `wasit_core::settings` (the one copy
//! shared with Wasit); they are re-exported here at their historical paths. Call
//! `wasit_core::settings::merge` to compute an [`EffectiveConfig`].
//!
//! Marsad mirrors the CLI and never edits its files: inherited items are not re-rendered (the
//! CLI loads them itself); only changes, additions and disables become launch-time
//! injection.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use wasit_control::HostId;
use wasit_core::{ConfigItem, DriverId, Unsupported};
use wasit_runtime::wire::{ResumeRequest, SessionId};

pub use wasit_core::settings::{
    AutomaticItem, Contribution, EffectiveConfig, EffectiveItem, IgnoredOverride, ItemOverride,
    ItemState, ItemValue, LayerScope, OverrideAction, OverrideLayer, Provenance,
};

// ── requests ────────────────────────────────────────────────────────────────

/// `agentconfig.base`: what the CLI itself has configured on the daemon's host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct BaseRequest {
    pub driver: DriverId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// Re-run the CLI's probes instead of using the cached result.
    #[serde(default)]
    pub refresh: bool,
}

/// Result of `agentconfig.base`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct BaseConfig {
    pub driver: DriverId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub items: Vec<ConfigItem>,
    /// Probes were still running when the bounded wait ended (items may be incomplete).
    pub refreshing: bool,
    /// Probe failures (each also leaves its items out), and a note when the list was shortened
    /// (more items than the engine lists).
    #[serde(default)]
    pub errors: Vec<String>,
    pub refreshed_at_ms: u64,
}

/// A node of a workstream (its layer applies between Host and Session).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct WorkstreamNodeRef {
    pub workstream: String,
    pub node: String,
}

/// `agentconfig.effective` (hub): preview the config a launch would get.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EffectiveRequest {
    /// Target host (`None` = the hub's own).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<HostId>,
    pub driver: DriverId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workstream: Option<WorkstreamNodeRef>,
    /// The stored session layer of an existing session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionId>,
    /// An unsaved session layer (applied last among layers).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overrides: Option<OverrideLayer>,
}

/// `sessions.launch` (hub): create a session with the effective config.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LaunchRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<HostId>,
    pub driver: DriverId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_prompt: Option<String>,
    /// The session's display name, set at creation; the host tells the agent where the agent
    /// supports naming a conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default)]
    pub resume: ResumeRequest,
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workstream: Option<WorkstreamNodeRef>,
    /// The session's own layer; stored under `LayerScope::Session` once created.
    #[serde(default)]
    pub overrides: OverrideLayer,
    /// Launch under this session id; if a session with it already exists on the host, the
    /// launch returns it instead of starting another (idempotent launches).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<SessionId>,
}

impl LaunchRequest {
    pub fn new(driver: impl Into<DriverId>) -> Self {
        LaunchRequest {
            host: None,
            driver: driver.into(),
            cwd: None,
            model: None,
            mode: None,
            first_prompt: None,
            name: None,
            resume: ResumeRequest::New,
            labels: BTreeMap::new(),
            workstream: None,
            overrides: OverrideLayer::default(),
            id: None,
        }
    }
}

/// Result of `sessions.launch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LaunchReply {
    pub host: HostId,
    pub id: SessionId,
    pub effective: EffectiveConfig,
    /// What the runtime's renderer reported at launch (the same reasons as in `effective`).
    #[serde(default)]
    pub unsupported: Vec<Unsupported>,
}

