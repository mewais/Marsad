//! Small helpers shared by the services.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use marsad_proto::MarsadError;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use wasit_control::RpcError;

pub fn params<T: DeserializeOwned>(v: Value) -> Result<T, RpcError> {
    serde_json::from_value(v).map_err(|e| MarsadError::invalid(e.to_string()).into_rpc())
}

/// Params of a method whose params are optional (`null` = default).
pub fn params_or_default<T: DeserializeOwned + Default>(v: Value) -> Result<T, RpcError> {
    if v.is_null() {
        Ok(T::default())
    } else {
        params(v)
    }
}

pub fn ok<T: Serialize>(v: T) -> Result<Value, RpcError> {
    serde_json::to_value(v).map_err(|e| RpcError::internal(format!("cannot encode result: {e}")))
}

/// A byte count for a person: `KB` below one MB, `MB` above, one decimal, rounded half up
/// (`3145728` is `3.0 MB`, `1500` is `1.5 KB`). Integer arithmetic, so the rounding is exact; a
/// value that rounds up to `1024.0 KB` is shown in `MB` rather than as `1024.0 KB`.
pub fn human_bytes(n: u64) -> String {
    let n = u128::from(n);
    // Tenths of a KB, rounded half up.
    let kb_tenths = (n * 10 + 512) / 1024;
    if kb_tenths < 1024 * 10 {
        return format!("{}.{} KB", kb_tenths / 10, kb_tenths % 10);
    }
    let mb_tenths = (n * 10 + 512 * 1024) / (1024 * 1024);
    format!("{}.{} MB", mb_tenths / 10, mb_tenths % 10)
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The user's home directory.
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
}

/// Expand a leading `~` / `~/`.
pub fn expand_tilde(path: &str) -> Result<PathBuf, MarsadError> {
    if path == "~" || path.starts_with("~/") || path.starts_with("~\\") {
        let home = home_dir().ok_or_else(|| MarsadError::invalid("no home directory is known"))?;
        return Ok(if path.len() > 2 {
            home.join(&path[2..])
        } else {
            home
        });
    }
    Ok(PathBuf::from(path))
}

/// Output of a finished command.
#[derive(Debug, Clone)]
pub struct Output {
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

impl Output {
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }
    pub fn stdout_str(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

/// The most stderr kept from a command (the rest is read and discarded).
const STDERR_CAP: usize = 64 * 1024;

/// Read `r` to its end, keeping the first `cap` bytes. Reading continues past the cap: a child
/// whose pipe is no longer read blocks on it, so a chatty child must never be cut off here. A
/// read error ends the stream (what was read so far is kept).
async fn read_capped<R: tokio::io::AsyncRead + Unpin>(r: &mut R, cap: usize) -> Vec<u8> {
    use tokio::io::AsyncReadExt;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        match r.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let room = cap.saturating_sub(buf.len());
                buf.extend_from_slice(&chunk[..n.min(room)]);
            }
        }
    }
    buf
}

/// Run a command to completion under a deadline (killed on timeout), optionally feeding
/// `stdin` from a file. stdout is bounded by `max_stdout` (excess is discarded, the process
/// still runs to completion).
pub async fn run(
    argv: &[String],
    cwd: Option<&std::path::Path>,
    env: &[(String, String)],
    stdin_file: Option<&std::path::Path>,
    deadline: Duration,
    max_stdout: usize,
) -> Result<Output, MarsadError> {
    let (prog, args) = argv
        .split_first()
        .ok_or_else(|| MarsadError::invalid("empty command"))?;
    let mut cmd = wasit_process::command(prog);
    cmd.args(args)
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(d) = cwd {
        cmd.current_dir(d);
    }
    let stdin_src = match stdin_file {
        Some(p) => Some(
            tokio::fs::File::open(p)
                .await
                .map_err(|e| MarsadError::io(format!("{}: {e}", p.display())))?,
        ),
        None => None,
    };
    cmd.stdin(if stdin_src.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            MarsadError::ToolMissing { tool: prog.clone() }
        } else {
            MarsadError::io(format!("{prog}: {e}"))
        }
    })?;
    let stdin = child.stdin.take();
    let mut out = child.stdout.take();
    let mut err = child.stderr.take();
    let work = async move {
        let feed = async {
            if let (Some(mut src), Some(mut dst)) = (stdin_src, stdin) {
                // A peer that exits early closes the pipe; its exit status tells why.
                let _ = tokio::io::copy(&mut src, &mut dst).await;
                drop(dst);
            }
        };
        let read_out = async {
            match out.as_mut() {
                Some(o) => read_capped(o, max_stdout).await,
                None => Vec::new(),
            }
        };
        let read_err = async {
            // stderr is diagnostics: it is kept up to the cap, but drained to the end either way
            // (a child that stops reading its stderr blocks on a full pipe).
            let buf = match err.as_mut() {
                Some(e) => read_capped(e, STDERR_CAP).await,
                None => Vec::new(),
            };
            // UTF-16LE from Windows tools such as wsl.exe reads as text too.
            wasit_process::decode_console_output(&buf)
        };
        let ((), stdout, stderr) = tokio::join!(feed, read_out, read_err);
        let status = child.wait().await;
        (status, stdout, stderr)
    };
    match tokio::time::timeout(deadline, work).await {
        Err(_) => Err(MarsadError::Timeout {
            what: format!("`{}` did not finish within {deadline:?}", argv.join(" ")),
        }),
        Ok((status, stdout, stderr)) => {
            let status = status.map_err(|e| MarsadError::io(format!("{prog}: {e}")))?;
            Ok(Output {
                code: status.code(),
                stdout,
                stderr,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn human_bytes_shows_kb_below_a_mb_and_mb_above_with_one_decimal() {
        let cases = [
            (0, "0.0 KB"),
            (1, "0.0 KB"),
            (512, "0.5 KB"),
            (1024, "1.0 KB"),
            (1500, "1.5 KB"),
            // 1023.96 KB rounds to 1024.0 KB: shown as MB, not as "1024.0 KB".
            (1024 * 1024 - 40, "1.0 MB"),
            (1024 * 1024 - 1, "1.0 MB"),
            (1024 * 1024, "1.0 MB"),
            (3_145_728, "3.0 MB"),
            (9_437_184, "9.0 MB"),
            (1_572_864, "1.5 MB"),
            (u64::MAX, "17592186044416.0 MB"),
        ];
        for (n, want) in cases {
            assert_eq!(human_bytes(n), want, "for {n} bytes");
        }
    }

    /// A child that writes far more than the stderr cap before its stdout line: it only finishes
    /// if stderr keeps being drained past the cap.
    #[tokio::test]
    async fn a_chatty_stderr_past_the_cap_does_not_block_the_child() {
        let argv: Vec<String> = ["sh", "-c", "head -c 1048576 /dev/zero >&2; echo done"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let out = run(&argv, None, &[], None, Duration::from_secs(60), 1024)
            .await
            .expect("the child ran to completion");
        assert!(out.success(), "exit {:?}", out.code);
        assert_eq!(out.stdout_str().trim(), "done");
        // The cap still holds: what is kept is at most the cap, the rest is discarded.
        assert!(
            out.stderr.len() <= 64 * 1024,
            "stderr kept {} bytes",
            out.stderr.len()
        );
    }
}
