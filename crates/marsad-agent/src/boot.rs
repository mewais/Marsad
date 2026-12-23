//! `marsad-agent boot`: the host's end of a hub's bootstrap, once a helper of the hub's build is
//! installed (see [`crate::bootwire`] for the protocol, `hub::transport` for how it is started).
//!
//! It reports what the host has — this helper's build, hash and daemon identity, and the daemon
//! of this account: whether one answers, its identity, host id and pid — reads the hub's one
//! decision, carries it out on this connection (a restart stops the running daemon and waits
//! for its exit, however long that takes), makes sure a daemon runs (a start waits for its
//! readiness line, however long the host's login environment takes), says `MARSAD-OK` with what
//! it did, and then is the bridge on the same stdio. Nothing here retries or waits for a time.

use std::collections::HashSet;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use tokio::io::AsyncReadExt;
use wasit_control::Hello;
use wasit_diag::{Code, ErrorInfo, HomePath, Ident};
use wasl_daemon::{EnsureSpec, Ensured, Layout};
use wasl_proto::daemon::{ReplacePolicy, ShutdownReason};
use wasl_proto::diag::{emit, foreign, WaslEvent};

use crate::bootwire::{self, DaemonState, Decision, Report};
use crate::cli::Location;
use crate::diag::{self, Role};
use crate::launcher::{self, helper_bin};
use crate::version;

/// `boot`'s own flag: this run follows an install by the bootstrap (reported as `install=ok`).
const INSTALLED: &str = "--installed";

/// The OS word the scripts report (`uname -s`, or `Windows`).
fn os_word() -> &'static str {
    match std::env::consts::OS {
        "linux" => "Linux",
        "macos" => "Darwin",
        "windows" => "Windows",
        other => other,
    }
}

/// One protocol line on stdout (stdout is the hub's connection: nothing else is printed there).
fn say(line: &str) {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(format!("{line}\n").as_bytes());
    let _ = out.flush();
}

fn failed(stage: &str, reason: &str) -> ExitCode {
    eprintln!("marsad-agent boot: {stage}: {reason}");
    say(&bootwire::fail_line(stage, reason));
    ExitCode::from(1)
}

/// One line from the hub, read byte by byte (nothing past it is taken from the connection);
/// `None`: the hub closed it (it refused to go on).
async fn read_line() -> Option<String> {
    let mut stdin = tokio::io::stdin();
    let mut line = Vec::new();
    loop {
        let mut b = [0u8; 1];
        match stdin.read(&mut b).await {
            Ok(0) | Err(_) => return None,
            Ok(_) if b[0] == b'\n' => break,
            Ok(_) => line.push(b[0]),
        }
        if line.len() > 4096 {
            return None;
        }
    }
    Some(
        String::from_utf8_lossy(&line)
            .trim_end_matches('\r')
            .to_owned(),
    )
}

/// The endpoints a daemon of this account may serve: this layout's, and (unless an endpoint
/// was given) the one of a daemon of a build before the Wasl layout.
fn endpoints(layout: &Layout) -> Vec<PathBuf> {
    let mut sockets = vec![layout.socket()];
    if layout.socket_override.is_none() {
        sockets.extend(layout.legacy.as_ref().map(|l| l.socket.clone()));
    }
    sockets
}

/// The daemon of this account, as its endpoint answers, into `report`; the endpoint it was
/// found at (`None`: none serves).
async fn look_at_daemon(layout: &Layout, hello: &Hello, report: &mut Report) -> Option<PathBuf> {
    for socket in endpoints(layout) {
        let at = layout.clone().with_socket(Some(socket.clone()));
        match wasl_daemon::probe(&at, hello.clone()).await {
            Ok(Some(info)) => {
                report.daemon = DaemonState::Running;
                report.daemon_build = Some(info.identity.build.clone());
                report.daemon_host = Some(info.host_id.clone());
                report.daemon_pid = Some(info.pid);
                report.daemon_identity = Some(info.identity);
                return Some(socket);
            }
            Ok(None) => {}
            Err(_) => {
                report.daemon = DaemonState::Unreachable;
                return Some(socket);
            }
        }
    }
    report.daemon = DaemonState::Absent;
    None
}

/// `boot [--installed] <serve flags>`: see the module docs. The flags other than `--installed`
/// are the location flags of the daemon (see [`crate::cli`]) and are what a daemon this starts
/// is given.
pub async fn boot(args: Vec<String>) -> ExitCode {
    let installed = args.iter().any(|a| a == INSTALLED);
    let serve_args: Vec<String> = args.into_iter().filter(|a| a != INSTALLED).collect();
    let loc = match Location::parse(&serve_args) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("marsad-agent boot: {e}");
            return ExitCode::from(2);
        }
    };
    // A short-lived process of the machine: its records go to the shared file.
    diag::start(Role::Bridge, loc.layout().diag());
    // This is the hub link's bridge on the host: it keeps the records a `bridge` keeps (Wasl's
    // `wasl.bridge.*`), so an export reads the host's side of a link the same either way.
    emit(WaslEvent::BridgeStart {
        host_id: Ident::new(&loc.host_id()),
        pid: std::process::id(),
        data: HomePath::new(&loc.layout().data),
    });
    let code = run(loc, serve_args, installed).await;
    diag::finish();
    code
}

async fn run(loc: Location, serve_args: Vec<String>, installed: bool) -> ExitCode {
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => return failed("helper", &format!("cannot locate the helper: {e}")),
    };
    let hasher = exe.clone();
    let hash = tokio::task::spawn_blocking(move || bootwire::sha256_file(&hasher).ok())
        .await
        .ok()
        .flatten();
    let serve: Vec<OsString> = std::iter::once("serve".to_string())
        .chain(serve_args.iter().cloned())
        .map(OsString::from)
        .collect();
    // What this helper's daemon is: the hub decides by it against the running one's.
    let own = match wasl_daemon::identity_of_exe(&exe, &serve[1..]).await {
        Ok(id) => id,
        Err(e) => return failed("identity", &e.to_string()),
    };
    let hello = version::client_hello("marsad-agent-boot", "cli");
    let layout = loc.layout().clone();
    let mut report = Report {
        os: os_word().to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        helper_build: Some(version::build_id()),
        helper_hash: hash,
        helper_identity: Some(own.clone()),
        hasher: None,
        daemon: DaemonState::Absent,
        daemon_build: None,
        daemon_host: None,
        daemon_pid: None,
        daemon_identity: None,
        machine: Some(layout.machine.clone()),
        hostname: Some(wasl_daemon::layout::node_hostname()),
        address: std::env::var("SSH_CONNECTION")
            .ok()
            .and_then(|c| bootwire::server_address(&c)),
        installed,
    };
    let found = look_at_daemon(&layout, &hello, &mut report).await;
    say(&report.line());
    let Some(line) = read_line().await else {
        // The hub refused to go on (it said why on its side) or the connection ended.
        return ExitCode::from(1);
    };
    let stop = match Decision::parse(&line) {
        Some(Decision::Run) => "none",
        Some(Decision::Restart(_)) => {
            // No deadline: a daemon slow to stop is waited for until its lock is free (the
            // core's `stop`); progress goes to stderr, as `stop`'s does.
            eprintln!("waiting for the previous daemon to exit");
            let at = layout.clone().with_socket(found);
            let reason = ShutdownReason::Replace { by: own.clone() };
            if let Err(e) = wasl_daemon::stop(&at, hello.clone(), reason).await {
                return failed("stop", &e.to_string());
            }
            "stopped"
        }
        Some(Decision::Upload { .. }) => {
            return failed("decision", "this helper is installed; nothing to upload")
        }
        None => return failed("decision", &format!("unknown decision {line:?}")),
    };
    // The stable pointer names this build's helper before any daemon starts: a daemon reports
    // the pointer only when it resolves to itself, and sessions launched from now on (and the
    // continued ones, whose stored spec names the pointer) run this build's tool servers.
    if let Err(why) = launcher::publish(&exe) {
        return failed("launcher", &why);
    }
    // The daemon is ready before the connection becomes the bridge's: a running one is kept
    // (the hub decided so, by the same rule), one started here printed its readiness line. No
    // deadline: a slow login environment is waited for; the wait ends with the daemon's
    // readiness line or its exit.
    let spec = EnsureSpec {
        layout,
        exe: exe.clone(),
        args: serve,
        env: Vec::new(),
        own,
        policy: ReplacePolicy::Provisioning,
        hello,
    };
    eprintln!("waiting for the daemon to be ready");
    let (daemon, socket) = match wasl_daemon::ensure_daemon(spec.clone()).await {
        Ok(e) => {
            let word = match e {
                Ensured::Running(_) => "running",
                Ensured::Started(_) | Ensured::Replaced { .. } => "started",
            };
            (word, PathBuf::from(&e.info().socket))
        }
        Err(e) => {
            emit(WaslEvent::BridgeDaemon {
                outcome: Code::st("failed"),
                error: Some(foreign("failed", &e.to_string())),
            });
            return failed("daemon", &e.to_string());
        }
    };
    emit(WaslEvent::BridgeDaemon {
        outcome: Code::st(daemon),
        error: None,
    });
    cleanup(&exe);
    say(&bootwire::format(
        bootwire::OK,
        &[
            ("stop", Some(stop)),
            ("install", Some(if installed { "ok" } else { "none" })),
            ("daemon", Some(daemon)),
        ],
    ));
    bridge(&socket, spec).await
}

/// The bridge of the hub's link on this connection's stdio, to the daemon at `socket`. Should
/// that daemon be gone before the bridge connects, one is made sure of again, as a `bridge`
/// does (the automatic policy: only a newer build replaces one running).
async fn bridge(socket: &Path, spec: EnsureSpec) -> ExitCode {
    let spec = EnsureSpec {
        policy: ReplacePolicy::Automatic,
        ..spec
    };
    let start = move || async move {
        wasl_daemon::ensure_daemon(spec)
            .await
            .map(|_| ())
            .map_err(std::io::Error::other)
    };
    match wasit_control::bridge(
        tokio::io::stdin(),
        tokio::io::stdout(),
        &wasit_control::local_endpoint(socket),
        start,
        wasit_control::BridgeOptions::default(),
    )
    .await
    {
        Ok(()) => {
            emit(WaslEvent::BridgeEnd {
                reason: Code::st("ended"),
                error: None,
            });
            ExitCode::SUCCESS
        }
        Err(e) => {
            let (reason, error) = match &e {
                wasit_control::BridgeError::Io(io) => ("io_error", ErrorInfo::io(io)),
                // What the OS or a start said: not kept as text.
                wasit_control::BridgeError::Unavailable(m) => {
                    ("no_daemon", foreign("unavailable", m))
                }
            };
            emit(WaslEvent::BridgeEnd {
                reason: Code::st(reason),
                error: Some(error),
            });
            eprintln!("marsad-agent boot: bridge: {e}");
            ExitCode::from(1)
        }
    }
}

/// Removes what earlier bootstraps left: unfinished uploads next to this helper, the builds'
/// directories (every one but this one) that no session record references, keeping the most
/// recent unreferenced other (a second hub version, or a machine of a shared home still running
/// the previous one), the Windows boot programs (compiled again when an upload needs one) and the
/// flat layout of builds before per-build directories, unless a session references it too. A
/// referenced helper is never removed: a session that ended can be continued, which replays the
/// spawn spec stored in its record, and that spec names the helper its MCP servers run from.
/// The build the stable helper pointer (`bin/marsad-agent`, see [`crate::launcher`]) targets is
/// kept, and the pointer itself is never removed. When a record cannot be read nothing but the
/// uploads is removed. Best effort: what cannot be
/// removed (a running program on Windows) stays for the next time; nothing waits or retries.
fn cleanup(exe: &Path) {
    let Some((platform, build, bin)) = helper_bin(exe) else {
        return;
    };
    for e in std::fs::read_dir(&platform).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if abandoned_upload(&name) {
            let _ = std::fs::remove_file(e.path());
        }
    }
    let Some(root) = bin.parent() else {
        return;
    };
    let referenced = match referenced_helpers(root, &bin) {
        // The build the stable pointer targets is kept as well: sessions launched from now on
        // run it through the pointer, whatever the records say.
        Ok(mut found) => {
            found.extend(launcher::pointer_build(&bin));
            found
        }
        Err(why) => {
            eprintln!("marsad-agent boot: helper builds kept: {why}");
            return;
        }
    };
    let mut others: Vec<(std::time::SystemTime, PathBuf, String)> = Vec::new();
    for e in std::fs::read_dir(&bin).into_iter().flatten().flatten() {
        let path = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        // The stable pointer is not a build: it is never removed (its target is kept above).
        if name == launcher::POINTER {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        if meta.is_dir() {
            if path != build {
                let at = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                others.push((at, path, name));
            }
        } else if !referenced.contains(&name)
            && (name.starts_with("marsad-boot-") || name.starts_with("marsad-agent"))
        {
            let _ = std::fs::remove_file(&path);
        }
    }
    others.sort_by_key(|o| std::cmp::Reverse(o.0));
    let unreferenced = others
        .into_iter()
        .filter(|(_, _, name)| !referenced.contains(name));
    for (_, dir, _) in unreferenced.skip(1) {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// The names, directly under `bin`, of the helper directories that the session records of the
/// data root `root` reference: every `session.json` of every machine sharing the home (and of
/// the flat `sessions/` of earlier builds). A record's strings are searched for the helper
/// directory's own path, so a path nested in JSON (the agent's config carried in an environment
/// variable or an argument) is found too; the generated files are stored in the record itself.
/// `Err` names a record that cannot be read or parsed: what it references is then unknown.
fn referenced_helpers(root: &Path, bin: &Path) -> Result<HashSet<String>, String> {
    let prefixes = helper_prefixes(bin);
    let mut sessions = Vec::new();
    for machine in list_dirs(&root.join("machines"))? {
        sessions.extend(list_dirs(&machine.join("sessions"))?);
    }
    sessions.extend(list_dirs(&root.join("sessions"))?);
    let mut found = HashSet::new();
    for dir in sessions {
        let path = dir.join("session.json");
        let text = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        let record: serde_json::Value =
            serde_json::from_slice(&text).map_err(|e| format!("{}: {e}", path.display()))?;
        collect_helpers(&record, &prefixes, &mut found);
    }
    Ok(found)
}

/// The directories directly inside `dir` (none when it does not exist).
fn list_dirs(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("{}: {e}", dir.display()))?;
        if entry.path().is_dir() {
            out.push(entry.path());
        }
    }
    Ok(out)
}

/// What a helper path looks like inside a record: the helper directory followed by a separator.
/// A path that a JSON string holds twice (a JSON document inside a JSON string) has its
/// backslashes doubled, so that form is searched for too.
fn helper_prefixes(bin: &Path) -> Vec<String> {
    let plain = bin.to_string_lossy().into_owned();
    let doubled = plain.replace('\\', "\\\\");
    let mut out = vec![format!("{plain}/"), format!("{plain}\\")];
    if doubled != plain {
        out.push(format!("{doubled}\\\\"));
    }
    out
}

fn collect_helpers(value: &serde_json::Value, prefixes: &[String], found: &mut HashSet<String>) {
    match value {
        serde_json::Value::String(text) => collect_text(text, prefixes, found),
        serde_json::Value::Array(items) => {
            for item in items {
                collect_helpers(item, prefixes, found);
            }
        }
        serde_json::Value::Object(map) => {
            for item in map.values() {
                collect_helpers(item, prefixes, found);
            }
        }
        _ => {}
    }
}

/// Records the directory name that follows each helper prefix in `text`.
fn collect_text(text: &str, prefixes: &[String], found: &mut HashSet<String>) {
    for prefix in prefixes {
        for (at, _) in text.match_indices(prefix.as_str()) {
            let name: String = text[at + prefix.len()..]
                .chars()
                .take_while(|c| !matches!(c, '/' | '\\' | '"' | '\'') && !c.is_whitespace())
                .collect();
            if !name.is_empty() {
                found.insert(name);
            }
        }
    }
}

/// Whether `name` is an upload that nobody is writing any more. A home may be shared by
/// several machines whose bootstraps install into the same directory at once, so a temporary
/// file is only known abandoned when it is this machine's (`marsad-agent.new.<host>.<pid>`, the
/// POSIX script's name) and its writer is gone. Linux answers that from `/proc`; elsewhere a
/// POSIX leftover is kept (its build directory goes with the keep-two rule), and on Windows the
/// boot program's file (`marsad-agent.exe.new.<pid>`) cannot be removed while it is written, so
/// trying is safe.
fn abandoned_upload(name: &str) -> bool {
    if cfg!(windows) {
        return name.starts_with("marsad-agent.exe.new.");
    }
    let Some(rest) = name.strip_prefix("marsad-agent.new.") else {
        return false;
    };
    let Some((host, pid)) = rest.rsplit_once('.') else {
        return false;
    };
    if !cfg!(target_os = "linux") || pid.parse::<u32>().is_err() {
        return false;
    }
    let ours = std::fs::read_to_string("/proc/sys/kernel/hostname").unwrap_or_default();
    host == ours.trim() && !Path::new("/proc").join(pid).exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_helper_layout_is_cleaned() {
        let root = std::env::temp_dir().join(format!("mrs-boot-clean-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let bin = root.join(".marsad").join("bin");
        let mk = |rel: &str, file: &str| {
            let d = bin.join(rel);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join(file), b"x").unwrap();
            d.join(file)
        };
        let old1 = mk("b1/Linux-x86_64", "marsad-agent");
        // Ordered by modification time: b2 newer than b1, b3 the newest other.
        let set = |p: &Path, s: u64| {
            let t = std::time::UNIX_EPOCH + std::time::Duration::from_secs(s);
            std::fs::File::options()
                .write(true)
                .open(p)
                .unwrap()
                .set_modified(t)
                .unwrap();
        };
        let old2 = mk("b2/Linux-x86_64", "marsad-agent");
        let legacy = mk("Linux-x86_64", "marsad-agent");
        let me = mk("cur/Linux-x86_64", "marsad-agent");
        let host = std::fs::read_to_string("/proc/sys/kernel/hostname").unwrap_or_default();
        // A writer that is gone (pid beyond the kernel's maximum), and one that is alive (us).
        let leftover = mk(
            "cur/Linux-x86_64",
            &format!("marsad-agent.new.{}.4194305", host.trim()),
        );
        let live = mk(
            "cur/Linux-x86_64",
            &format!("marsad-agent.new.{}.{}", host.trim(), std::process::id()),
        );
        let other_machine = mk("cur/Linux-x86_64", "marsad-agent.new.elsewhere.4194305");
        std::fs::write(bin.join("marsad-boot-abc.exe"), b"x").unwrap();
        for (d, s) in [("b1", 10), ("b2", 30), ("Linux-x86_64", 20)] {
            let dir = std::fs::File::open(bin.join(d)).unwrap();
            dir.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(s))
                .unwrap();
        }
        set(&old1, 1);
        cleanup(&me);
        assert!(me.exists(), "this helper stays");
        if cfg!(target_os = "linux") {
            assert!(!leftover.exists(), "an abandoned upload goes");
        }
        assert!(live.exists(), "an upload being written stays");
        assert!(other_machine.exists(), "another machine's upload stays");
        assert!(old2.exists(), "the most recent other build stays");
        assert!(!old1.exists() && !legacy.exists(), "older ones go");
        assert!(!bin.join("marsad-boot-abc.exe").exists());
        // Not in the helper layout: nothing is touched.
        let elsewhere = root
            .join("target")
            .join("debug")
            .join("x")
            .join("marsad-agent");
        std::fs::create_dir_all(elsewhere.parent().unwrap()).unwrap();
        assert!(helper_bin(&elsewhere).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Writes `path` (creating its directories) with `text`.
    fn write_file(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// Sets a build directory's age (the keep rule orders the builds by it).
    fn age(dir: &Path, secs: u64) {
        let t = std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs);
        std::fs::File::open(dir).unwrap().set_modified(t).unwrap();
    }

    /// The data root of a home with a bin directory, and the helper of each build name in it.
    fn helper_home(name: &str) -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("mrs-boot-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let home = root.join(".marsad");
        let bin = home.join("bin");
        (home, bin)
    }

    #[test]
    fn a_build_a_session_record_references_is_kept() {
        let (home, bin) = helper_home("refs");
        let helper = |build: &str| bin.join(build).join("Linux-x86_64").join("marsad-agent");
        let flat = bin.join("Linux-x86_64").join("marsad-agent");
        let (old, by_env, by_file, recent, me) = (
            helper("old"),
            helper("by-env"),
            helper("by-file"),
            helper("recent"),
            helper("cur"),
        );
        for p in [&old, &by_env, &flat, &by_file, &recent, &me] {
            write_file(p, "x");
        }
        age(&bin.join("old"), 10);
        age(&bin.join("by-env"), 20);
        age(&bin.join("Linux-x86_64"), 30);
        age(&bin.join("by-file"), 40);
        age(&bin.join("recent"), 50);
        // A record of another machine of the shared home: the agent's config nested in an
        // environment variable (as a JSON string), a flat path in an argument, and a generated
        // file whose contents the record holds.
        let nested = format!(
            "{{\"mcp\":{{\"wasl\":{{\"command\":[\"{}\",\"mcp\"]}}}}}}",
            by_env.display()
        );
        let record = |machine: &str, id: &str, spec: serde_json::Value| {
            let path = home
                .join("machines")
                .join(machine)
                .join("sessions")
                .join(id)
                .join("session.json");
            write_file(&path, &serde_json::json!({ "spec": spec }).to_string());
        };
        record(
            "other",
            "s1",
            serde_json::json!({ "env": [["KILO_CONFIG_CONTENT", nested]] }),
        );
        record(
            "other",
            "s2",
            serde_json::json!({ "extra_args": ["--mcp-config", format!("{{\"command\":\"{}\"}}", flat.display())] }),
        );
        record(
            "this",
            "s3",
            serde_json::json!({ "files": [{ "path": "mcp.json", "contents": format!("{{\"command\":\"{}\"}}", by_file.display()) }] }),
        );
        cleanup(&me);
        assert!(me.exists(), "this helper stays");
        assert!(by_env.exists(), "referenced in a nested environment value");
        assert!(flat.exists(), "the flat layout, referenced by an argument");
        assert!(by_file.exists(), "referenced by a generated file");
        assert!(recent.exists(), "the most recent unreferenced other stays");
        assert!(!old.exists(), "an unreferenced older build goes");
        let _ = std::fs::remove_dir_all(home.parent().unwrap());
    }

    /// The pointer's target is kept although no record references it, and the pointer itself is
    /// never removed: the current build (`cur`) keeps the pointer on `old`, the oldest build,
    /// while `mid` (older than `recent`, the most recent other) is the one that goes.
    #[cfg(unix)]
    #[test]
    fn cleanup_keeps_the_build_the_pointer_targets() {
        let (home, bin) = helper_home("pointer");
        let helper = |build: &str| bin.join(build).join("Linux-x86_64").join("marsad-agent");
        let (old, mid, recent, me) = (
            helper("old"),
            helper("mid"),
            helper("recent"),
            helper("cur"),
        );
        for p in [&old, &mid, &recent, &me] {
            write_file(p, "x");
        }
        age(&bin.join("old"), 10);
        age(&bin.join("mid"), 20);
        age(&bin.join("recent"), 30);
        age(&bin.join("cur"), 40);
        crate::launcher::publish(&old).unwrap();
        cleanup(&me);
        let pointer = bin.join(crate::launcher::POINTER);
        assert!(
            std::fs::symlink_metadata(&pointer)
                .unwrap()
                .file_type()
                .is_symlink(),
            "the pointer stays"
        );
        assert_eq!(std::fs::read_link(&pointer).unwrap(), old);
        assert!(old.exists(), "the pointer's target is kept");
        assert!(recent.exists(), "the most recent other stays");
        assert!(me.exists(), "this helper stays");
        assert!(!mid.exists(), "an unreferenced older build goes");
        let _ = std::fs::remove_dir_all(home.parent().unwrap());
    }

    #[test]
    fn an_unreadable_record_removes_no_build() {
        let (home, bin) = helper_home("unreadable");
        let helper = |build: &str| bin.join(build).join("Linux-x86_64").join("marsad-agent");
        let (old, recent, me) = (helper("old"), helper("recent"), helper("cur"));
        for p in [&old, &recent, &me] {
            write_file(p, "x");
        }
        age(&bin.join("old"), 10);
        age(&bin.join("recent"), 50);
        // What the record references is unknown while it cannot be read: nothing is removed.
        write_file(
            &home
                .join("machines")
                .join("other")
                .join("sessions")
                .join("s1")
                .join("session.json"),
            "{ not json",
        );
        cleanup(&me);
        assert!(old.exists() && recent.exists() && me.exists());
        let _ = std::fs::remove_dir_all(home.parent().unwrap());
    }
}
