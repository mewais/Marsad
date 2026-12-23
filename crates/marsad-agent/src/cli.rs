//! Where the daemon of this machine lives, for Marsad's own commands (`boot`, `hold-sessions`,
//! `diagnostics export`).
//!
//! The daemon's commands (`serve`, `bridge`, `stop`, `identity`, …) and their flags are the
//! Wasl daemon core's (`wasl_daemon`). Marsad's commands that reach the daemon take the core's
//! location flags with the same meaning, so they find the daemon those flags start:
//!
//! ```text
//! --root <dir>      the data root (default `wasl_daemon::default_root()`, `~/.wasl`)
//! --run-dir <dir>   the machine-local runtime directory
//! --socket <path>   the daemon's endpoint
//! --host-id <id>    the daemon's host id (default: this machine's host name)
//! ```

use std::path::PathBuf;

use wasit_control::Endpoint;
use wasl_daemon::Layout;

/// The location flags (see the module docs), resolved.
#[derive(Debug, Clone)]
pub struct Location {
    pub host_id: Option<String>,
    layout: Layout,
}

impl Location {
    /// Parses `args`, which must all be location flags; an unknown one is an error. Creates the
    /// runtime directory (as the daemon does).
    pub fn parse(args: &[String]) -> Result<Location, String> {
        let (mut root, mut run_dir, mut socket, mut host_id) = (None, None, None, None);
        let mut it = args.iter();
        while let Some(flag) = it.next() {
            let mut val = || it.next().cloned().ok_or(format!("{flag} needs a value"));
            match flag.as_str() {
                "--root" => root = Some(PathBuf::from(val()?)),
                "--run-dir" => run_dir = Some(PathBuf::from(val()?)),
                "--socket" => socket = Some(PathBuf::from(val()?)),
                "--host-id" => host_id = Some(val()?),
                other => return Err(format!("unknown option {other}")),
            }
        }
        let root = root.unwrap_or_else(wasl_daemon::default_root);
        let layout = Layout::resolve(root, run_dir)
            .map_err(|e| format!("cannot prepare the runtime directory: {e}"))?
            .with_socket(socket);
        Ok(Location { host_id, layout })
    }

    pub fn layout(&self) -> &Layout {
        &self.layout
    }

    /// The daemon's endpoint path (`--socket`, else the layout's).
    pub fn socket_path(&self) -> PathBuf {
        self.layout.socket()
    }

    pub fn endpoint(&self) -> Endpoint {
        wasit_control::local_endpoint(&self.socket_path())
    }

    /// `--host-id`, else this machine's default host id.
    pub fn host_id(&self) -> String {
        self.host_id.clone().unwrap_or_else(default_host_id)
    }
}

/// This machine's default host id (the daemon core's default too).
pub fn default_host_id() -> String {
    wasit_runtime::machine::host_name()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn parses_the_location_flags_and_refuses_others() {
        let t = std::env::temp_dir().join(format!("marsad-cli-{}", std::process::id()));
        let root = t.join("root").display().to_string();
        let run = t.join("run").display().to_string();
        let l =
            Location::parse(&s(&["--root", &root, "--run-dir", &run, "--host-id", "h"])).unwrap();
        assert_eq!(l.socket_path(), t.join("run").join("daemon.sock"));
        assert!(l.layout().data.starts_with(t.join("root").join("machines")));
        assert_eq!(l.host_id(), "h");
        assert!(Location::parse(&s(&["--hub"])).is_err());
        assert!(Location::parse(&s(&["--data", "/x"])).is_err());
        let _ = std::fs::remove_dir_all(&t);
    }
}
