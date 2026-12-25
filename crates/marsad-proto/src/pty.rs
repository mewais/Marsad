//! `pty.*`: an interactive shell in a session's (or any) directory.
//!
//! A session has several terminals (tabs). `pty.start` without `new` returns the session's oldest
//! live terminal ([`PtyStarted::created`] is `false`) and starts one only when it has none; with
//! `new` it always starts another, up to `MAX_SESSION_TERMINALS` (8) per session. A terminal ends
//! when its shell exits, when it is closed (`pty.close`), when its session is deleted or when the
//! daemon stops. After the shell has exited the entry stays (scrollback and exit status readable,
//! replayable on `pty.output:<id>`) until it is closed, and it counts toward the cap until then.

use serde::{Deserialize, Serialize};

use crate::git::GitTarget;

/// Most terminals one session may hold (live and exited, until closed). A `new` start beyond it
/// is refused with the `limit_reached` error.
pub const MAX_SESSION_TERMINALS: usize = 8;

/// `pty.start`. `target` names the working directory like a git request. For a session target
/// without `new`, this is "open the session's terminal": its oldest live terminal is returned as
/// it is (`cols`, `rows` and `shell` then change nothing; send `pty.resize`), and one is started
/// only when it has none. With `new`, another terminal is always started (`limit_reached` beyond
/// `MAX_SESSION_TERMINALS`, 8). A directory target always starts a new terminal (the host allows a
/// bounded number of them; the refusal is the `limit_reached` error); `new` changes nothing there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PtyStartRequest {
    pub target: GitTarget,
    pub cols: u16,
    pub rows: u16,
    /// Shell to run (`None` = the user's shell: the `SHELL` of the host, else `/bin/sh`;
    /// `COMSPEC`, else `cmd.exe`, on Windows).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<String>,
    /// Start another terminal for the session even when it has one (a new tab), instead of
    /// returning its oldest live terminal.
    #[serde(default)]
    pub new: bool,
}

/// Result of `pty.start`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PtyStarted {
    pub pty: PtyInfo,
    /// `true` when this call started the shell, `false` when it returned the session's live
    /// terminal that already existed.
    pub created: bool,
}

/// One terminal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PtyInfo {
    pub id: String,
    pub cwd: String,
    /// The session the terminal was opened for, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    pub cols: u16,
    pub rows: u16,
    /// Bytes of output produced so far (the cursor of the latest output).
    pub offset: u64,
    /// The shell has exited. The entry stays readable until it is closed.
    pub exited: bool,
    /// The shell's exit status once it has exited, when the host could read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// When the terminal was started, in milliseconds since the Unix epoch. A session's terminals
    /// are listed oldest first by this (the tabs' order).
    pub created_at_ms: u64,
    /// The client installation that opened it: only that client sees and drives it.
    pub owner: wasit_control::ClientId,
}

/// Result of `pty.list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PtyList {
    pub ptys: Vec<PtyInfo>,
}

/// Names one terminal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PtyRef {
    pub id: String,
}

/// `pty.input`: keystrokes (UTF-8).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PtyInputRequest {
    pub id: String,
    pub data: String,
}

/// `pty.resize`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PtyResizeRequest {
    pub id: String,
    pub cols: u16,
    pub rows: u16,
}

/// Payload of `pty.output:<id>`. The cursor of each output event is the byte offset just after
/// it; `exited` has the cursor after the last output byte plus one. Resubscribing with the last
/// cursor replays from the bounded scrollback; if the cursor is older than the scrollback, the
/// first `output` starts later than asked (`offset` says where). A subscriber that attaches
/// after the shell exited reads the scrollback and then `exited`, and the stream ends; one whose
/// cursor is already past `exited` gets an empty stream that ends at once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PtyEvent {
    /// Raw terminal bytes, base64 (standard alphabet) starting at byte `offset`.
    Output { offset: u64, data: String },
    /// The shell exited (the last event of the stream).
    Exited {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<i32>,
    },
}
