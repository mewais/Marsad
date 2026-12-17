import { permissionKind } from "../lib/gatewords";
import type { DriverInventory, ExitSummary, GitSummary, HostId, ModelInfo, MovedTo, NotContinuable, PendingGate, Phase, Placement, SeenMark, SessionKey, SessionSnapshot } from "../bridge/wire";
import { sessionKey } from "../bridge/wire";
import { basename } from "../lib/format";
import { shownUsage } from "../lib/shownUsage";
import { phaseToStatus, type StatusKey } from "../ui/status";
import type { SelectOption } from "../ui/Select";

/** Flat, primitive-heavy view of a session for rows and cards. Compared shallowly. */
export interface SessionView {
  key: SessionKey;
  host: HostId;
  id: string;
  name: string;
  status: StatusKey;
  phase: SessionSnapshot["phase"]["state"];
  driver: string;
  project: string;
  /** From the hub's background git summary ("" until known / not a repository). */
  branch: string;
  /** Name of the workstream the session is a node of ("" = standalone). */
  workstream: string;
  lastMs: number;
  cost: number;
  /** One line about what it is doing / did / how it failed. */
  line: string;
  stat: { files: number; added: number; removed: number } | null;
  unseen: boolean;
  gates: PendingGate[];
  /** The daemon's verdict on continuing the session (see `continueState`). */
  cont: ContinueState;
  /** Background tasks running while no turn is open (the session is Working only because of them); 0 otherwise. */
  backgroundOnly: number;
  /**
   * Where the session lives relative to the node this host's daemon serves (`local` unless the daemon lists it from a
   * sibling node). A session elsewhere is read-only here: the node that owns it is the one that controls it.
   */
  placement: Placement;
  /** The name of the node the session belongs to when it is not local ("" when local, or the node is not named). */
  onNode: string;
  /** The key of that node (`hosts.pin` takes it). "" when local. */
  onNodeKey: string;
  /**
   * The session was continued on another node (or here, from a session stopped elsewhere): it is closed for good and its
   * successor, `moved.id`, carries the conversation on in that node's directory. Null for every other session.
   */
  moved: MovedTo | null;
  /**
   * Stopped on another node that left no verdict on continuing it (`continuable` false, no `not_continuable`): nothing here
   * can confirm the conversation was saved, so it is offered only as a forced "Continue anyway" (see `unconfirmedStop`).
   */
  unconfirmed: boolean;
  /**
   * What this view shows is the last the app knew, not live: the app lost its link to the local
   * daemon, or the session's host is not connected / has not delivered its list over the current
   * link. Its status then says where the session was, not what it is doing.
   */
  stale: boolean;
  /**
   * The snapshot is still being rebuilt (`loaded === false`): its gates and "needs you" are not known yet, so none are shown and
   * the pill says "Catching up" instead.
   */
  catchingUp: boolean;
}

/**
 * Whether the session can be continued, exactly as the daemon says (`continuable` and, when not,
 * `not_continuable` on the snapshot): the app infers nothing from the phase or the agent.
 * - `running`: the process is running; there is nothing to continue and no Continue to offer.
 * - `ready`: a new process can be started now (Continue, or a prompt, which continues it first).
 * - `blocked`: the session has ended and cannot be continued; `why` is the daemon's rule.
 */
export type ContinueState = { kind: "running" } | { kind: "ready" } | { kind: "blocked"; why: Exclude<NotContinuable, "not_ended"> };

const RUNNING: ContinueState = { kind: "running" };
/** The phases of a process that is running (or starting) here. */
const LIVE_STATES = new Set<string>(["starting", "idle", "working", "needs_you"]);
const READY: ContinueState = { kind: "ready" };
const BLOCKED: Record<Exclude<NotContinuable, "not_ended">, ContinueState> = {
  loading: { kind: "blocked", why: "loading" },
  agent_cannot_resume: { kind: "blocked", why: "agent_cannot_resume" },
  no_conversation_id: { kind: "blocked", why: "no_conversation_id" },
  nothing_saved: { kind: "blocked", why: "nothing_saved" },
  continued_elsewhere: { kind: "blocked", why: "continued_elsewhere" },
};

/** The daemon's verdict on `snap` (stable objects, so views compare shallowly). */
export function continueState(snap: Pick<SessionSnapshot, "continuable" | "not_continuable" | "phase">): ContinueState {
  if (snap.continuable) return READY;
  const why = snap.not_continuable;
  if (why === "not_ended") return RUNNING;
  if (why) return BLOCKED[why] ?? RUNNING;
  // No verdict at all (a session of another node carries none of its own, see the runtime's foreign sessions): a live process
  // is running, nothing to continue; an ended one is continued, and the daemon answers the Continue.
  return LIVE_STATES.has(snap.phase.state) ? RUNNING : READY;
}

/** Why a session that has ended cannot be continued, as one sentence. */
export function notContinuableWords(why: NotContinuable): string {
  switch (why) {
    case "not_ended":
      return "The session is still running.";
    case "loading":
      return "The session is still loading; wait for it to finish.";
    case "agent_cannot_resume":
      return "This agent cannot pick a conversation back up.";
    case "no_conversation_id":
      return "The agent has not said which conversation this was, so it cannot be picked up again.";
    case "nothing_saved":
      return "The agent has not saved this conversation yet (it saves it with the first message), so there is nothing to continue.";
    case "continued_elsewhere":
      return "This session was continued on another node, so it is closed here; its successor carries the conversation on.";
  }
}

/**
 * How many background tasks keep the session Working while no turn is open (the daemon: Working with no `turn`
 * and `background_running` above zero); 0 whenever a turn is open or nothing runs in the background.
 */
export const backgroundOnly = (s: Pick<SessionSnapshot, "phase" | "turn" | "background_running">): number => (s.phase.state === "working" && !s.turn ? s.background_running : 0);

/** "Working in the background: 2 tasks" (the session is working and no turn is open). */
export const backgroundWords = (n: number): string => `Working in the background: ${n} task${n === 1 ? "" : "s"}`;

/**
 * Whether Interrupt applies, as the daemon decides it (`can_interrupt`: something is there to stop). The button and Esc
 * both follow this one flag; the client keeps no rule of its own for it, so it cannot disagree with the daemon.
 */
export const canInterrupt = (s: Pick<SessionSnapshot, "can_interrupt">): boolean => s.can_interrupt;

/**
 * Whether Esc interrupts: the daemon says Interrupt applies, a turn is running, the session is not waiting on the user, and
 * the Esc is not pressed in a subagent's transcript (there Esc goes back first). The three guards are a UI choice, kept from
 * the old rule: Esc never declines a pending request (needs_you), never ends background work with no turn open (the button
 * does that), and never leaves a subagent view by interrupting. The button follows `canInterrupt` alone.
 */
export function escapeInterrupts(s: Pick<SessionSnapshot, "can_interrupt" | "phase" | "turn">, inSubagentView: boolean): boolean {
  return canInterrupt(s) && s.phase.state === "working" && !!s.turn && !inSubagentView;
}

/** How many of the session's subagents are running now. */
export const runningSubagents = (s: Pick<SessionSnapshot, "subagents">): number => s.subagents.filter((x) => x.running).length;

/**
 * The Interrupt tooltip. Neutral wording for every driver: it says "Stop background work" only when the snapshot shows
 * background work and no turn open (then Interrupt stops that work); otherwise plain "Interrupt".
 */
export function interruptWords(s: Pick<SessionSnapshot, "turn" | "background_running">): string {
  return !s.turn && s.background_running > 0 ? "Stop background work" : "Interrupt";
}

/** The word for a session whose phase is more specific than its status ("Starting" while the agent's process comes up, "Still starting…" once it is past the handshake deadline: `slowStart`), else `undefined`: the status label stands. */
export const phaseWord = (v: Pick<SessionView, "phase">, slowStart = false): string | undefined => (v.phase === "starting" ? (slowStart ? "Still starting…" : "Starting") : undefined);

export const keyOf = (host: HostId, s: SessionSnapshot): SessionKey => sessionKey(host, s.id);

/** The signals that end a CLI from outside (a daemon stop, a node shutdown, a logout), not by a fault in it, by number. */
const TERMINATING_SIGNALS: Record<number, string> = { 1: "SIGHUP", 2: "SIGINT", 9: "SIGKILL", 15: "SIGTERM" };

/**
 * The terminating signal that ended a process, by its exit's name (`SIGTERM`): the explicit `signal`, else the 128+N code a
 * shell or wrapper reports for a process killed by signal N. `undefined` for any other exit.
 */
export function terminatingSignal(exit: Pick<ExitSummary, "code" | "signal"> | null | undefined): string | undefined {
  if (!exit) return undefined;
  const n = exit.signal ?? (exit.code != null && exit.code > 128 ? exit.code - 128 : undefined);
  return n != null ? TERMINATING_SIGNALS[n] : undefined;
}

/**
 * The terminating signal that ended a CLI, by the phase and the exit it came with (`undefined`: not a termination). An exited
 * phase is one; so is a failed one whose reason names the exit it reports (`the CLI exited with code N` / `the CLI was killed by
 * signal N`), which snapshots sealed before the runtime classified such exits still say. Other failures (a missed handshake) stay.
 */
export function terminatedBy(phase: Phase, exit: Pick<ExitSummary, "code" | "signal"> | null | undefined): string | undefined {
  if (phase.state === "exited") return terminatingSignal(exit);
  if (phase.state !== "failed" || !exit) return undefined;
  const named = phase.reason === `the CLI exited with code ${exit.code}` || phase.reason === `the CLI was killed by signal ${exit.signal}`;
  return named ? terminatingSignal(exit) : undefined;
}

/** The phase state a session shows: a termination by signal is an exit, not a failure. */
export function shownPhaseState(s: Pick<SessionSnapshot, "phase" | "exit">): SessionSnapshot["phase"]["state"] {
  return s.phase.state === "failed" && terminatedBy(s.phase, s.exit) ? "exited" : s.phase.state;
}

export function finishedAt(s: SessionSnapshot): number | undefined {
  const state = shownPhaseState(s);
  if (state !== "idle" && state !== "exited") return undefined;
  return s.last_turn?.ended_at_ms ?? (state === "exited" ? s.exit?.at_ms : undefined);
}

/** A finished turn the human has not looked at yet (per `store.seen` markers). */
export function isUnseenFinish(s: SessionSnapshot, mark: SeenMark | undefined): boolean {
  const done = finishedAt(s);
  if (!done) return false;
  if (!mark) return true;
  return mark.cursor < s.cursor && done > mark.at_ms;
}

export function sessionLine(s: SessionSnapshot): string {
  const signal = terminatedBy(s.phase, s.exit);
  if (signal) return `Terminated (${signal})`;
  switch (s.phase.state) {
    case "needs_you": {
      const g = s.pending_gates[0]?.gate;
      if (!g) return "Waiting for you";
      if (g.gate_type === "question") return `Asks: ${g.questions[0]?.question ?? "a question"}`;
      if (g.gate_type === "permission") return permissionKind(g) === "question" ? `Asks: ${g.command}` : permissionKind(g) === "command" ? `Wants to run ${g.command}` : `Wants to use ${g.tool_name}: ${g.command}`;
      if (g.gate_type === "plan") return "Plan waiting for approval";
      if (g.gate_type === "spawn") return `Wants to start ${g.name} on ${g.host}: ${g.role}`;
      return `Handoff waiting: ${g.from} wants to delegate “${g.instruction}”`;
    }
    case "failed":
    case "lost":
      return s.phase.reason;
    case "working":
    case "starting":
      if (backgroundOnly(s)) return backgroundWords(s.background_running);
      return s.plan.find((p) => p.status === "in_progress")?.content ?? (s.turn?.current_tool ? `Running ${s.turn.current_tool}` : s.turn?.last_tool ? `Ran ${s.turn.last_tool}${s.turn.tool_calls > 1 ? ` · ${s.turn.tool_calls} steps` : ""}` : s.turn?.prompt ?? "Working");
    default:
      return s.last_turn?.reply ?? (s.phase.state === "exited" ? "Session ended" : "Idle");
  }
}

/**
 * The name the user gave the session, else its first prompt (`title`), else the prompt it is
 * working on, else its folder. Never the raw session id.
 */
export function sessionName(s: SessionSnapshot): string {
  const prompt = s.turn?.prompt?.trim().split("\n")[0];
  return s.display_name?.trim() || s.title?.trim() || (prompt ? (prompt.length > 60 ? `${prompt.slice(0, 59)}…` : prompt) : "") || (s.cwd ? `New session in ${basename(s.cwd)}` : "New session");
}

const statCache = new WeakMap<GitSummary, SessionView["stat"]>();
/** Files and lines changed, stable per summary object (rows compare views shallowly). */
export function diffStat(g: GitSummary | null | undefined): SessionView["stat"] {
  if (!g || !g.files) return null;
  const hit = statCache.get(g);
  if (hit !== undefined) return hit;
  const st = { files: g.files, added: g.added, removed: g.removed };
  statCache.set(g, st);
  return st;
}

const NO_GATES: PendingGate[] = [];

/**
 * The status of a session that lives on another node: its gates are answered on that node, so nothing here reads as
 * "Needs you" (it is working there); the other phases keep their meaning.
 */
function statusOf(s: SessionSnapshot, unseen: boolean, elsewhere: boolean): StatusKey {
  // Its phase is a placeholder: nothing is known of it, so it never groups with working or failing sessions.
  if (s.placement === "unknown_elsewhere") return "ended";
  const status = phaseToStatus(shownPhaseState(s), unseen);
  return elsewhere && status === "needs" ? "working" : status;
}

export function buildView(host: HostId, s: SessionSnapshot, mark: SeenMark | undefined, git: GitSummary | null | undefined, workstream: string, stale = false): SessionView {
  const unseen = isUnseenFinish(s, mark);
  const catchingUp = !s.loaded;
  const placement = s.placement ?? "local";
  const elsewhere = placement !== "local";
  const status = statusOf(s, unseen, elsewhere);
  return {
    key: keyOf(host, s),
    host,
    id: s.id,
    name: sessionName(s),
    status: catchingUp && status === "needs" ? "working" : status,
    phase: shownPhaseState(s),
    driver: s.driver,
    project: basename(s.cwd ?? undefined),
    branch: git?.branch ?? "",
    workstream,
    lastMs: s.last_activity_ms,
    cost: shownUsage(s).cost_usd,
    line: catchingUp ? "Catching up" : sessionLine(s),
    stat: diffStat(git),
    unseen,
    gates: catchingUp || elsewhere ? NO_GATES : s.pending_gates,
    cont: continueState(s),
    backgroundOnly: backgroundOnly(s),
    placement,
    onNode: s.node?.hostname ?? "",
    onNodeKey: s.node?.key ?? "",
    moved: s.moved_to ?? null,
    unconfirmed: unconfirmedStop(s),
    stale,
    catchingUp,
  };
}

/** A session stopped on another node whose owner sealed no verdict: continuing it is the user's risk (a takeover). */
export const unconfirmedStop = (s: Pick<SessionSnapshot, "placement" | "continuable" | "not_continuable">): boolean =>
  s.placement === "stopped_elsewhere" && !s.continuable && !s.not_continuable;

/** Whether the session belongs to another node than the one this host serves. */
export const isElsewhere = (v: Pick<SessionView, "placement">): boolean => v.placement !== "local";

/** The trimmed host name, or undefined when the backend named none (it sends no hostname then, never the key). */
function knownHostname(hostname: string | undefined | null): string | undefined {
  const h = hostname?.trim() ?? "";
  return h.length > 0 ? h : undefined;
}

/** Display name for a sibling node: its hostname when the backend names one, else "another machine". */
export function placementNodeLabel(hostname: string | undefined | null): string {
  return knownHostname(hostname) ?? "another machine";
}

/**
 * The short status pill text for a session of another node ("Running", "Stopped", "Unknown", "Continued"); undefined
 * for a local one. The pill column is narrow: the node is named in `placementNote`, never here.
 */
export function placementWords(v: Pick<SessionView, "placement" | "moved">): string | undefined {
  if (v.moved) return "Continued";
  if (v.placement === "elsewhere") return "Running";
  if (v.placement === "stopped_elsewhere") return "Stopped";
  if (v.placement === "unknown_elsewhere") return "Unknown";
  return undefined;
}

/**
 * Where a session of another node is, naming the node, for the row's note line and the session header sub-line; undefined
 * for a local one. The words name where the session is; they never say it is lost or dead.
 */
export function placementNote(v: Pick<SessionView, "placement" | "onNode" | "moved">): string | undefined {
  if (v.moved) return `Continued on ${placementNodeLabel(v.moved.hostname)}`;
  if (v.placement === "elsewhere") return `Runs on ${placementNodeLabel(v.onNode)} — read-only here`;
  if (v.placement === "stopped_elsewhere") return `Stopped on ${placementNodeLabel(v.onNode)}`;
  if (v.placement === "unknown_elsewhere") return `From ${placementNodeLabel(v.onNode)} sharing this home`;
  return undefined;
}

/**
 * Full placement text for the `title` tooltip of the pill and the note: the note; when no hostname is known (so it says
 * "another machine") the machine key follows as "(machine <key>)".
 */
export function placementTitle(v: Pick<SessionView, "placement" | "onNode" | "moved"> & { onNodeKey?: string }): string | undefined {
  const words = placementNote(v);
  if (!words) return undefined;
  if (v.moved) {
    if (knownHostname(v.moved.hostname)) return words;
    const key = v.moved.key?.trim() ?? "";
    return key ? `${words} (machine ${key})` : words;
  }
  if (knownHostname(v.onNode)) return words;
  const key = v.onNodeKey?.trim() ?? "";
  return key ? `${words} (machine ${key})` : words;
}

/**
 * What a session on another node says about why it cannot be controlled here, for the controls that act on the running
 * session (null: nothing blocks them for placement). A stopped one is continued here, so it is not blocked by placement.
 */
export function placementBlock(v: Pick<SessionView, "placement" | "onNode">): string | null {
  // A session from another machine sharing this home, with no record of where it runs: read-only, and nothing says it runs.
  if (v.placement === "unknown_elsewhere") return `From ${placementNodeLabel(v.onNode)} sharing this home — state unknown here`;
  if (v.placement !== "elsewhere") return null;
  return `Runs on ${placementNodeLabel(v.onNode)} — switch node to control`;
}

/**
 * Why the runtime itself stopped a session's process (`ExitSummary.reason`, e.g. "taken over by sharedvm02"), as a sentence
 * for the session's ended notice. A user's stop and every other exit carry no reason, so there is nothing to say.
 */
export function exitReasonWords(reason: string): string {
  const r = reason.trim();
  return r ? r.charAt(0).toUpperCase() + r.slice(1) : r;
}

/**
 * A session continued as a new one (`moved_to`) whose successor this host lists: the successor carries the conversation on,
 * so the stub is not listed. Until the successor arrives the stub stays, saying where the session went.
 */
export const isHiddenStub = (v: Pick<SessionView, "moved">, successorListed: boolean): boolean => !!v.moved && successorListed;

/** Picker options for models the CLI reports; a model shown by its bare id is set in mono. */
export function modelOptions(models: ModelInfo[]): SelectOption[] {
  return models.map((m) => ({ value: m.id, label: m.display_name || m.id, description: m.description, mono: !m.display_name || m.display_name === m.id }));
}

/**
 * The model picker's options and value, exactly as the CLI reports them: the reported current model is selected, and
 * a current model that the list does not name is still offered under its reported id. Nothing is matched, mapped or
 * renamed here; an alias or a resolved id is shown as the agent reports it.
 */
export function modelChoice(s: SessionSnapshot): { value: string | undefined; options: SelectOption[] } {
  const options = modelOptions(s.available_models);
  const cur = s.model ?? undefined;
  if (!cur || options.some((o) => o.value === cur)) return { value: cur, options };
  return { value: cur, options: [{ value: cur, label: cur, mono: true }, ...options] };
}

/**
 * The composer chip for the current model: its short name when the CLI gives one (else the display name), and the
 * full name for the tooltip. The list keeps full names (`modelOptions`). Null when no model is reported.
 */
export function modelChip(s: Pick<SessionSnapshot, "model" | "available_models">): { label: string; full: string } | null {
  const cur = s.model ?? undefined;
  if (!cur) return null;
  const m = s.available_models.find((x) => x.id === cur);
  const full = m?.display_name || cur;
  return { label: m?.short_name || full, full };
}

/**
 * Whether the snapshot reports a field. The snapshot carries no "still arriving" signal, so an absent value is
 * `not_reported` (shown as such), never a guess that it is loading.
 */
export type FieldAvailability = "ready" | "not_reported";

/** Whether the agent has reported any selectable model. */
export const sessionModelsState = (s: Pick<SessionSnapshot, "available_models">): FieldAvailability =>
  s.available_models.length > 0 ? "ready" : "not_reported";

/** Whether the agent has reported any mode. */
export const sessionModesState = (s: Pick<SessionSnapshot, "available_modes">): FieldAvailability =>
  s.available_modes.length > 0 ? "ready" : "not_reported";

/** Whether the agent has reported its CLI version. */
export const sessionVersionState = (s: Pick<SessionSnapshot, "cli_version">): FieldAvailability => (s.cli_version ? "ready" : "not_reported");

export type DriverVersionState =
  | { kind: "ready"; version: string }
  | { kind: "loading" }
  | { kind: "not_reported" }
  | { kind: "not_installed" };

/**
 * State of a driver's CLI version on a host from its inventory entry and link connectedness:
 * distinguishes async probing (`loading`) from `not_installed` or `not_reported`.
 */
export function driverVersionState(
  d: Pick<DriverInventory, "installed" | "version" | "refreshing" | "refreshed_at_ms" | "probes">,
  connected: boolean,
): DriverVersionState {
  if (d.version) return { kind: "ready", version: d.version };
  if (d.installed) {
    const versionProbed = d.probes.some((p) => p.kind === "version");
    if (connected && d.refreshing && !versionProbed) return { kind: "loading" };
    return { kind: "not_reported" };
  }
  if (connected && d.refreshing && !d.refreshed_at_ms) return { kind: "loading" };
  return { kind: "not_installed" };
}
