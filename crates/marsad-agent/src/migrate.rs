//! Adopting the flat layout of builds before the per-machine layout (`marsad_proto::layout`).
//!
//! Earlier builds kept everything directly in the data root: `<root>/marsad.sock` (+ `.lock`),
//! `<root>/sessions/<id>/` (with each shim's `shim.lock` and `ctl.sock` inside), `<root>/wasl`
//! and `<root>/store`. On a home directory shared by several machines that layout belongs to
//! whichever machine ran it. At start, holding this machine's own lock, the daemon:
//!
//! 1. looks at the legacy daemon: its lock free ⇒ nobody runs it; held and its endpoint
//!    answers ⇒ an earlier build on THIS machine (sockets are per-kernel) — it is asked to exit;
//!    held but the endpoint refuses ⇒ another machine's daemon: the whole legacy layout is left
//!    alone;
//! 2. claims each legacy session by renaming its directory into
//!    `<root>/machines/<key>/sessions/` (same filesystem: a live shim keeps writing through its
//!    open descriptors; its socket moves with the directory, and the runtime finds a legacy
//!    shim's lock in the data directory until its next process generation; the old path
//!    becomes a symlink to the new one while that shim runs, since it reopens its journal by
//!    path — on Windows a live session's directory cannot be renamed and is claimed once it
//!    has exited): finished sessions
//!    and sessions whose shim answers locally are claimed; a session whose shim lock is held but
//!    whose socket refuses (another machine's) is left; a session with no live shim and no exit
//!    record that was written in the last 10 minutes is left for a later start (it may belong to
//!    a machine whose locks this one cannot see);
//! 3. moves `wasl/` and `store/` when this machine does not have its own yet, and removes the
//!    legacy socket and lock files once nothing is left to protect.
//!
//! 4. adopts the sessions this machine left under an earlier machine key (a sibling
//!    `machines/<old>` recorded with this kernel host name, e.g. after a reinstall changed the
//!    machine id; `wasit_runtime::rehome`).
//!
//! Every step is a rename or a removal of something this machine owns; nothing is copied, and
//! a failure only logs and leaves the legacy file where it was.

use std::path::Path;
use std::time::{Duration, SystemTime};

use marsad_proto::layout::Layout;
use marsad_proto::methods;
use wasit_control::{ClientOptions, ControlClient, Endpoint, Hello, InstanceLock, LockError};
use wasit_shim::{ShimClient, ShimState};

use crate::hub_events;
use crate::version;

/// A session without an exit record touched more recently than this is not claimed yet.
const RECENT: Duration = Duration::from_secs(600);

/// Ask the daemon at `ep` to shut down and wait until it closed the connection. `false` when
/// nobody answers there.
pub async fn stop_endpoint(ep: &Endpoint) -> bool {
    let opts = ClientOptions::new(Hello::new(version::build_id(), "marsad-agent-stop", "cli"));
    let Ok(Ok(client)) = tokio::time::timeout(
        Duration::from_secs(5),
        ControlClient::connect_endpoint(ep, opts),
    )
    .await
    else {
        return false;
    };
    // The daemon may close the connection before answering; both mean it is going down.
    let _ = client
        .request::<marsad_proto::Ack>(methods::DAEMON_SHUTDOWN, (), Duration::from_secs(10))
        .await;
    // No deadline: a daemon slow to exit is waited for; the caller waits on its lock next.
    client.closed().await;
    true
}

/// Wait, with no deadline, until no process holds the instance lock at `path`.
///
/// The holder is a daemon that is exiting (or an earlier build of one), and it releases the lock
/// when it exits: that release is the event waited for, a blocking shared `flock`, so there is no
/// timer and no polling, and a slow exit is never given up on. The lock is released again at
/// once; a caller that needs to hold it takes it with `InstanceLock::try_acquire` and waits again
/// if another process took it first. No lock file means there is nothing to wait for.
///
/// The `flock` blocks a thread of its own, not a task on the runtime's blocking pool: the runtime
/// waits for its blocking work when it shuts down, so a holder that never released would keep a
/// cancelled caller's process from ending. A detached thread is ended by the process's exit, and
/// dropping the returned future (Ctrl-C, a caller giving up) abandons the wait at once.
pub(crate) async fn wait_free(path: &Path) -> std::io::Result<()> {
    let path = path.to_owned();
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("marsad-lock-wait".into())
        .spawn(move || {
            let _ = tx.send(lock_released(&path));
        })?;
    rx.await
        .map_err(|_| std::io::Error::other("the lock wait ended without an answer"))?
}

/// The blocking half of [`wait_free`]: returns once a shared lock on `path` is granted.
fn lock_released(path: &Path) -> std::io::Result<()> {
    let file = match std::fs::OpenOptions::new().read(true).open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    file.lock_shared()?;
    file.unlock()
}

/// What happened (for logs and tests).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub foreign_daemon: bool,
    pub stopped_daemon: bool,
    pub claimed: Vec<String>,
    pub left: Vec<String>,
    /// Sessions adopted from this machine's directory under an earlier key.
    pub rehomed: Vec<String>,
}

pub async fn run(layout: &Layout) -> Report {
    let r = adopt_all(layout, &wasit_runtime::machine::kernel_host_name()).await;
    if r != Report::default() {
        hub_events::migrate_adopted(&r);
    }
    r
}

/// The legacy flat layout, then this machine's directory under an earlier key, for a machine
/// whose kernel host name is `hostname`.
async fn adopt_all(layout: &Layout, hostname: &str) -> Report {
    let mut r = adopt(layout).await;
    let re = wasit_runtime::rehome::adopt_same_host(
        &layout.root,
        &layout.machine,
        hostname,
        &layout.run,
    )
    .await;
    r.rehomed = re.adopted.iter().map(|id| id.to_string()).collect();
    r
}

async fn adopt(layout: &Layout) -> Report {
    let mut report = Report::default();
    let root = &layout.root;
    let legacy_sessions = root.join("sessions");
    let legacy_socket = layout.legacy_socket();
    let legacy_lock = wasit_control::lock_path_for(&legacy_socket);
    if !legacy_sessions.exists() && !legacy_lock.exists() && !legacy_socket.exists() {
        return report;
    }
    // 1. The legacy daemon.
    let lock = match take_legacy_lock(&legacy_lock).await {
        Some(l) => Some(l),
        None => {
            let ep = wasit_control::local_endpoint(&legacy_socket);
            if stop_endpoint(&ep).await {
                report.stopped_daemon = true;
                wait_legacy_lock(&legacy_lock).await
            } else {
                None
            }
        }
    };
    if lock.is_none() && legacy_lock.exists() {
        report.foreign_daemon = true;
        hub_events::migrate_foreign_daemon(root);
        return report;
    }
    // 2. Sessions.
    let target = layout.data.join("sessions");
    if let Err(e) = tokio::fs::create_dir_all(&target).await {
        hub_events::migrate_sessions_dir_failed(&target, &e);
        return report;
    }
    if let Ok(mut rd) = tokio::fs::read_dir(&legacy_sessions).await {
        while let Ok(Some(entry)) = rd.next_entry().await {
            let dir = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(meta) = tokio::fs::symlink_metadata(&dir).await else {
                continue;
            };
            if meta.file_type().is_symlink() {
                // Left by an earlier claim of a live session; gone once its shim is.
                let stale = !matches!(wasit_shim::probe(&dir).await, Ok(ShimState::Running));
                if stale
                    && tokio::fs::read_link(&dir)
                        .await
                        .is_ok_and(|t| t.starts_with(&target))
                {
                    let _ = tokio::fs::remove_file(&dir).await;
                } else {
                    report.left.push(name);
                }
                continue;
            }
            if !meta.is_dir() {
                continue;
            }
            if let Some(live) = claimable(&dir).await {
                let to = target.join(&name);
                match tokio::fs::rename(&dir, &to).await {
                    Ok(()) => {
                        // A live shim of the earlier build reopens its journal by path:
                        // keep that path working until it exits.
                        #[cfg(unix)]
                        if live {
                            if let Err(e) = tokio::fs::symlink(&to, &dir).await {
                                hub_events::migrate_session_link_failed(&name, &e);
                            }
                            link_runtime(layout, &name, &to).await;
                        }
                        #[cfg(not(unix))]
                        let _ = live;
                        report.claimed.push(name)
                    }
                    // Another machine claimed it first, or it cannot move: leave it.
                    Err(e) => {
                        hub_events::migrate_session_claim_failed(&name, &e);
                        report.left.push(name);
                    }
                }
            } else {
                report.left.push(name);
            }
        }
    }
    if report.left.is_empty() {
        // Empty now (a concurrent writer would make this fail, which is fine).
        let _ = tokio::fs::remove_dir(&legacy_sessions).await;
    }
    // 3. Node journal and hub store, when this machine has none yet.
    for d in ["wasl", "store"] {
        let from = root.join(d);
        let to = layout.data.join(d);
        if from.is_dir() && !to.exists() {
            if let Err(e) = tokio::fs::rename(&from, &to).await {
                hub_events::migrate_move_failed(&from, &e);
            }
        }
    }
    let log = root.join("marsad-agent.log");
    if log.is_file() && !layout.log().exists() {
        let _ = tokio::fs::rename(&log, layout.log()).await;
    }
    // Stale legacy endpoint files never block anything, but are removed by their owner.
    if lock.is_some() {
        let _ = tokio::fs::remove_file(&legacy_socket).await;
        drop(lock);
        let _ = tokio::fs::remove_file(&legacy_lock).await;
    }
    report
}

async fn take_legacy_lock(path: &Path) -> Option<InstanceLock> {
    if !path.exists() {
        return None;
    }
    match InstanceLock::try_acquire(path).await {
        Ok(l) => Some(l),
        Err(LockError::Held(_)) => None,
        Err(e) => {
            hub_events::migrate_legacy_lock_failed(&e);
            None
        }
    }
}

/// The legacy lock once it is free and taken, waiting as long as the stopped daemon takes to
/// exit (see [`wait_free`]). `None` when it cannot be taken at all.
async fn wait_legacy_lock(path: &Path) -> Option<InstanceLock> {
    loop {
        if let Err(e) = wait_free(path).await {
            hub_events::migrate_legacy_lock_failed(&e);
            return None;
        }
        match InstanceLock::try_acquire(path).await {
            Ok(l) => return Some(l),
            // Another process took it between the two requests: wait for that one to go too.
            Err(LockError::Held(_)) => continue,
            Err(e) => {
                hub_events::migrate_legacy_lock_failed(&e);
                return None;
            }
        }
    }
}

/// Whether a legacy session directory belongs to this machine (see the module docs):
/// `Some(live)` when it does.
async fn claimable(dir: &Path) -> Option<bool> {
    match wasit_shim::probe(dir).await {
        Ok(ShimState::Exited(_)) => Some(false),
        Ok(ShimState::Running) => matches!(
            tokio::time::timeout(Duration::from_secs(3), ShimClient::connect(dir)).await,
            Ok(Ok(_))
        )
        .then_some(true),
        Ok(ShimState::Dead) => {
            let journal = dir.join(wasit_shim::JOURNAL_FILE);
            let recent = tokio::fs::metadata(&journal)
                .await
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| SystemTime::now().duration_since(t).ok())
                .is_some_and(|age| age < RECENT);
            (!recent).then_some(false)
        }
        Err(_) => None,
    }
}

/// A live shim of an earlier build keeps its lock and socket in its (moved) data directory:
/// point this machine's runtime directory for the session at them, so the runtime finds it
/// where it looks for every session (and the socket path stays short).
#[cfg(unix)]
async fn link_runtime(layout: &Layout, name: &str, data: &Path) {
    let run = layout.run.join("sessions").join(name);
    if let Err(e) = tokio::fs::create_dir_all(&run).await {
        hub_events::migrate_runtime_dir_failed(&name, &run, &e);
        return;
    }
    for f in [wasit_shim::LOCK_FILE, "ctl.sock"] {
        if let Err(e) = tokio::fs::symlink(data.join(f), run.join(f)).await {
            hub_events::migrate_runtime_link_failed(&name, f, &e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    /// A holder that releases the lock several seconds after the wait began, as a daemon that is
    /// slow to exit does. The wait returns only after that release, with no deadline in between.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn wait_free_waits_for_a_slow_exiting_holder() {
        let dir = std::env::temp_dir().join(format!("mrs-wait-free-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("marsad.sock.lock");
        let holder = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(&path)
            .unwrap();
        holder.lock().unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(4));
            holder.unlock().unwrap();
        });
        let began = Instant::now();
        wait_free(&path)
            .await
            .expect("the wait ends once the holder releases");
        assert!(
            began.elapsed() >= Duration::from_secs(3),
            "returned before the holder released: {:?}",
            began.elapsed()
        );
        // Free now: the lock can be taken.
        let taken = InstanceLock::try_acquire(&path).await;
        assert!(taken.is_ok(), "lock still held after the wait");
        drop(taken);
        release.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A sibling directory recorded with this host name is this machine's under an earlier key:
    /// its session moves here and its generation is ended.
    #[tokio::test]
    async fn sessions_of_an_earlier_key_on_this_host_are_adopted() {
        let t = std::env::temp_dir().join(format!("mrs-rehome-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&t);
        let root = t.join("home");
        let run = t.join("run");
        let layout = Layout::resolve_with_machine(&root, Some(run), "newkey".into()).unwrap();
        let old = root.join("machines/oldkey");
        let id = "abcdefgh2345";
        std::fs::create_dir_all(old.join("sessions").join(id)).unwrap();
        std::fs::write(
            old.join("node.json"),
            r#"{"key":"oldkey","hostname":"node-a","last_seen_ms":1}"#,
        )
        .unwrap();
        std::fs::write(
            old.join("sessions").join(id).join(wasit_shim::JOURNAL_FILE),
            "{\"seq\":1,\"t\":1,\"kind\":\"spawned\",\"data\":{}}\n",
        )
        .unwrap();
        let r = adopt_all(&layout, "node-a").await;
        assert_eq!(r.rehomed, vec![id.to_string()]);
        let journal = std::fs::read_to_string(
            layout
                .data
                .join("sessions")
                .join(id)
                .join(wasit_shim::JOURNAL_FILE),
        )
        .unwrap();
        assert!(journal.contains("machine changed"), "{journal}");
        // Another host's name: nothing moves.
        let other = adopt_all(&layout, "node-b").await;
        assert!(other.rehomed.is_empty());
        let _ = std::fs::remove_dir_all(&t);
    }

    /// No lock file: nothing to wait for.
    #[tokio::test]
    async fn wait_free_without_a_lock_file_returns_at_once() {
        let dir = std::env::temp_dir().join(format!("mrs-no-lock-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("absent.lock");
        assert!(wait_free(&path).await.is_ok());
        assert!(!path.exists(), "the wait must not create the lock file");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
