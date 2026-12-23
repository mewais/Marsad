//! The agent's own diagnostics wiring (design S4, §6.1, §6.3): the sink of Marsad's own
//! short-lived processes, the panic hook, the `tracing` bridge, and the one place where free
//! error text is made.
//!
//! * The daemon's commands (`serve`, `bridge`, `stop`, `identity`, `mcp`, `shim`) are the Wasl
//!   daemon core's (`wasl_daemon`): it installs their sinks (the daemon's `daemon.ndjson`, the
//!   shared `aux.ndjson` of short-lived processes) and records their life (`WaslEvent`). The
//!   hub's and the host's records below go into the daemon's sink.
//! * `boot` and the askpass helper ([`Role::Bridge`], [`Role::Askpass`]) are short-lived
//!   processes of Marsad's own: they append to `aux.ndjson` and end with [`finish`], which waits
//!   (bounded) for their last record.
//! * `ask-mcp`, `hold-sessions` and `diagnostics` know no sink: they get only
//!   [`content_free_panic_hook`].
//!
//! **stderr.** No process writes formatted `tracing` text to a file by default: `tracing` is
//! bridged to per-minute counts ([`init_tracing`]). `WASL_LOG=<level>` ([`DEV_ENV`], the core's
//! variable) is the developer override: plain (no colour) `tracing` text on stderr and the
//! default panic message.
//!
//! **Free text.** The only `ErrorInfo::ours` call is in [`ours`] and the only `DiagText::new`
//! calls are here too (all pinned by `tests/diag_sites.rs`): callers pass the `Display` of
//! Marsad's or Wasit's own error types (an OS reason, a path of Marsad's own files, a fixed
//! message), never anything a session, a peer or a CLI wrote. Errors that might quote stored
//! or journaled data (the Wasl node, the hub's store) go through [`foreign`] and keep only a
//! code, a length and a fingerprint. What a host printed before its report (a banner) is the
//! one other text that is kept, bounded and scrubbed of every registered secret ([`shape`]);
//! what a transport command said when a connect failed is wasit-control's record
//! (`wasit_control::ConnectDiag`). The same transport text ([`transport`]) carries what the
//! hub's own local ssh questions to a shared connection said (`ssh -O check` / `-O exit` stderr)
//! and the last lines of a shared connection's log when it was found ended (`ssh.master_*`, see
//! `hub/master.rs`): ssh's words, scrubbed and bounded, as any ssh text; no new free-text path.

use std::io::Write as _;
use std::path::PathBuf;
use std::time::Instant;

use marsad_proto::diag::MarsadEvent;
use tracing_subscriber::prelude::*;
use wasit_diag::{Code, DiagText, ErrorInfo, Ident, Ms, Origin, SinkConfig};
use wasl_daemon::layout::DIAG_AUX;

use crate::version;

/// The developer override: plain `tracing` text on stderr, and the default panic message. The
/// Wasl daemon core's variable, so one setting covers every process of the binary.
pub const DEV_ENV: &str = "WASL_LOG";
/// A writer of the shared `aux.ndjson` skips (and counts) records once the file holds this much.
pub const AUX_CAP: u64 = 4 << 20;

/// Marsad's own processes that write diagnostics; the record's `src`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    /// `boot`: the host's end of a hub's bootstrap, then the bridge of its link.
    Bridge,
    /// The `SSH_ASKPASS` helper.
    Askpass,
}

impl Role {
    /// The `src` of this role's records.
    pub fn src(self) -> &'static str {
        match self {
            Role::Bridge => "bridge",
            Role::Askpass => "askpass",
        }
    }
}

/// `WASL_LOG` is set (and not empty).
pub fn developer() -> bool {
    std::env::var_os(DEV_ENV).is_some_and(|v| !v.is_empty())
}

/// The sink config of `role` writing in `dir` (the shared file).
pub fn sink_config(role: Role, dir: PathBuf) -> SinkConfig {
    let build = Ident::new(&version::build_id());
    SinkConfig::shared(Code::st(role.src()), build, dir, DIAG_AUX, AUX_CAP)
}

/// Installs this process's sink in `dir` (created, private, by the sink's writer thread), the
/// panic hook, and records `process.start`. Returns at once; an install that fails says so on
/// stderr (the only place left) and the process runs without diagnostics.
pub fn start(role: Role, dir: PathBuf) {
    match wasit_diag::install(sink_config(role, dir)) {
        Ok(()) => wasit_diag::announce_process(),
        Err(e) => eprintln!("marsad-agent: no diagnostics: {e}"),
    }
    // Without a sink the hook records nothing and prints nothing: the payload of a panic can
    // hold content and stderr is a file.
    wasit_diag::install_panic_hook(developer());
}

/// Records `event` (never waits).
pub fn emit(event: MarsadEvent) {
    wasit_diag::emit(&event);
}

/// Waits (bounded) until this process's records are written: the last thing a process does.
pub fn finish() {
    // A timeout or a writer that cannot write changes nothing for a process that is ending.
    let _finished = wasit_diag::shutdown();
}

/// `tracing` is counted into the sink (`trace.counted` once a minute: target, level, count;
/// never a message or a field). Its text goes nowhere unless `WASL_LOG` is set: then plain
/// text (no colour codes) goes to stderr.
pub fn init_tracing() {
    let dev = developer();
    let text = dev.then(|| {
        tracing_subscriber::fmt::layer()
            .with_ansi(false)
            .with_writer(std::io::stderr)
            .with_filter(
                tracing_subscriber::EnvFilter::try_from_env(DEV_ENV)
                    .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
            )
    });
    // Only fails when a subscriber is already set.
    let installed = tracing_subscriber::registry()
        .with(wasit_diag::tracing_layer())
        .with(text)
        .try_init()
        .is_ok();
    if dev && installed {
        tracing::info!("WASL_LOG is set: developer log text goes to stderr");
    }
}

/// The panic hook of a process that has no sink (`mcp`, `ask-mcp`: they run inside an agent CLI
/// and know no data directory): one line on stderr with where it happened and the kind and
/// length of the payload, never the payload (it can hold a tool's arguments); nothing is
/// written to any file. With `WASL_LOG` set the default message follows.
pub fn content_free_panic_hook(what: &'static str) {
    let previous = std::panic::take_hook();
    let dev = developer();
    std::panic::set_hook(Box::new(move |info| {
        let payload = info.payload();
        let (kind, len) = if let Some(s) = payload.downcast_ref::<&'static str>() {
            ("static str", s.chars().count())
        } else if let Some(s) = payload.downcast_ref::<String>() {
            ("string", s.chars().count())
        } else {
            ("other", 0)
        };
        let at = info.location().map_or_else(
            || "an unknown place".to_owned(),
            |l| format!("{}:{}:{}", l.file(), l.line(), l.column()),
        );
        // Not `eprintln!`: it panics when stderr is closed, and a panic inside the hook aborts.
        let _printed = writeln!(
            std::io::stderr(),
            "marsad-agent {what}: panicked at {at} ({kind}, {len} chars)"
        );
        if dev {
            previous(info);
        }
    }));
}

/// Milliseconds since `since`.
pub fn ms(since: Instant) -> Ms {
    Ms::of(since.elapsed())
}

/// An I/O error as a record field (its kind and OS error number, never the message).
pub fn io(e: &std::io::Error) -> ErrorInfo {
    ErrorInfo::io(e)
}

/// The `Display` of one of our own error types, as a record field (scrubbed, bounded). The one
/// `ErrorInfo::ours` call of this crate: callers pass errors whose text names an operation and
/// the OS's reason or a path of Marsad's own files, never what a session, a peer or a CLI
/// wrote (see the module documentation).
pub fn ours(code: &'static str, e: &impl std::fmt::Display) -> ErrorInfo {
    ErrorInfo::ours(Code::st(code), e)
}

/// A text that may quote data (stored documents, journals, a peer): only a code, its length and
/// a fingerprint are kept.
pub fn foreign(code: &str, text: &str) -> ErrorInfo {
    ErrorInfo::foreign(Code::new(code), text)
}

/// Transport text, bounded and scrubbed of every registered secret and project path: what a
/// host printed before its report (`shape`), and a link's last error as the link layer states
/// it, for the manifest of a diagnostics export, and ssh's words about a shared connection (the
/// tail of its log, the stderr of `ssh -O`). The one `DiagText::new(Origin::Transport, …)`
/// call of this crate; what a transport command said when a connect failed is recorded by
/// wasit-control (`wasit_control::ConnectDiag`), not here.
pub(crate) fn transport(text: &str) -> DiagText {
    DiagText::new(Origin::Transport, text)
}

/// A short look at what a host printed before its report (a banner): scrubbed first, then cut
/// to [`SHAPE_CHARS`] characters, so a registered secret is never cut in half before it is
/// masked.
pub fn shape(text: &str) -> DiagText {
    let scrubbed = transport(text);
    let head: String = scrubbed.as_str().chars().take(SHAPE_CHARS).collect();
    transport(&head)
}

/// What a host's environment capture wrote about itself (a note on why an attempt failed, how its
/// setup commands ended): scrubbed and cut to its first line (`Origin::HostShell`). Never the
/// output of the setup commands. For the export's manifest (`hub/export/facts.rs`).
pub fn host_note(text: &str) -> DiagText {
    DiagText::new(Origin::HostShell, text)
}

/// One entry of a host's `PATH`, as the manifest of an export shows it (design §6.5: the
/// host's `PATH` is included, scrubbed and bounded). Scrubbing replaces what is registered with
/// the hub (secrets, this machine's home directory); the host's own home directory is not known
/// here and shows as it is.
pub fn host_path(entry: &str) -> DiagText {
    DiagText::new(Origin::Own, entry)
}

/// Characters of a host's preamble that [`shape`] keeps.
pub const SHAPE_CHARS: usize = 120;
