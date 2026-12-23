//! marsad-agent — the one daemon binary, the same on every machine: the Wasl daemon core
//! (`wasl_daemon`: session runtime, Wasl node, lifecycle) with Marsad's [`parts`].
//!
//! * The core's commands: `serve [--hub]` runs the daemon (the host part [`parts::host`] on
//!   every machine; with `--hub`, the GUI machine's daemon, also the hub part [`parts::hub`]:
//!   hosts + links + provisioning, fleet, store, effective config and session launch, routing to
//!   remote daemons); `bridge` pipes stdio to the local daemon (starting it if needed), the
//!   remote end of a hub link; `stop`; `identity`; `shim` (the per-session process holder);
//!   `mcp` (the Wasl MCP server the hub injects into every session it launches).
//! * `boot` is the host's end of a hub's bootstrap ([`boot`], protocol in [`bootwire`]): it
//!   reports, carries out the hub's decision, and then is the bridge.
//! * `ask-mcp` is the `ask_user` MCP server ([`askmcp`]); the askpass helper ([`askpass`]) is
//!   recognised by its environment.
//! * `diagnostics export` writes the diagnostics export (the file the app's Settings saves) for
//!   when the app cannot start ([`export_cli`]).
//! * `hold-sessions` keeps a WSL distribution up while the daemon has live sessions ([`hold`]);
//!   the hub runs it in the distribution ([`hub::wsl_hold`]).
//! * `--version` prints [`marsad_proto::agent::VersionInfo`] as one JSON line.

#![forbid(unsafe_code)]

pub mod askmcp;
pub mod askpass;
pub mod boot;
pub mod bootwire;
pub mod cli;
pub mod diag;
pub mod export_cli;
pub mod hold;
pub mod host;
pub mod hub;
pub mod hub_events;
pub mod launcher;
pub mod parts;
pub mod util;
pub mod version;
