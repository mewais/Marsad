import type { Backend, HubLinkInfo, RequestOptions, SubscriptionEnd, Unsubscribe } from "./backend";
import type { SurfaceSupport } from "../lib/surface";
import type * as W from "./wire";
import { methods as M, topics as T } from "./wire";
import { topicPrefixes } from "./generated/names";

/**
 * A new trace id for one user action: `u-` and 16 hex digits from the platform's random source
 * (`RequestOptions.trace`; the shape the daemons accept, 8 to 40 of letters, digits, `_` and `-`).
 */
export function newTraceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `u-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** What `desktop.export_save` answers: where the export was saved, or that the user cancelled. */
export type ExportSaved = { path: string } | { saved: false };

/*
 * `host.exec.*` and `sessions.fork` payloads and names: generated from the Rust
 * definitions (`./generated`, via `wire`). Re-exported here so the callers of this module keep their imports.
 */
export type { ExecEvent, ExecStarted, ExecStartRequest, ForkSession } from "./wire";
export const EXEC_START = M.EXEC_START;
export const EXEC_CANCEL = M.EXEC_CANCEL;
export const SESSIONS_FORK = M.SESSIONS_FORK;
/** The output topic of one `host.exec` execution (`topicPrefixes.EXEC_OUTPUT`, generated). */
export const execOutputTopic = (execId: string) => `${topicPrefixes.EXEC_OUTPUT}${execId}`;

/** A file chosen in the desktop shell's native picker. */
/** The shell's transcript cache (`desktop.cache.*`, `src-tauri/src/cache.rs`): the last loaded window of a session, per part. */
export type CachePart = "main" | "earlier";
export interface CacheOpened {
  /** Null: nothing cached for the session. */
  epoch: string | null;
  /** The newest cached main events, oldest first. */
  events: W.SessionEvent[];
  has_more_local: boolean;
  host_has_more: boolean;
  earlier: { count: number; host_has_more: boolean };
}
export interface CachePage {
  events: W.SessionEvent[];
  has_more_local: boolean;
  host_has_more: boolean;
}
export interface CachePut {
  host: W.HostId;
  session: W.SessionId;
  epoch: string;
  part: CachePart;
  mode: "replace" | "prepend" | "append";
  /** The cached window's edge being extended (its first cursor for a prepend, its last for an append); null for a replace. */
  anchor: number | null;
  events: W.SessionEvent[];
  host_has_more: boolean;
}
/** A refusal (`anchor`, `order`, `epoch`) is a normal answer: the caller replaces. */
export interface CacheStored {
  stored: boolean;
  reason?: "anchor" | "order" | "epoch";
}
export interface CacheStats {
  sessions: number;
  bytes: number;
  limit_bytes: number;
}

export interface PickedFile {
  path: string;
  name: string;
  size: number;
}

/** Method name → [params, result]. The only place method strings meet payload types. */
export interface MethodMap {
  [M.SESSIONS_FORK]: [W.ForkSession, W.CreateSessionReply];
  [M.HOST_INFO]: [void, W.HostInfo];
  [M.DRIVERS_INVENTORY]: [W.InventoryRequest, W.InventoryReply];
  [M.DRIVERS_REFRESH]: [W.RefreshRequest, W.Ack];
  [M.HOST_ENVIRONMENT]: [void, W.HostEnvironment | null];
  [M.HOST_ENVIRONMENT_REFRESH]: [void, W.HostEnvironment];
  [M.SESSIONS_CONTINUE]: [W.ContinueRequest, W.ContinueReply];
  [M.SESSIONS_STOP]: [W.SessionRef, W.Ack];
  [M.SESSIONS_DELETE]: [W.SessionRef, W.Ack];
  [M.SESSIONS_RENAME]: [W.RenameSession, W.Ack];
  [M.FLEET_GIT_REFRESH]: [W.GitRefresh, W.Ack];
  [M.SESSION_HISTORY]: [W.HistoryRequest, W.HistoryPage];
  [M.SESSION_SEARCH]: [W.SearchRequest, W.SearchPage];
  [M.SESSION_TRAIL_PAGE]: [W.TrailRequest, W.TrailPage];
  [M.SESSION_COMMAND]: [W.CommandRequest, W.CommandReply];
  [M.SESSION_ATTACHMENT_PUT]: [W.AttachmentPut, W.AttachmentPutReply];
  [M.SESSION_FILE_READ]: [W.FileReadRequest, W.FileChunk];
  [M.SESSION_FILES_STAT]: [W.FilesStatRequest, W.FilesStatReply];
  [M.GIT_STATUS]: [W.GitStatusRequest, W.GitStatus];
  [M.GIT_DIFF]: [W.GitDiffRequest, W.GitDiff];
  [M.GIT_COMMIT]: [W.GitCommitRequest, W.GitCommitReply];
  [M.GIT_DISCARD]: [W.GitDiscardRequest, W.Ack];
  [M.PTY_START]: [W.PtyStartRequest, W.PtyStarted];
  [M.PTY_LIST]: [void, W.PtyList];
  [M.PTY_INPUT]: [W.PtyInputRequest, W.Ack];
  [M.PTY_RESIZE]: [W.PtyResizeRequest, W.Ack];
  [M.PTY_CLOSE]: [W.PtyRef, W.Ack];
  [M.FS_LIST]: [W.FsListRequest, W.FsListing];
  [M.FS_HOME]: [void, W.FsHome];
  [M.FS_EXISTS]: [W.FsPathRequest, W.FsExists];
  [M.AGENTCONFIG_BASE]: [W.BaseRequest, W.BaseConfig];
  [M.DAEMON_INFO]: [void, W.DaemonInfo];
  [M.HOSTS_ADD]: [W.HostDraft, W.HostEntry];
  [M.HOSTS_UPDATE]: [W.HostEntry, W.HostEntry];
  [M.HOSTS_REMOVE]: [W.HostRef, W.Ack];
  [M.HOSTS_IMPORT_SUGGESTIONS]: [void, W.ImportSuggestions];
  [M.HOSTS_WSL_DISTROS]: [void, W.WslDistros];
  [M.HOSTS_RECONNECT]: [W.HostRef, W.Ack];
  [M.HOSTS_SIGNOUT]: [W.HostRef, W.Ack];
  [M.HOSTS_DISCONNECT]: [W.HostRef, W.Ack];
  [M.HOSTS_PIN]: [W.HostPin, W.Ack];
  [M.HOSTS_AUTH_ANSWER]: [W.AuthAnswer, W.AuthAnswered];
  [M.HOSTS_AUTH_CANCEL]: [W.AuthCancel, W.AuthAnswered];
  [M.HOSTS_ENVIRONMENT_GET]: [W.HostRef, W.HostEnvSettings];
  [M.HOSTS_ENVIRONMENT_SET]: [W.HostEnvSettings, W.HostEnvSaved];
  [M.HOSTS_ENVIRONMENT_TEST]: [W.HostRef, W.EnvironmentTest];
  [M.HOSTS_ENVIRONMENT_SECRETS]: [void, W.SecretsLocation];
  [M.DIAGNOSTICS_EXPORT_START]: [W.ExportRequest, W.ExportStarted];
  [M.SESSION_EXPORT_START]: [W.SessionExportRequest, W.SessionExportStarted];
  [M.SESSION_EXPORT_CANCEL]: [W.ExportRef, W.Ack];
  [M.SESSION_EXPORT_READ]: [W.ExportReadRequest, W.ExportChunk];
  [M.DIAG_SOURCES]: [void, W.DiagSources];
  [M.AGENTCONFIG_EFFECTIVE]: [W.EffectiveRequest, W.EffectiveConfig];
  [M.SESSIONS_LAUNCH]: [W.LaunchRequest, W.LaunchReply];
  [M.STORE_SETTINGS_GET]: [void, W.Settings];
  [M.STORE_SETTINGS_SET]: [W.SettingSet, W.Settings];
  [M.STORE_NOTIFICATIONS_GET]: [void, W.NotificationPrefs];
  [M.STORE_NOTIFICATIONS_SET]: [W.NotificationPrefs, W.NotificationPrefs];
  [M.STORE_LAYERS_LIST]: [void, W.LayerList];
  [M.STORE_LAYERS_GET]: [W.LayerScope, W.OverrideLayer];
  /** marsad-proto `store::LayerSet` is `StoredLayer` (an empty layer removes it). */
  [M.STORE_LAYERS_SET]: [W.StoredLayer, W.Ack];
  [M.STORE_SEEN_LIST]: [void, W.SeenMarkers];
  [M.STORE_SEEN_MARK]: [W.SeenMark, W.Ack];
  [M.STORE_SEEN_MARK_ALL]: [void, W.SeenMarkers];
  [M.STORE_RECENT_LIST]: [void, W.RecentProjects];
  [M.STORE_RECENT_ADD]: [W.RecentProject, W.RecentProjects];
  [M.WS_LIST]: [void, W.WorkstreamList];
  [M.WS_GET]: [W.WorkstreamRef, W.Workstream];
  [M.WS_CREATE]: [W.WorkstreamDraft, W.Workstream];
  [M.WS_UPDATE]: [W.WorkstreamUpdate, W.Workstream];
  [M.WS_DELETE]: [W.WorkstreamRef, W.Ack];
  [M.WS_LAUNCH]: [W.WorkstreamRef, W.LaunchWorkstreamReply];
  [M.WS_ADD_NODE]: [W.AddNode, W.Workstream];
  [M.WS_REMOVE_NODE]: [W.NodeRef, W.Workstream];
  [M.WS_CONNECT]: [W.Connect, W.Workstream];
  [M.WS_DISCONNECT]: [W.EdgeRef, W.Workstream];
  [M.WS_SET_POLICY]: [W.Connect, W.Workstream];
  [M.WS_PAUSE]: [W.WorkstreamRef, W.Workstream];
  [M.WS_RESUME]: [W.WorkstreamRef, W.Workstream];
  [M.WS_ARCHIVE]: [W.WorkstreamRef, W.Workstream];
  [M.WS_SAVE_TEMPLATE]: [W.SaveTemplate, W.WorkstreamTemplate];
  [M.WS_FROM_TEMPLATE]: [W.FromTemplate, W.Workstream];
  [M.WS_TEMPLATES_LIST]: [void, W.TemplateList];
  [M.WS_TEMPLATES_DELETE]: [W.TemplateRef, W.Ack];
  [M.WS_HISTORY]: [W.EdgeHistoryRequest, W.EdgeHistoryPage];
}
export type Method = keyof MethodMap;

/** A new command id: one per user action, kept for every resend of it (see `sendCommand`). */
export function newCommandId(): string {
  return crypto.randomUUID();
}

/** Resolves once the app's link to the local daemon is connected (at once if it is). */
function hubConnected(b: Backend): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    let stop: Unsubscribe | undefined;
    stop = b.watchHubLink((l) => {
      if (done || l.state !== "connected") return;
      done = true;
      stop?.();
      resolve();
    });
    // The current state may have been delivered before `stop` was set.
    if (done) stop();
  });
}

/**
 * `session.command` carrying `commandId`. A command whose connection was lost before its reply
 * may or may not have been applied: it is sent again, with the same id, once the link to the
 * daemon is back, and the session applies it at most once (a replay answers with the first
 * outcome). Any other failure is the caller's.
 */
async function sendCommand(b: Backend, host: W.HostId, id: W.SessionId, command: W.Command, commandId: string, trace?: string): Promise<W.CommandReply> {
  const params: W.CommandRequest = { id, command, command_id: commandId };
  try {
    return await call(b, M.SESSION_COMMAND, params, { host, trace });
  } catch (e) {
    if ((e as { code?: string } | undefined)?.code !== "not_connected") throw e;
    await hubConnected(b);
    return call(b, M.SESSION_COMMAND, params, { host, trace });
  }
}

export function call<K extends Method>(b: Backend, method: K, params: MethodMap[K][0], opts?: RequestOptions): Promise<MethodMap[K][1]> {
  return b.request<MethodMap[K][1]>(method, params, opts);
}

type End = (end: SubscriptionEnd) => void;

/** Typed wrappers: components never write method or topic strings. */
export function createApi(b: Backend) {
  const on = (host?: W.HostId): RequestOptions | undefined => (host ? { host } : undefined);
  const dropCache = (p: { host?: W.HostId; session?: W.SessionId }) => void b.request("desktop.cache.drop", p).catch(() => undefined);
  return {
    hostInfo: (host: W.HostId) => call(b, M.HOST_INFO, undefined, { host }),
    inventory: (host: W.HostId, project?: string | null) => call(b, M.DRIVERS_INVENTORY, { project: project ?? null }, { host }),
    refreshDrivers: (host: W.HostId, r: W.RefreshRequest = {}) => call(b, M.DRIVERS_REFRESH, r, { host }),
    hostEnvironment: (host: W.HostId) => call(b, M.HOST_ENVIRONMENT, undefined, { host }),
    refreshEnvironment: (host: W.HostId) => call(b, M.HOST_ENVIRONMENT_REFRESH, undefined, { host }),
    /** `trace`: the id of the user action this command serves (see `RequestOptions.trace`). `commandId`: the action's command id, the same for each resend (see `sendCommand`). */
    command: (host: W.HostId, id: W.SessionId, command: W.Command, trace?: string, commandId: string = newCommandId()) => sendCommand(b, host, id, command, commandId, trace),
    history: (host: W.HostId, r: W.HistoryRequest) => call(b, M.SESSION_HISTORY, r, { host }),
    /** One page of the hits of a query in a session's event log (derived, read only; see `SearchRequest`). */
    search: (host: W.HostId, r: W.SearchRequest) => call(b, M.SESSION_SEARCH, r, { host }),
    /** The session's trail (content-free facts, in the host's order), the newest `limit` before `before`. */
    trailPage: (host: W.HostId, r: W.TrailRequest) => call(b, M.SESSION_TRAIL_PAGE, r, { host }),
    /** Fork a session on its host: a new session that copies its conversation; the parent is left unchanged. */
    forkSession: (host: W.HostId, r: W.ForkSession) => call(b, M.SESSIONS_FORK, r, { host }),
    /** `takeover`: hand over a session another machine may still be running (or whose state is unknown); default refused. */
    continueSession: (host: W.HostId, id: W.SessionId, trace?: string, takeover = false) => call(b, M.SESSIONS_CONTINUE, { id, takeover }, { host, trace }),
    stopSession: (host: W.HostId, id: W.SessionId, trace?: string) => call(b, M.SESSIONS_STOP, { id }, { host, trace }),
    /** A deleted session's cached transcript goes with it (best effort: the cache is disposable). */
    deleteSession: async (host: W.HostId, id: W.SessionId) => {
      const r = await call(b, M.SESSIONS_DELETE, { id }, { host });
      dropCache({ host, session: id });
      return r;
    },
    renameSession: (host: W.HostId, id: W.SessionId, display_name: string | null) => call(b, M.SESSIONS_RENAME, { id, display_name }, { host }),
    refreshGit: (host: W.HostId, cwd: string) => call(b, M.FLEET_GIT_REFRESH, { host, cwd }),
    launch: (r: W.LaunchRequest, trace?: string) => call(b, M.SESSIONS_LAUNCH, r, { trace }),
    appVersion: () => b.appVersion(),
    daemonInfo: (host?: W.HostId) => call(b, M.DAEMON_INFO, undefined, on(host)),
    /** The diagnostics files of a daemon and its wall clock now (`now_ms`): what the clock offset to it is measured with. */
    diagSources: (host: W.HostId) => call(b, M.DIAG_SOURCES, undefined, { host }),
    /** Start a diagnostics export (the hub answers at once; follow it with `subscribe.exports`). */
    startExport: (r: W.ExportRequest) => call(b, M.DIAGNOSTICS_EXPORT_START, r),
    media: {
      put: (host: W.HostId, r: W.AttachmentPut) => call(b, M.SESSION_ATTACHMENT_PUT, r, { host }),
      read: (host: W.HostId, r: W.FileReadRequest) => call(b, M.SESSION_FILE_READ, r, { host }),
      stat: (host: W.HostId, id: W.SessionId, paths: string[]) => call(b, M.SESSION_FILES_STAT, { id, paths }, { host }),
    },
    /** Desktop shell (absent in a browser: these reject with `method_not_found`). */
    desktop: {
      /** `distro`: the target is a path inside that WSL distro (the shell translates it). */
      open: (target: string, distro?: string | null) => b.request<null>("desktop.open", { target, distro: distro ?? null }),
      reveal: (target: string, distro?: string | null) => b.request<null>("desktop.reveal", { target, distro: distro ?? null }),
      /** Native folder picker; with `distro` it starts in the distro and answers a Linux path. */
      pickFolder: (r: { title?: string; defaultPath?: string; distro?: string | null } = {}) =>
        b.request<{ path: string | null }>("desktop.pick_folder", { title: r.title ?? null, default_path: r.defaultPath ?? null, distro: r.distro ?? null }),
      pickFiles: (title?: string) => b.request<{ files: PickedFile[] }>("desktop.pick_files", { title: title ?? null }),
      readPicked: (path: string, offset: number, length: number) => b.request<{ data: string; eof: boolean }>("desktop.read_picked", { path, offset, length }),
      downloadBegin: (name: string) => b.request<{ path: string }>("desktop.download_begin", { name }),
      /**
       * Ask where to save a file (the OS "Save as" dialog, suggesting `name`): `{path}` of a new file to append
       * `downloadChunk` data to, or `{saved: false}` when the user cancels.
       */
      chooseSave: (name: string) => b.request<ExportSaved>("desktop.download_choose", { name }),
      downloadChunk: (path: string, data: string) => b.request<null>("desktop.download_chunk", { path, data }),
      /**
       * Save a diagnostics export the hub made (`id`: its file name, from the `diagnostics.exports`
       * topic) where the user chooses, through the OS "Save as" dialog; `{saved: false}` when they cancel.
       */
      exportSave: (id: string) => b.request<ExportSaved>("desktop.export_save", { id }),
      /** The transcript cache on this device. Use it through `state/transcriptCache`, which honours the user's setting. */
      cache: {
        open: (host: W.HostId, session: W.SessionId) => b.request<CacheOpened>("desktop.cache.open", { host, session }),
        page: (r: { host: W.HostId; session: W.SessionId; part: CachePart; before: number | null; limit: number; max_bytes: number }) => b.request<CachePage>("desktop.cache.page", r),
        put: (r: CachePut) => b.request<CacheStored>("desktop.cache.put", r),
        /** No host: everything; a host: its sessions; both: one session. */
        drop: (r: { host?: W.HostId; session?: W.SessionId } = {}) => b.request<{ dropped: number }>("desktop.cache.drop", r),
        stats: () => b.request<CacheStats>("desktop.cache.stats"),
      },
    },
    /**
     * A session's conversation export, written on the session's host (`session.export.*`). Progress is on
     * `sessionExport.events`; a finished file is read in chunks by `read`.
     */
    sessionExport: {
      start: (host: W.HostId, r: W.SessionExportRequest) => call(b, M.SESSION_EXPORT_START, r, { host }),
      /** Stops a running export; a finished one is left as it is. */
      cancel: (host: W.HostId, exportId: string) => call(b, M.SESSION_EXPORT_CANCEL, { export_id: exportId }, { host }),
      read: (host: W.HostId, r: W.ExportReadRequest) => call(b, M.SESSION_EXPORT_READ, r, { host }),
      /** From the first event (the topic replays), then live; the export's events end with `done` or `failed`. */
      events: (host: W.HostId, exportId: string, cb: (e: W.ExportEvent) => void, onEnd?: End): Unsubscribe =>
        b.subscribe(`${topicPrefixes.SESSION_EXPORT}${exportId}`, { host }, (e) => cb(e as W.ExportEvent), onEnd),
    },
    /** A shell command on a host, in a folder there (`host.exec.*`). The output is `exec.output`. */
    exec: {
      start: (host: W.HostId, r: W.ExecStartRequest) => b.request<W.ExecStarted>(M.EXEC_START, r, { host }),
      /** Ends the command's whole process group; the output stream then ends with `exited`. */
      cancel: (host: W.HostId, execId: string) => b.request<W.Ack>(M.EXEC_CANCEL, { exec_id: execId }, { host }),
      /** From the first event (the host keeps the output it produced, up to its cap), then live; ends after `exited`. */
      output: (host: W.HostId, execId: string, cb: (e: W.ExecEvent) => void, onEnd?: End): Unsubscribe =>
        b.subscribe(execOutputTopic(execId), { host, from: 0 }, (e) => cb(e as W.ExecEvent), onEnd),
    },
    /** Record events in the app's diagnostics log (see `Backend.diagLog`). */
    diagLog: (events: readonly W.UiEvent[]) => b.diagLog(events),
    /** Desktop shell: solid or translucent window background (native backdrop where the OS has one). */
    windowSurface: (translucent: boolean) => b.request<SurfaceSupport>("desktop.window_surface", { translucent }),
    git: {
      status: (host: W.HostId, target: W.GitTarget) => call(b, M.GIT_STATUS, { target }, { host }),
      diff: (host: W.HostId, r: W.GitDiffRequest) => call(b, M.GIT_DIFF, r, { host }),
      commit: (host: W.HostId, r: W.GitCommitRequest) => call(b, M.GIT_COMMIT, r, { host }),
      discard: (host: W.HostId, r: W.GitDiscardRequest) => call(b, M.GIT_DISCARD, r, { host }),
    },
    pty: {
      /** Open the session's terminal: the host returns the live one (`created: false`), or starts one. */
      start: (host: W.HostId, r: W.PtyStartRequest) => call(b, M.PTY_START, r, { host }),
      /** The host's terminals (a session has at most one), live or exited. */
      list: async (host: W.HostId) => (await call(b, M.PTY_LIST, undefined, { host })).ptys,
      input: (host: W.HostId, id: string, data: string) => call(b, M.PTY_INPUT, { id, data }, { host }),
      resize: (host: W.HostId, id: string, cols: number, rows: number) => call(b, M.PTY_RESIZE, { id, cols, rows }, { host }),
      close: (host: W.HostId, id: string) => call(b, M.PTY_CLOSE, { id }, { host }),
      /** From byte offset `from` (0: the whole scrollback the host still has), then live; ends after `exited`. */
      output: (host: W.HostId, id: string, from: number | undefined, cb: (e: W.PtyEvent) => void, onEnd?: End): Unsubscribe =>
        b.subscribe(T.ptyOutput(id), { host, from }, (e) => cb(e as W.PtyEvent), onEnd),
    },
    fs: {
      list: (host: W.HostId, r: W.FsListRequest) => call(b, M.FS_LIST, r, { host }),
      home: (host: W.HostId) => call(b, M.FS_HOME, undefined, { host }),
      exists: (host: W.HostId, path: string) => call(b, M.FS_EXISTS, { path }, { host }),
    },
    config: {
      base: (host: W.HostId, r: W.BaseRequest) => call(b, M.AGENTCONFIG_BASE, r, { host }),
      effective: (r: W.EffectiveRequest) => call(b, M.AGENTCONFIG_EFFECTIVE, r),
    },
    hosts: {
      add: (d: W.HostDraft) => call(b, M.HOSTS_ADD, d),
      update: (e: W.HostEntry) => call(b, M.HOSTS_UPDATE, e),
      /** A removed host's cached transcripts go with it (best effort: the cache is disposable). */
      remove: async (id: W.HostId) => {
        const r = await call(b, M.HOSTS_REMOVE, { id });
        dropCache({ host: id });
        return r;
      },
      importSuggestions: () => call(b, M.HOSTS_IMPORT_SUGGESTIONS, undefined),
      wslDistros: () => call(b, M.HOSTS_WSL_DISTROS, undefined),
      reconnect: (id: W.HostId) => call(b, M.HOSTS_RECONNECT, { id }),
      /** Stop the host's link and keep the host: nothing connects it until `reconnect`. */
      disconnect: (id: W.HostId) => call(b, M.HOSTS_DISCONNECT, { id }),
      /** End the host's shared ssh connection (Linux and macOS hubs): its link drops and it waits for the user to sign in again. */
      signOut: (id: W.HostId) => call(b, M.HOSTS_SIGNOUT, { id }),
      /** Switch the host to its known node `node` (its key) for one reconnect, made at once; the choice is not stored. */
      pin: (id: W.HostId, node: string) => call(b, M.HOSTS_PIN, { id, node }),
      authAnswer: (a: W.AuthAnswer) => call(b, M.HOSTS_AUTH_ANSWER, a),
      authCancel: (a: W.AuthCancel) => call(b, M.HOSTS_AUTH_CANCEL, a),
      /** Setup commands, variables and agent commands of a host (secret values left out). */
      environment: (id: W.HostId) => call(b, M.HOSTS_ENVIRONMENT_GET, { id }),
      /** Store them and apply them on the host when it is reachable. */
      setEnvironment: (s: W.HostEnvSettings) => call(b, M.HOSTS_ENVIRONMENT_SET, s),
      /** Re-run the setup on the host and report what it then finds (bounded; can take a minute). */
      testEnvironment: (id: W.HostId) => call(b, M.HOSTS_ENVIRONMENT_TEST, { id }),
      /** Where the hub keeps secret values (system credential store, or its owner-only file and why). */
      secretsLocation: () => call(b, M.HOSTS_ENVIRONMENT_SECRETS, undefined),
    },
    store: {
      settings: () => call(b, M.STORE_SETTINGS_GET, undefined),
      setSetting: (key: string, value: W.JsonValue | null) => call(b, M.STORE_SETTINGS_SET, { key, value: value as W.JsonValue }),
      notifications: () => call(b, M.STORE_NOTIFICATIONS_GET, undefined),
      setNotifications: (p: W.NotificationPrefs) => call(b, M.STORE_NOTIFICATIONS_SET, p),
      layers: () => call(b, M.STORE_LAYERS_LIST, undefined),
      layer: (scope: W.LayerScope) => call(b, M.STORE_LAYERS_GET, scope),
      setLayer: (l: W.StoredLayer) => call(b, M.STORE_LAYERS_SET, l),
      seen: () => call(b, M.STORE_SEEN_LIST, undefined),
      markSeen: (m: W.SeenMark) => call(b, M.STORE_SEEN_MARK, m),
      markAllSeen: () => call(b, M.STORE_SEEN_MARK_ALL, undefined),
      recent: () => call(b, M.STORE_RECENT_LIST, undefined),
      addRecent: (p: W.RecentProject) => call(b, M.STORE_RECENT_ADD, p),
    },
    ws: {
      list: () => call(b, M.WS_LIST, undefined),
      get: (id: string) => call(b, M.WS_GET, { id }),
      create: (d: W.WorkstreamDraft) => call(b, M.WS_CREATE, d),
      update: (workstream: W.Workstream, expected_revision?: number) => call(b, M.WS_UPDATE, { workstream, expected_revision: expected_revision ?? null }),
      remove: (id: string) => call(b, M.WS_DELETE, { id }),
      launch: (id: string) => call(b, M.WS_LAUNCH, { id }),
      addNode: (r: W.AddNode) => call(b, M.WS_ADD_NODE, r),
      removeNode: (workstream: string, node: string) => call(b, M.WS_REMOVE_NODE, { workstream, node }),
      connect: (r: W.Connect) => call(b, M.WS_CONNECT, r),
      disconnect: (r: W.EdgeRef) => call(b, M.WS_DISCONNECT, r),
      setPolicy: (r: W.Connect) => call(b, M.WS_SET_POLICY, r),
      pause: (id: string) => call(b, M.WS_PAUSE, { id }),
      resume: (id: string) => call(b, M.WS_RESUME, { id }),
      archive: (id: string) => call(b, M.WS_ARCHIVE, { id }),
      saveTemplate: (r: W.SaveTemplate) => call(b, M.WS_SAVE_TEMPLATE, r),
      fromTemplate: (r: W.FromTemplate) => call(b, M.WS_FROM_TEMPLATE, r),
      templates: () => call(b, M.WS_TEMPLATES_LIST, undefined),
      deleteTemplate: (id: string) => call(b, M.WS_TEMPLATES_DELETE, { id }),
      history: (r: W.EdgeHistoryRequest) => call(b, M.WS_HISTORY, r),
    },
    /** The app's own link to its local daemon (desktop shell). */
    hub: {
      watch: (cb: (l: HubLinkInfo) => void): Unsubscribe => b.watchHubLink(cb),
      reconnect: () => b.reconnectHub(),
    },
    /** Every subscription takes `onEnd`: called once if it ends for good (see `Backend.subscribe`). */
    subscribe: {
      fleet: (cb: (e: W.FleetEvent) => void, onEnd?: End, from?: string): Unsubscribe => b.subscribe(T.FLEET, { from }, (e) => cb(e as W.FleetEvent), onEnd),
      workstreams: (cb: (e: W.WorkstreamsEvent) => void, onEnd?: End, from?: string): Unsubscribe => b.subscribe(T.WORKSTREAMS, { from }, (e) => cb(e as W.WorkstreamsEvent), onEnd),
      inventory: (host: W.HostId, cb: (e: W.InventoryReply) => void, onEnd?: End): Unsubscribe => b.subscribe(T.DRIVERS_INVENTORY, { host }, (e) => cb(e as W.InventoryReply), onEnd),
      sessionEvents: (host: W.HostId, id: W.SessionId, from: number, cb: (e: W.SessionEvent) => void, onEnd?: End): Unsubscribe =>
        b.subscribe(T.sessionEvents(id), { host, from }, (e) => cb(e as W.SessionEvent), onEnd),
      /** The session's trail from `from` (a cursor of its events), on the session's host. */
      sessionTrail: (host: W.HostId, id: W.SessionId, from: number, cb: (e: W.TrailItem) => void, onEnd?: End): Unsubscribe =>
        b.subscribe(T.sessionTrail(id), { host, from }, (e) => cb(e as W.TrailItem), onEnd),
      /** The hub's diagnostics exports: every one it knows (`reset`), then each change (`upsert`). */
      exports: (cb: (e: W.ExportsEvent) => void, onEnd?: End): Unsubscribe => b.subscribe(T.DIAGNOSTICS_EXPORTS, {}, (e) => cb(e as W.ExportsEvent), onEnd),
      /**
       * A daemon's own diagnostics records: the hub's (`host` omitted) or a host's. `from`: the
       * cursor of the last record seen (`<boot>.<seq>`); an expired one restarts with a `reset`.
       * `filter` goes to the daemon; see `SubscribeOptions.params`.
       */
      diagTail: (host: W.HostId | undefined, filter: W.DiagTailParams, from: string | undefined, cb: (e: W.DiagTailEvent) => void, onEnd?: End): Unsubscribe =>
        b.subscribe(T.DIAG_TAIL, { host, from, params: filter }, (e) => cb(e as W.DiagTailEvent), onEnd),
    },
    on,
  };
}
export type Api = ReturnType<typeof createApi>;

/** The backend's error message, whatever shape the rejection has (RpcError, MarsadError data, Error). */
export function errorMessage(e: unknown): string {
  // Strings are already the words; objects must never reach String(), which renders "[object Object]".
  if (typeof e === "string") return e;
  const r = e as Partial<W.RpcError> | undefined;
  const data = r?.data as Partial<W.MarsadError> & { stderr?: string } | undefined;
  if (data && typeof data === "object" && "marsad_error" in data) {
    const d = data as Record<string, unknown>;
    const m = (d.message ?? d.what ?? d.path ?? d.tool) as string | undefined;
    if (m && r?.message && !r.message.includes(m)) return `${r.message}: ${m}`;
  }
  if (typeof r?.message === "string" && r.message) return r.message;
  if (e instanceof Error && e.message) return e.message;
  if (typeof r?.code === "string" && r.code) return r.code;
  return "The request failed.";
}

/** The host refused because a bound was reached (`limit_reached`), directly or relayed by the hub (`upstream`). */
export function isLimitReached(e: unknown): boolean {
  const data = (e as Partial<W.RpcError> | undefined)?.data as { marsad_error?: string; cause?: Partial<W.RpcError> } | null | undefined;
  if (data?.marsad_error === "limit_reached") return true;
  const cause = data?.marsad_error === "upstream" ? (data.cause?.data as { marsad_error?: string } | null | undefined) : null;
  return cause?.marsad_error === "limit_reached" || (e as { code?: string })?.code === "limit_reached";
}

/** The runtime's codes (`wasit-runtime` `wire.rs` `codes`) for a working directory it refused and for a folder with no conversation to continue. */
const BAD_WORKING_DIRECTORY = "bad_working_directory";
const NOTHING_TO_CONTINUE = "nothing_to_continue";

/**
 * The daemon's own message when a request failed with the runtime's `code`, else `null`. The hub relays a host's refusal inside an
 * `upstream` error (`data.cause`), so both shapes are read.
 */
function runtimeRefusal(e: unknown, code: string): string | null {
  const r = e as Partial<W.RpcError> | undefined;
  if (r?.code === code) return r.message ?? null;
  const data = r?.data as { marsad_error?: string; cause?: Partial<W.RpcError> } | null | undefined;
  return data?.marsad_error === "upstream" && data.cause?.code === code ? data.cause.message ?? null : null;
}

/** The daemon's message when a request was refused because of its working directory (it names the path as the user typed it), else `null`. */
export const workingDirectoryRefusal = (e: unknown): string | null => runtimeRefusal(e, BAD_WORKING_DIRECTORY);

/** The daemon's message when "continue the most recent conversation" found none in the folder (nothing was created), else `null`. */
export const nothingToContinue = (e: unknown): string | null => runtimeRefusal(e, NOTHING_TO_CONTINUE);
