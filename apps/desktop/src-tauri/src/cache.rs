//! The on-disk transcript cache (design D9): the last loaded window of each session's main
//! and earlier transcript, so a session opens at once and only what changed is fetched.
//!
//! Layout under the transcripts root: one directory per (host, session), named by the first 32
//! hex digits of `sha256(host NUL session)`. In it `meta.json` describes the window (its
//! segments with their first/last cursors, counts and sizes, the log epoch, the LRU stamp) and
//! `main-<first cursor>.ndjson` / `earlier-<first cursor>.ndjson` hold the raw wire
//! `SessionEvent` lines, oldest first. Main scope only: no subagent scopes, no blobs.
//!
//! Invariants:
//! * the segments of one part are one window with no hole: a write extends it only at the
//!   edge it names (its anchor), and a wrong anchor is refused, so the caller replaces;
//! * a segment is written to a temp file and renamed, `meta.json` last; a crash leaves the old
//!   window or the new one plus orphan files, which the next commit deletes;
//! * a torn or unparseable file (or a segment that disagrees with meta) drops the whole session;
//! * bounds: per session the newest events within `Limits`, oldest segments dropped first; across
//!   sessions the least recently used session goes first when the total is over the cap.
//!
//! No fsync: the cache is disposable and a torn write is detected, never trusted.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

use crate::bridge::BridgeError;

/// Format version in `meta.json`; any other value drops the session.
pub const FORMAT: u64 = 1;
/// What `open` returns at most: the newest events within both bounds.
const OPEN_EVENTS: usize = 500;
const OPEN_BYTES: u64 = 1 << 20;
/// What a `page` request may ask for at most (larger asks are clamped).
const PAGE_EVENTS: usize = 4000;
const PAGE_BYTES: u64 = 16 << 20;
const META: &str = "meta.json";

/// Size bounds of one part of a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Bounds {
    pub events: usize,
    pub bytes: u64,
}

/// The cache's bounds; `Default` is the design's (D9), tests pass small ones.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub main: Bounds,
    pub earlier: Bounds,
    pub total_bytes: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            main: Bounds {
                events: 4000,
                bytes: 16 << 20,
            },
            earlier: Bounds {
                events: 2000,
                bytes: 8 << 20,
            },
            total_bytes: 512 << 20,
        }
    }
}

/// Which window of a session: the main transcript or the earlier history loaded behind it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Part {
    Main,
    Earlier,
}

impl Part {
    fn prefix(self) -> &'static str {
        match self {
            Part::Main => "main",
            Part::Earlier => "earlier",
        }
    }

    fn bounds(self, limits: &Limits) -> Bounds {
        match self {
            Part::Main => limits.main,
            Part::Earlier => limits.earlier,
        }
    }
}

/// How a `put` joins its events to the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Replace,
    Prepend,
    Append,
}

/// One segment file of a part: the cursors of its first and last event, its event count and
/// its size on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Segment {
    first: u64,
    last: u64,
    count: u64,
    bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PartMeta {
    segments: Vec<Segment>,
    /// The host has events older than this window's oldest (as the webview last reported).
    host_has_more: bool,
}

impl PartMeta {
    fn count(&self) -> u64 {
        self.segments.iter().map(|s| s.count).sum()
    }

    fn bytes(&self) -> u64 {
        self.segments.iter().map(|s| s.bytes).sum()
    }
}

/// `meta.json`. `flags` is reserved for per-session flags; nothing writes it yet.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Meta {
    v: u64,
    host: String,
    session: String,
    epoch: String,
    #[serde(default)]
    flags: Map<String, Value>,
    #[serde(default)]
    main: PartMeta,
    #[serde(default)]
    earlier: PartMeta,
    used_at: u64,
}

impl Meta {
    fn new(host: &str, session: &str, epoch: &str) -> Meta {
        Meta {
            v: FORMAT,
            host: host.into(),
            session: session.into(),
            epoch: epoch.into(),
            flags: Map::new(),
            main: PartMeta::default(),
            earlier: PartMeta::default(),
            used_at: stamp(),
        }
    }

    fn part(&self, part: Part) -> &PartMeta {
        match part {
            Part::Main => &self.main,
            Part::Earlier => &self.earlier,
        }
    }

    fn part_mut(&mut self, part: Part) -> &mut PartMeta {
        match part {
            Part::Main => &mut self.main,
            Part::Earlier => &mut self.earlier,
        }
    }

    fn bytes(&self) -> u64 {
        self.main.bytes() + self.earlier.bytes()
    }
}

/// One cached event: its cursor, its parsed value and its size on disk (with the newline).
struct Line {
    cursor: u64,
    value: Value,
    size: u64,
}

/// What `open` returns: the newest cached main events (oldest first), and the earlier part's
/// summary. An unknown session is the empty value (`epoch` none).
#[derive(Debug, Default, Serialize)]
pub struct Opened {
    pub epoch: Option<String>,
    pub events: Vec<Value>,
    pub has_more_local: bool,
    pub host_has_more: bool,
    pub earlier: Earlier,
}

#[derive(Debug, Default, Serialize)]
pub struct Earlier {
    pub count: u64,
    pub host_has_more: bool,
}

/// What `page` returns: events older than `before` (oldest first) and whether more cached
/// events of the part lie older than these.
#[derive(Debug, Default, Serialize)]
pub struct Page {
    pub events: Vec<Value>,
    pub has_more_local: bool,
    pub host_has_more: bool,
}

/// A `put`: the events of one part and how they join the window.
#[derive(Debug)]
pub struct Put {
    pub epoch: String,
    pub part: Part,
    pub mode: Mode,
    pub anchor: Option<u64>,
    pub events: Vec<Value>,
    pub host_has_more: bool,
}

/// What `put` did. A refusal is an answer, not an error: the caller replaces the window.
#[derive(Debug, Serialize)]
pub struct Stored {
    pub stored: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

impl Stored {
    fn done() -> Stored {
        Stored {
            stored: true,
            reason: None,
        }
    }

    fn refused(reason: &'static str) -> Stored {
        Stored {
            stored: false,
            reason: Some(reason),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Stats {
    pub sessions: u64,
    pub bytes: u64,
    pub limit_bytes: u64,
}

/// The transcript cache under one root directory (the `transcripts` directory).
pub struct Store {
    root: PathBuf,
    limits: Limits,
    /// Serializes every operation: the cache is small and its writes are short.
    guard: Mutex<()>,
}

impl Store {
    pub fn new(root: PathBuf, limits: Limits) -> Store {
        Store {
            root,
            limits,
            guard: Mutex::new(()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, ()> {
        self.guard.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn session_dir(&self, host: &str, session: &str) -> PathBuf {
        self.root.join(session_key(host, session))
    }

    pub fn open(&self, host: &str, session: &str) -> io::Result<Opened> {
        let _g = self.lock();
        let dir = self.session_dir(host, session);
        or_drop(&dir, Opened::default, self.open_in(&dir, host, session))
    }

    fn open_in(&self, dir: &Path, host: &str, session: &str) -> io::Result<Opened> {
        let Some(mut meta) = load(dir, host, session)? else {
            return Ok(Opened::default());
        };
        let (events, has_more_local) = newest(
            dir,
            Part::Main,
            &meta.main.segments,
            None,
            OPEN_EVENTS,
            OPEN_BYTES,
        )?;
        let opened = Opened {
            epoch: Some(meta.epoch.clone()),
            events,
            has_more_local,
            host_has_more: meta.main.host_has_more,
            earlier: Earlier {
                count: meta.earlier.count(),
                host_has_more: meta.earlier.host_has_more,
            },
        };
        meta.used_at = stamp();
        commit(dir, &meta)?;
        Ok(opened)
    }

    /// The events of `part` older than `before` (no bound: the newest), at most `max_events`
    /// and `max_bytes` (the newest event always goes, however large).
    pub fn page(
        &self,
        host: &str,
        session: &str,
        part: Part,
        before: Option<u64>,
        max_events: usize,
        max_bytes: u64,
    ) -> io::Result<Page> {
        let _g = self.lock();
        let dir = self.session_dir(host, session);
        let max_events = max_events.clamp(1, PAGE_EVENTS);
        let max_bytes = max_bytes.clamp(1, PAGE_BYTES);
        let result = self.page_in(&dir, host, session, part, before, max_events, max_bytes);
        or_drop(&dir, Page::default, result)
    }

    #[allow(clippy::too_many_arguments)]
    fn page_in(
        &self,
        dir: &Path,
        host: &str,
        session: &str,
        part: Part,
        before: Option<u64>,
        max_events: usize,
        max_bytes: u64,
    ) -> io::Result<Page> {
        let Some(mut meta) = load(dir, host, session)? else {
            return Ok(Page::default());
        };
        let p = meta.part(part);
        let (events, has_more_local) =
            newest(dir, part, &p.segments, before, max_events, max_bytes)?;
        let host_has_more = p.host_has_more;
        meta.used_at = stamp();
        commit(dir, &meta)?;
        Ok(Page {
            events,
            has_more_local,
            host_has_more,
        })
    }

    /// Joins `put.events` to `part` as the mode says, if the anchor is the window's edge.
    pub fn put(&self, host: &str, session: &str, put: Put) -> io::Result<Stored> {
        let _g = self.lock();
        let dir = self.session_dir(host, session);
        let lines = encode(&put.events)?;

        let mut meta = match load(&dir, host, session)? {
            Some(m) => m,
            None => Meta::new(host, session, &put.epoch),
        };
        if meta.epoch != put.epoch {
            // A different log epoch means the host's log was reset: nothing cached survives,
            // so only a replace (which starts the window over) may write.
            if put.mode != Mode::Replace {
                return Ok(Stored::refused("epoch"));
            }
            meta = Meta::new(host, session, &put.epoch);
        }

        let edge = match put.mode {
            Mode::Replace => None,
            Mode::Prepend => meta.part(put.part).segments.first().map(|s| s.first),
            Mode::Append => meta.part(put.part).segments.last().map(|s| s.last),
        };
        if put.mode != Mode::Replace && edge != put.anchor {
            return Ok(Stored::refused("anchor"));
        }
        if let (Mode::Prepend, Some(anchor), Some(last)) = (put.mode, put.anchor, lines.last()) {
            if last.cursor >= anchor {
                return Ok(Stored::refused("order"));
            }
        }
        if let (Mode::Append, Some(anchor), Some(first)) = (put.mode, put.anchor, lines.first()) {
            if first.cursor <= anchor {
                return Ok(Stored::refused("order"));
            }
        }

        let batch = fit(lines, put.part.bounds(&self.limits));
        if batch.is_empty() && put.mode != Mode::Replace {
            return Ok(Stored::done());
        }
        private_dir(&dir)?;
        let new_seg = match (batch.first(), batch.last()) {
            (Some(first), Some(last)) => {
                let seg = Segment {
                    first: first.cursor,
                    last: last.cursor,
                    count: batch.len() as u64,
                    bytes: batch.iter().map(|l| l.size).sum(),
                };
                write_atomic(
                    &dir.join(segment_name(put.part, seg.first)),
                    &join_lines(&batch)?,
                )?;
                Some(seg)
            }
            _ => None,
        };

        let bounds = put.part.bounds(&self.limits);
        let p = meta.part_mut(put.part);
        let was_empty = p.segments.is_empty();
        let mut segs = match put.mode {
            Mode::Replace => Vec::new(),
            _ => std::mem::take(&mut p.segments),
        };
        if let Some(seg) = &new_seg {
            match put.mode {
                Mode::Prepend => segs.insert(0, seg.clone()),
                _ => segs.push(seg.clone()),
            }
        }
        // The batch already fits on its own, so this stops at one segment at the latest.
        while segs.len() > 1
            && (segs.iter().map(|s| s.count).sum::<u64>() > bounds.events as u64
                || segs.iter().map(|s| s.bytes).sum::<u64>() > bounds.bytes)
        {
            segs.remove(0);
        }
        let new_kept = new_seg.as_ref().is_some_and(|s| segs.contains(s));
        p.host_has_more = match put.mode {
            Mode::Replace => put.host_has_more,
            // Prepending keeps the old older edge unless the new events are the edge.
            Mode::Prepend if !new_kept => p.host_has_more,
            Mode::Prepend => put.host_has_more,
            // Appending does not move the older edge.
            Mode::Append if !was_empty => p.host_has_more,
            Mode::Append => put.host_has_more,
        };
        p.segments = segs;
        meta.used_at = stamp();
        commit(&dir, &meta)?;
        self.enforce_total(&dir)?;
        Ok(Stored::done())
    }

    /// Drops the sessions matching `host` and/or `session` (none given: every session).
    /// Returns how many session directories were removed.
    pub fn drop_sessions(&self, host: Option<&str>, session: Option<&str>) -> io::Result<u64> {
        let _g = self.lock();
        if let (Some(h), Some(s)) = (host, session) {
            return Ok(u64::from(remove_session(&self.session_dir(h, s))?));
        }
        let mut removed = 0;
        for dir in self.session_dirs()? {
            let matches = match meta_or_none(&dir)? {
                Some(m) => {
                    host.is_none_or(|h| h == m.host) && session.is_none_or(|s| s == m.session)
                }
                None => true,
            };
            if matches && remove_session(&dir)? {
                removed += 1;
            }
        }
        Ok(removed)
    }

    pub fn stats(&self) -> io::Result<Stats> {
        let _g = self.lock();
        let all = self.scan()?;
        Ok(Stats {
            sessions: all.len() as u64,
            bytes: all.iter().map(|s| s.bytes).sum(),
            limit_bytes: self.limits.total_bytes,
        })
    }

    /// Removes least recently used sessions (never `keep`) until the total is within the cap.
    fn enforce_total(&self, keep: &Path) -> io::Result<()> {
        let mut all = self.scan()?;
        let mut total: u64 = all.iter().map(|s| s.bytes).sum();
        all.sort_by_key(|s| s.used_at);
        for s in all {
            if total <= self.limits.total_bytes {
                break;
            }
            if s.dir == keep {
                continue;
            }
            remove_session(&s.dir)?;
            total -= s.bytes;
        }
        Ok(())
    }

    /// Every session with a readable meta; a session whose meta is missing or torn is removed.
    fn scan(&self) -> io::Result<Vec<Scanned>> {
        let mut out = Vec::new();
        for dir in self.session_dirs()? {
            match meta_or_none(&dir)? {
                Some(m) => out.push(Scanned {
                    bytes: m.bytes(),
                    used_at: m.used_at,
                    dir,
                }),
                None => {
                    remove_session(&dir)?;
                }
            }
        }
        Ok(out)
    }

    fn session_dirs(&self) -> io::Result<Vec<PathBuf>> {
        let entries = match fs::read_dir(&self.root) {
            Ok(rd) => rd,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut out = Vec::new();
        for entry in entries {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                out.push(entry.path());
            }
        }
        Ok(out)
    }
}

struct Scanned {
    dir: PathBuf,
    used_at: u64,
    bytes: u64,
}

/// The directory name of a session: the first 32 hex digits of `sha256(host NUL session)`.
pub fn session_key(host: &str, session: &str) -> String {
    let mut h = Sha256::new();
    h.update(host.as_bytes());
    h.update([0u8]);
    h.update(session.as_bytes());
    let hex: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    hex[..32].to_string()
}

fn torn(what: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, what)
}

/// A file that is missing or inconsistent (the session's cache is untrustworthy).
fn is_torn(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        io::ErrorKind::InvalidData | io::ErrorKind::NotFound
    )
}

/// Runs a session operation; a torn session is removed and answered as empty.
fn or_drop<T>(dir: &Path, empty: impl FnOnce() -> T, result: io::Result<T>) -> io::Result<T> {
    match result {
        Err(e) if is_torn(&e) => {
            remove_session(dir)?;
            Ok(empty())
        }
        other => other,
    }
}

/// The session's meta; a missing or unusable one reads as `None` (the caller decides what to do
/// with the directory). Only real I/O failures are errors.
fn meta_or_none(dir: &Path) -> io::Result<Option<Meta>> {
    let bytes = match fs::read(dir.join(META)) {
        Ok(b) => b,
        Err(e) if is_torn(&e) => return Ok(None),
        Err(e) => return Err(e),
    };
    match serde_json::from_slice::<Meta>(&bytes) {
        Ok(m) if m.v == FORMAT => Ok(Some(m)),
        _ => Ok(None),
    }
}

/// The meta of this session, sweeping away what is not its own. A session of another identity
/// (a hash collision), a torn meta or no meta at all is removed and reads as `None`.
fn load(dir: &Path, host: &str, session: &str) -> io::Result<Option<Meta>> {
    match meta_or_none(dir)? {
        Some(m) if m.host == host && m.session == session => Ok(Some(m)),
        _ => {
            remove_session(dir)?;
            Ok(None)
        }
    }
}

/// Removes a session directory; whether it existed.
fn remove_session(dir: &Path) -> io::Result<bool> {
    match fs::remove_dir_all(dir) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// Writes `meta.json`, then deletes every segment file the new meta does not reference.
fn commit(dir: &Path, meta: &Meta) -> io::Result<()> {
    write_atomic(
        &dir.join(META),
        &serde_json::to_vec(meta).map_err(invalid_data)?,
    )?;
    sweep_orphans(dir, meta)
}

fn sweep_orphans(dir: &Path, meta: &Meta) -> io::Result<()> {
    let referenced: HashSet<String> = [(Part::Main, &meta.main), (Part::Earlier, &meta.earlier)]
        .iter()
        .flat_map(|(part, p)| p.segments.iter().map(|s| segment_name(*part, s.first)))
        .collect();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let segment = (name.starts_with("main-") || name.starts_with("earlier-"))
            && name.ends_with(".ndjson");
        if name.ends_with(".tmp") || (segment && !referenced.contains(&name)) {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

fn segment_name(part: Part, first: u64) -> String {
    format!("{}-{first:020}.ndjson", part.prefix())
}

fn invalid_data(e: serde_json::Error) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, e)
}

fn invalid_input(msg: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}

/// Writes `bytes` to `path` through a temp file and a rename (on the same directory).
fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    // Created fresh so the private mode applies even to a temp file a crash left behind.
    let _ = fs::remove_file(&tmp);
    {
        let mut file = private_file(&tmp)?;
        file.write_all(bytes)?;
    }
    fs::rename(&tmp, path)
}

fn private_file(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

/// Creates a directory (and its parents) readable only by the user.
fn private_dir(path: &Path) -> io::Result<()> {
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Reads one segment, checking it against its meta entry: any mismatch is a torn file.
fn read_segment(dir: &Path, part: Part, seg: &Segment) -> io::Result<Vec<Line>> {
    let bytes = fs::read(dir.join(segment_name(part, seg.first)))?;
    if bytes.len() as u64 != seg.bytes {
        return Err(torn("segment size differs from meta"));
    }
    let mut lines = Vec::with_capacity(seg.count as usize);
    for raw in bytes.split(|b| *b == b'\n').filter(|l| !l.is_empty()) {
        let value: Value =
            serde_json::from_slice(raw).map_err(|_| torn("unparseable segment line"))?;
        let cursor = value
            .get("cursor")
            .and_then(Value::as_u64)
            .ok_or_else(|| torn("segment line without a cursor"))?;
        lines.push(Line {
            cursor,
            value,
            size: raw.len() as u64 + 1,
        });
    }
    let shape_ok = lines.len() as u64 == seg.count
        && lines.first().map(|l| l.cursor) == Some(seg.first)
        && lines.last().map(|l| l.cursor) == Some(seg.last);
    if !shape_ok {
        return Err(torn("segment contents differ from meta"));
    }
    Ok(lines)
}

/// The newest events of a part (those older than `before` when given), oldest first, within
/// `max_events` and `max_bytes`; the flag says whether older cached events remain.
fn newest(
    dir: &Path,
    part: Part,
    segs: &[Segment],
    before: Option<u64>,
    max_events: usize,
    max_bytes: u64,
) -> io::Result<(Vec<Value>, bool)> {
    let mut out: Vec<Value> = Vec::new();
    let mut bytes = 0u64;
    for seg in segs.iter().rev() {
        if before.is_some_and(|b| seg.first >= b) {
            continue;
        }
        for line in read_segment(dir, part, seg)?.into_iter().rev() {
            if before.is_some_and(|b| line.cursor >= b) {
                continue;
            }
            if out.len() >= max_events || (!out.is_empty() && bytes + line.size > max_bytes) {
                out.reverse();
                return Ok((out, true));
            }
            bytes += line.size;
            out.push(line.value);
        }
    }
    out.reverse();
    Ok((out, false))
}

/// The events as lines, checking that each has a cursor and that the cursors ascend.
fn encode(events: &[Value]) -> io::Result<Vec<Line>> {
    let mut out: Vec<Line> = Vec::with_capacity(events.len());
    for ev in events {
        let cursor = ev
            .get("cursor")
            .and_then(Value::as_u64)
            .ok_or_else(|| invalid_input("every event needs a numeric cursor"))?;
        if out.last().is_some_and(|l| l.cursor >= cursor) {
            return Err(invalid_input("events must ascend by cursor"));
        }
        let size = serde_json::to_vec(ev).map_err(invalid_data)?.len() as u64 + 1;
        out.push(Line {
            cursor,
            value: ev.clone(),
            size,
        });
    }
    Ok(out)
}

/// Drops the oldest lines until the batch fits the bounds on its own: the window keeps the
/// newest end of what it is given.
fn fit(mut lines: Vec<Line>, b: Bounds) -> Vec<Line> {
    let mut bytes: u64 = lines.iter().map(|l| l.size).sum();
    let mut skip = 0;
    while skip < lines.len() && (lines.len() - skip > b.events || bytes > b.bytes) {
        bytes -= lines[skip].size;
        skip += 1;
    }
    lines.split_off(skip)
}

fn join_lines(lines: &[Line]) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    for l in lines {
        out.extend(serde_json::to_vec(&l.value).map_err(invalid_data)?);
        out.push(b'\n');
    }
    Ok(out)
}

/// A strictly increasing stamp for LRU ordering, in nanoseconds since the Unix epoch.
fn stamp() -> u64 {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let prev = LAST
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |last| {
            Some(now.max(last + 1))
        })
        .unwrap_or(0);
    now.max(prev + 1)
}

/// The managed handle: `None` when the app has no cache directory (the methods then refuse).
pub struct Cache(Option<Arc<Store>>);

impl Cache {
    pub fn new(root: Option<PathBuf>) -> Cache {
        Cache(root.map(|r| Arc::new(Store::new(r, Limits::default()))))
    }
}

/// The transcripts root: `$MARSAD_CACHE_DIR` (for development and tests) else the app's cache
/// directory, plus `transcripts`.
pub fn transcripts_root(app_cache_dir: Option<PathBuf>) -> Option<PathBuf> {
    let base = std::env::var_os("MARSAD_CACHE_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or(app_cache_dir)?;
    Some(base.join("transcripts"))
}

#[derive(Deserialize)]
struct KeyArgs {
    host: String,
    session: String,
}

#[derive(Deserialize)]
struct PageArgs {
    host: String,
    session: String,
    part: Part,
    before: Option<u64>,
    limit: Option<usize>,
    max_bytes: Option<u64>,
}

#[derive(Deserialize)]
struct PutArgs {
    host: String,
    session: String,
    epoch: String,
    part: Part,
    mode: Mode,
    anchor: Option<u64>,
    events: Vec<Value>,
    host_has_more: bool,
}

#[derive(Deserialize, Default)]
struct DropArgs {
    host: Option<String>,
    session: Option<String>,
}

/// Answers `desktop.cache.<method>` (`open`, `page`, `put`, `drop`, `stats`). The file work runs
/// on a blocking thread, never on the UI thread.
pub async fn call(app: &AppHandle, method: &str, p: Value) -> Result<Value, BridgeError> {
    let Some(store) = app.try_state::<Cache>().and_then(|c| c.0.clone()) else {
        return Err(BridgeError::new(
            "unavailable",
            "the transcript cache has no directory",
        ));
    };
    match method {
        "open" => {
            let a: KeyArgs = args(p)?;
            check_key(&a.host, &a.session)?;
            run(store, move |s| s.open(&a.host, &a.session)).await
        }
        "page" => {
            let a: PageArgs = args(p)?;
            check_key(&a.host, &a.session)?;
            let limit = a.limit.unwrap_or(OPEN_EVENTS);
            let max_bytes = a.max_bytes.unwrap_or(OPEN_BYTES);
            run(store, move |s| {
                s.page(&a.host, &a.session, a.part, a.before, limit, max_bytes)
            })
            .await
        }
        "put" => {
            let a: PutArgs = args(p)?;
            check_key(&a.host, &a.session)?;
            if a.epoch.is_empty() {
                return Err(BridgeError::new("invalid_params", "the epoch is empty"));
            }
            let put = Put {
                epoch: a.epoch,
                part: a.part,
                mode: a.mode,
                anchor: a.anchor,
                events: a.events,
                host_has_more: a.host_has_more,
            };
            run(store, move |s| s.put(&a.host, &a.session, put)).await
        }
        "drop" => {
            let a: DropArgs = if p.is_null() {
                DropArgs::default()
            } else {
                args(p)?
            };
            let (host, session) = (
                a.host.filter(|s| !s.is_empty()),
                a.session.filter(|s| !s.is_empty()),
            );
            run(store, move |s| {
                s.drop_sessions(host.as_deref(), session.as_deref())
                    .map(|dropped| json!({ "dropped": dropped }))
            })
            .await
        }
        "stats" => run(store, |s| s.stats()).await,
        other => Err(BridgeError::new(
            "method_not_found",
            format!("unknown method `desktop.cache.{other}`"),
        )),
    }
}

fn args<T: DeserializeOwned>(p: Value) -> Result<T, BridgeError> {
    serde_json::from_value(p).map_err(|e| BridgeError::new("invalid_params", e.to_string()))
}

fn check_key(host: &str, session: &str) -> Result<(), BridgeError> {
    if host.is_empty() || session.is_empty() {
        return Err(BridgeError::new(
            "invalid_params",
            "host and session are required",
        ));
    }
    Ok(())
}

async fn run<T, F>(store: Arc<Store>, f: F) -> Result<Value, BridgeError>
where
    T: Serialize + Send + 'static,
    F: FnOnce(&Store) -> io::Result<T> + Send + 'static,
{
    let out = tokio::task::spawn_blocking(move || f(&store))
        .await
        .map_err(|e| BridgeError::new("io", e.to_string()))?;
    let out = out.map_err(|e| {
        let code = if e.kind() == io::ErrorKind::InvalidInput {
            "invalid_params"
        } else {
            "io"
        };
        BridgeError::new(code, e.to_string())
    })?;
    serde_json::to_value(out).map_err(|e| BridgeError::new("io", e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A scratch root under the system temp directory, removed on drop. Tests never touch the
    /// real cache.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(tag: &str) -> Scratch {
            static N: AtomicU64 = AtomicU64::new(0);
            let n = N.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "marsad-cache-{tag}-{}-{n}-{}",
                std::process::id(),
                stamp()
            ));
            Scratch(dir)
        }

        fn store(&self, limits: Limits) -> Store {
            Store::new(self.0.join("transcripts"), limits)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn big() -> Limits {
        Limits {
            main: Bounds {
                events: 1000,
                bytes: u64::MAX,
            },
            earlier: Bounds {
                events: 1000,
                bytes: u64::MAX,
            },
            total_bytes: u64::MAX,
        }
    }

    fn ev(cursor: u64) -> Value {
        json!({ "cursor": cursor, "t": 1, "kind": "x" })
    }

    fn cursors(events: &[Value]) -> Vec<u64> {
        events
            .iter()
            .map(|e| e["cursor"].as_u64().unwrap())
            .collect()
    }

    fn put(
        s: &Store,
        session: &str,
        epoch: &str,
        part: Part,
        mode: Mode,
        anchor: Option<u64>,
        cursors: &[u64],
    ) -> Stored {
        s.put(
            "host-a",
            session,
            Put {
                epoch: epoch.into(),
                part,
                mode,
                anchor,
                events: cursors.iter().map(|c| ev(*c)).collect(),
                host_has_more: false,
            },
        )
        .unwrap()
    }

    fn session_files(s: &Store, session: &str) -> Vec<String> {
        let dir = s.session_dir("host-a", session);
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn anchors_refuse_wrong_append_and_prepend() {
        let sc = Scratch::new("anchors");
        let s = sc.store(big());
        assert!(
            put(
                &s,
                "s",
                "e1",
                Part::Main,
                Mode::Replace,
                None,
                &[10, 11, 12]
            )
            .stored
        );

        // Cached first is 10: an anchor of 11 is refused and changes nothing.
        let r = put(&s, "s", "e1", Part::Main, Mode::Prepend, Some(11), &[8, 9]);
        assert!(!r.stored);
        assert_eq!(r.reason, Some("anchor"));
        assert!(put(&s, "s", "e1", Part::Main, Mode::Prepend, Some(10), &[8, 9]).stored);

        // Cached last is 12: an anchor of 11 is refused.
        let r = put(&s, "s", "e1", Part::Main, Mode::Append, Some(11), &[13]);
        assert_eq!(r.reason, Some("anchor"));
        assert!(put(&s, "s", "e1", Part::Main, Mode::Append, Some(12), &[13, 14]).stored);

        // Events on the wrong side of the anchor are refused as well.
        let r = put(&s, "s", "e1", Part::Main, Mode::Prepend, Some(8), &[7, 8]);
        assert_eq!(r.reason, Some("order"));
        let r = put(&s, "s", "e1", Part::Main, Mode::Append, Some(14), &[14]);
        assert_eq!(r.reason, Some("order"));

        let o = s.open("host-a", "s").unwrap();
        assert_eq!(cursors(&o.events), vec![8, 9, 10, 11, 12, 13, 14]);

        // An empty part takes only an empty anchor.
        let r = put(&s, "t", "e1", Part::Main, Mode::Prepend, Some(5), &[4]);
        assert_eq!(r.reason, Some("anchor"));
        assert!(put(&s, "t", "e1", Part::Main, Mode::Append, None, &[4]).stored);
        // The earlier part is its own window.
        assert!(put(&s, "s", "e1", Part::Earlier, Mode::Append, None, &[1]).stored);
        let o = s.open("host-a", "s").unwrap();
        assert_eq!(o.earlier.count, 1);
        assert_eq!(cursors(&o.events), vec![8, 9, 10, 11, 12, 13, 14]);
    }

    #[test]
    fn eviction_drops_oldest_segments_then_lru_sessions() {
        let sc = Scratch::new("evict");
        let mut limits = big();
        limits.main.events = 4;
        let s = sc.store(limits);

        assert!(put(&s, "a", "e1", Part::Main, Mode::Replace, None, &[1, 2]).stored);
        assert!(put(&s, "a", "e1", Part::Main, Mode::Append, Some(2), &[3, 4]).stored);
        assert!(put(&s, "a", "e1", Part::Main, Mode::Append, Some(4), &[5, 6]).stored);
        // Six events against a cap of four: the oldest segment ([1, 2]) went.
        let o = s.open("host-a", "a").unwrap();
        assert_eq!(cursors(&o.events), vec![3, 4, 5, 6]);
        let files = session_files(&s, "a");
        assert!(!files.contains(&segment_name(Part::Main, 1)));
        assert!(files.contains(&segment_name(Part::Main, 3)));

        // Least recently used session goes first: "b" and "c" are the same size, "c" is opened
        // after it is written, so "b" is the least recently used when "d" overflows the cap.
        let sc2 = Scratch::new("lru");
        let s = sc2.store(big());
        assert!(put(&s, "b", "e1", Part::Main, Mode::Replace, None, &[1, 2]).stored);
        assert!(put(&s, "c", "e1", Part::Main, Mode::Replace, None, &[1, 2]).stored);
        s.open("host-a", "c").unwrap();
        let one = s.stats().unwrap().bytes / 2;
        let mut limits = big();
        limits.total_bytes = one * 2 + one / 2;
        let s = sc2.store(limits);
        assert!(put(&s, "d", "e1", Part::Main, Mode::Replace, None, &[1, 2]).stored);
        assert_eq!(s.stats().unwrap().sessions, 2);
        assert!(s.open("host-a", "b").unwrap().epoch.is_none());
        assert_eq!(s.open("host-a", "c").unwrap().events.len(), 2);
        assert_eq!(s.open("host-a", "d").unwrap().events.len(), 2);
    }

    #[test]
    fn torn_meta_drops_session() {
        let sc = Scratch::new("torn");
        let s = sc.store(big());
        assert!(put(&s, "s", "e1", Part::Main, Mode::Replace, None, &[1, 2]).stored);
        let dir = s.session_dir("host-a", "s");
        fs::write(dir.join(META), b"{not json").unwrap();
        let o = s.open("host-a", "s").unwrap();
        assert!(o.epoch.is_none() && o.events.is_empty());
        assert!(!dir.exists());

        // A segment that is missing drops the session too.
        assert!(put(&s, "s", "e1", Part::Main, Mode::Replace, None, &[1, 2]).stored);
        fs::remove_file(dir.join(segment_name(Part::Main, 1))).unwrap();
        let o = s.open("host-a", "s").unwrap();
        assert!(o.epoch.is_none() && o.events.is_empty());
        assert!(!dir.exists());
    }

    #[test]
    fn orphan_segments_cleaned() {
        let sc = Scratch::new("orphans");
        let s = sc.store(big());
        assert!(put(&s, "s", "e1", Part::Main, Mode::Replace, None, &[1, 2]).stored);
        let dir = s.session_dir("host-a", "s");
        fs::write(dir.join(segment_name(Part::Main, 99)), b"junk\n").unwrap();
        fs::write(dir.join(segment_name(Part::Earlier, 5)), b"junk\n").unwrap();
        fs::write(dir.join("meta.json.tmp"), b"junk").unwrap();

        let o = s.open("host-a", "s").unwrap();
        assert_eq!(cursors(&o.events), vec![1, 2]);
        assert_eq!(
            session_files(&s, "s"),
            vec![segment_name(Part::Main, 1), META.to_string()]
        );
    }

    #[test]
    fn epoch_stored_and_returned() {
        let sc = Scratch::new("epoch");
        let s = sc.store(big());
        assert!(put(&s, "s", "e1", Part::Main, Mode::Replace, None, &[1, 2]).stored);
        assert_eq!(s.open("host-a", "s").unwrap().epoch.as_deref(), Some("e1"));

        // A different epoch refuses an extension: the host's log was reset.
        let r = put(&s, "s", "e2", Part::Main, Mode::Append, Some(2), &[3]);
        assert_eq!(r.reason, Some("epoch"));
        assert_eq!(s.open("host-a", "s").unwrap().epoch.as_deref(), Some("e1"));

        // A replace under the new epoch starts the window over.
        assert!(put(&s, "s", "e2", Part::Main, Mode::Replace, None, &[7]).stored);
        let o = s.open("host-a", "s").unwrap();
        assert_eq!(o.epoch.as_deref(), Some("e2"));
        assert_eq!(cursors(&o.events), vec![7]);
    }

    #[cfg(unix)]
    #[test]
    fn unix_mode_bits() {
        use std::os::unix::fs::PermissionsExt;
        fn mode(p: &Path) -> u32 {
            fs::metadata(p).unwrap().permissions().mode() & 0o777
        }
        let sc = Scratch::new("modes");
        let s = sc.store(big());
        assert!(put(&s, "s", "e1", Part::Main, Mode::Replace, None, &[1]).stored);
        let dir = s.session_dir("host-a", "s");
        assert_eq!(mode(&s.root), 0o700);
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&dir.join(META)), 0o600);
        assert_eq!(mode(&dir.join(segment_name(Part::Main, 1))), 0o600);
    }

    #[test]
    fn stats_and_drop_by_host_and_session() {
        let sc = Scratch::new("drop");
        let s = sc.store(big());
        assert!(put(&s, "s", "e1", Part::Main, Mode::Replace, None, &[1]).stored);
        assert!(put(&s, "t", "e1", Part::Main, Mode::Replace, None, &[1]).stored);
        assert_eq!(s.stats().unwrap().sessions, 2);
        assert_eq!(s.drop_sessions(Some("host-a"), Some("s")).unwrap(), 1);
        assert_eq!(s.drop_sessions(Some("other"), None).unwrap(), 0);
        assert_eq!(s.drop_sessions(None, None).unwrap(), 1);
        assert_eq!(s.stats().unwrap().sessions, 0);
    }
}
