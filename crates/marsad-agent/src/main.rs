//! `marsad-agent`: see the crate docs of the library.

use std::process::ExitCode;

use marsad_agent::diag::{self, Role};
use marsad_agent::{parts, version};

fn main() -> ExitCode {
    // ssh runs `$SSH_ASKPASS "<prompt>"`: this binary, recognised by the environment the hub
    // sets for its links. First: the prompt is no command of ours, whatever its words.
    if std::env::var_os(marsad_agent::hub::provision::ASKPASS_HOST_ENV).is_some() {
        return askpass();
    }
    wasl_daemon::run(wasl_daemon::DaemonBuild {
        name: "marsad-agent",
        build: version::build_id(),
        target: version::target(),
        parts: parts::specs(),
        extra,
    })
}

fn askpass() -> ExitCode {
    let prompt: Vec<String> = std::env::args().skip(1).collect();
    let prompt = match prompt.first().map(String::as_str) {
        Some("askpass") => prompt[1..].join(" "),
        _ => prompt.join(" "),
    };
    // Its records go to the hub machine's shared file; a helper started without the directory
    // (an older hub) has no sink and a content-free panic hook.
    match std::env::var_os(marsad_agent::hub::provision::ASKPASS_DIAG_ENV) {
        Some(dir) => diag::start(Role::Askpass, dir.into()),
        None => diag::content_free_panic_hook("askpass"),
    }
    diag::init_tracing();
    let code = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt.block_on(marsad_agent::askpass::askpass(prompt)),
        Err(e) => {
            eprintln!("marsad-agent askpass: {e}");
            ExitCode::from(1)
        }
    };
    diag::finish();
    code
}

/// Marsad's own commands, after the daemon core's (`serve`, `bridge`, `stop`, `identity`, `mcp`,
/// `shim`, the drivers' wrappers). Any other command gets the usage of the whole binary.
fn extra(cmd: &str, rest: &[String]) -> Option<ExitCode> {
    Some(match cmd {
        "--version" | "-V" | "version" => print_version(),
        // The host's end of a hub's bootstrap (`boot`), then the bridge of the hub's link.
        "boot" => {
            let rest = rest.to_vec();
            on_runtime(|| async move { marsad_agent::boot::boot(rest).await })
        }
        // The `ask_user` MCP server (`--socket <daemon socket> --session <id>`), injected by the
        // hub into sessions whose CLI cannot ask the user itself; it builds its own runtime.
        "ask-mcp" => {
            diag::content_free_panic_hook("ask-mcp");
            marsad_agent::askmcp::run(rest)
        }
        // The WSL distribution's keep-alive (`hold` documents it); it has its own lock and no
        // sink.
        "hold-sessions" => marsad_agent::hold::run(rest),
        // No sink (it is a tool run beside the daemon, and what it reads is the daemon's
        // files): a panic prints where, never what.
        "diagnostics" => {
            diag::content_free_panic_hook("diagnostics");
            let rest = rest.to_vec();
            on_runtime(|| async move { marsad_agent::export_cli::run(&rest).await })
        }
        _ => {
            eprintln!(
                "usage: marsad-agent serve [--hub] [options] | bridge | stop | identity | boot --host-id <id> [--installed] | diagnostics export [options] | hold-sessions | ask-mcp | --version"
            );
            ExitCode::from(2)
        }
    })
}

/// `--version`: [`marsad_proto::agent::VersionInfo`] as one JSON line.
fn print_version() -> ExitCode {
    match serde_json::to_string(&version::info()) {
        Ok(l) => {
            println!("{l}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("marsad-agent: {e}");
            ExitCode::from(1)
        }
    }
}

/// Runs `work` on a multi-threaded runtime of its own.
fn on_runtime<F, Fut>(work: F) -> ExitCode
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ExitCode>,
{
    match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt.block_on(work()),
        Err(e) => {
            eprintln!("marsad-agent: cannot start the runtime: {e}");
            ExitCode::from(1)
        }
    }
}
