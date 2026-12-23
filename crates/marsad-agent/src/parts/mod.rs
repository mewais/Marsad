//! Marsad's parts of the Wasl daemon (`wasl_daemon::DaemonPart`): what `marsad-agent` adds to
//! the core's session runtime, Wasl node and lifecycle.
//!
//! * [`host`] (`marsad.host`, every daemon): git, terminals, commands, files, `ask.*` and the
//!   agent-config base layer for the daemon's own machine.
//! * [`hub`] (`marsad.hub`, `serve --hub`, the GUI machine's daemon): hosts and their links,
//!   provisioning, fleet, store, effective config and session launch, workstreams and
//!   diagnostics exports; it routes requests naming another host to that host's daemon and
//!   supervises the Wasl node.

pub mod host;
pub mod hub;

use wasl_daemon::PartSpec;

/// The parts of `marsad-agent`, in registration order (the hub wraps what the host mounted).
pub fn specs() -> Vec<PartSpec> {
    vec![host::spec(), hub::spec()]
}

/// A part failed to start with one of our own errors (see `crate::diag::ours`).
fn own_error(code: &'static str, e: &impl std::fmt::Display) -> wasl_daemon::PartError {
    wasl_daemon::PartError {
        reason: crate::diag::ours(code, e),
        full: e.to_string(),
    }
}

/// A part failed with an error whose text may quote stored data (see `crate::diag::foreign`).
fn foreign_error(code: &'static str, e: &impl std::fmt::Display) -> wasl_daemon::PartError {
    wasl_daemon::PartError {
        reason: crate::diag::foreign(code, &e.to_string()),
        full: e.to_string(),
    }
}
