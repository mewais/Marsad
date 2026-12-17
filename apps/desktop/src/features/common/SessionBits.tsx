import { useState } from "react";
import { Button, ConfirmDialog, Icon, Kbd } from "../../ui";
import { sessionKey } from "../../bridge/wire";
import { Link, sessionPath, useNavigate } from "../../router";
import { continuePendingKey, isElsewhere, notContinuableWords, pinPendingKey, placementNodeLabel, reconnectPendingKey, useActions, useHost, usePending, useReach, useSessionReach, useSessionView, type SessionView } from "../../state";

/** Whether the session may be running on another machine that this one cannot see stopping (its owner's copy). */
export const mayRunElsewhere = (v: Pick<SessionView, "placement">): boolean => v.placement === "elsewhere" || v.placement === "unknown_elsewhere";

/**
 * "Continue here anyway": hands over a session that may still run on another machine. Confirmed, it continues the session
 * here with `takeover` and follows `moved_to` like Continue does. A session stopped elsewhere with no verdict on continuing it
 * (`view.unconfirmed`) gets the same forced continue, warned that its conversation may not have been saved. The runtime decides whether the takeover is allowed.
 */
export function ContinueAnywayButton({ view }: { view: SessionView }) {
  const actions = useActions();
  const nav = useNavigate();
  const [asking, setAsking] = useState(false);
  const pending = usePending(continuePendingKey(view.key)) === "pending";
  // Not the session's placement block: that is what this action is for. Only the link to its host can stop it.
  const reach = useReach(view.host);
  const unconfirmed = view.unconfirmed;
  if (!mayRunElsewhere(view) && !unconfirmed) return null;
  const go = async () => {
    setAsking(false);
    const made = await actions.continueSession(view.key, true);
    if (made?.moved_to) nav(sessionPath(view.host, made.moved_to.id));
  };
  const where = view.onNode ? placementNodeLabel(view.onNode) : "another machine";
  return (
    <>
      <Button size="sm" variant={unconfirmed ? "warn" : "ghost"} icon="refresh" pending={pending} blocked={reach} onClick={() => setAsking(true)}>{unconfirmed ? "Continue anyway…" : "Continue here anyway…"}</Button>
      <ConfirmDialog open={asking} title={`Continue ${view.name} here?`} confirmLabel="Continue here" danger pending={pending} onConfirm={() => void go()} onClose={() => setAsking(false)}>
        {unconfirmed
          ? "This node can't confirm the conversation was saved. Continuing resumes it here; if it wasn't saved, the agent will report an error."
          : `This session may still be running on ${where}. Continuing here takes it over: until that machine notices, two agents may work on the same conversation and files. Continue?`}
      </ConfirmDialog>
    </>
  );
}

export function WorkstreamTag({ name }: { name: string }) {
  return (
    <span className="tag ws">
      <Icon name="graph" size="xs" />
      {name}
    </span>
  );
}

export const NewDot = () => <span className="newdot" title="Not seen yet" role="img" aria-label="Not seen yet" />;

export function DiffStat({ stat }: { stat: NonNullable<SessionView["stat"]> }) {
  return (
    <span className="stat mono fs115">
      {stat.files} files <span className="add">+{stat.added}</span> <span className="del">−{stat.removed}</span>
    </span>
  );
}

/**
 * Continue an ended session. Whether it can be is the daemon's verdict on the snapshot (`continuable`):
 * nothing for a session whose process is running, enabled when it can, else disabled with the reason in
 * words (`why`: said next to the button; the session page says it in its own note).
 */
export function ContinueButton({ view, why = false }: { view: SessionView; why?: boolean }) {
  const actions = useActions();
  const nav = useNavigate();
  const blocked = useSessionReach(view);
  const pending = usePending(continuePendingKey(view.key)) === "pending";
  const c = view.cont;
  // Without the owner's verdict only the forced "Continue anyway" (`ContinueAnywayButton`) is offered.
  if (c.kind === "running" || view.unconfirmed) return null;
  const reason = c.kind === "blocked" ? notContinuableWords(c.why) : null;
  // A session stopped on another node continues here as a new session: the reply says which, and that is where to go.
  const continueIt = async () => {
    const made = await actions.continueSession(view.key);
    if (made?.moved_to) nav(sessionPath(view.host, made.moved_to.id));
  };
  return (
    <>
      <Button size="sm" icon="refresh" pending={pending} blocked={blocked} disabled={!!reason} title={reason ?? (view.placement === "stopped_elsewhere" ? "Continue this session on this node" : "Start the agent again, with this session's earlier transcript")} onClick={() => void continueIt()}>{view.placement === "stopped_elsewhere" ? "Continue here" : "Continue"}</Button>
      {why && reason ? <span className="faint small" data-testid="continue-why">{reason}</span> : null}
    </>
  );
}

/**
 * Actions for a failed session: continue it, open its log, ask the agent to fix. Only a session this node runs and owns can be
 * prompted: one of another node (or one continued elsewhere) gets no Ask. Its placement actions (Continue here, Switch node)
 * are the row's placement note, so they are not repeated here.
 */
export function FailedActions({ view }: { view: SessionView }) {
  const actions = useActions();
  const nav = useNavigate();
  const blocked = useSessionReach(view);
  const controllable = !isElsewhere(view) && !view.moved;
  return (
    <>
      {controllable ? <ContinueButton view={view} why /> : null}
      <Button size="sm" variant="ghost" icon="term" onClick={() => nav(sessionPath(view.host, view.id))}>Open log</Button>
      {controllable ? <Button size="sm" variant="ghost" blocked={blocked} onClick={() => void actions.askToFix(view.key, view.line)}>Ask agent to fix</Button> : null}
    </>
  );
}

/** A finished or ended session: what it changed, Continue when it has ended, and (when `seen`) marking it seen. */
export function DoneActions({ view, showStat = true, keys, seen = true }: { view: SessionView; showStat?: boolean; keys?: boolean; seen?: boolean }) {
  const actions = useActions();
  const nav = useNavigate();
  // Seen markers live in the hub's store: only the link to the hub matters, not the session's host.
  const blocked = useReach();
  return (
    <>
      {showStat && view.stat ? <DiffStat stat={view.stat} /> : null}
      <ContinueButton view={view} why />
      <Button size="sm" variant="ghost" icon="file" onClick={() => nav(sessionPath(view.host, view.id, "changes"))}>Review changes</Button>
      {seen ? (
        <Button size="sm" variant="ghost" icon="eye" blocked={blocked} onClick={() => actions.markSeen([view.key])}>
          Mark seen {keys ? <Kbd>Ctrl+E</Kbd> : null}
        </Button>
      ) : null}
    </>
  );
}



/**
 * The successor of a session continued on another node (`view.moved`): a link to it when this host lists it; otherwise the
 * node it runs on, to switch to (`hosts.pin` with that node's key when the host knows it, else a plain reconnect).
 */
export function ContinuedLink({ view }: { view: SessionView }) {
  const actions = useActions();
  const host = useHost(view.host);
  const reach = useReach(view.host);
  const pinPending = usePending(pinPendingKey(view.host)) === "pending";
  const reconnectPending = usePending(reconnectPendingKey(view.host)) === "pending";
  const pending = pinPending || reconnectPending;
  const successor = useSessionView(sessionKey(view.host, view.moved?.id ?? ""));
  const moved = view.moved;
  if (!moved || !host) return null;
  if (successor) return <Link to={sessionPath(view.host, moved.id)}>Open the continued session</Link>;
  const known = host.nodes.some((n) => n.key === moved.key);
  return (
    <Button size="sm" variant="ghost" icon="refresh" pending={pending} blocked={reach} onClick={() => void (known ? actions.pinNode(view.host, moved.key, host.name) : actions.reconnectHost(view.host, host.name))}>
      on {placementNodeLabel(moved.hostname)} — switch node
    </Button>
  );
}

/**
 * Switch the host to the node this session lives on (`hosts.pin` with its key), for a session that runs elsewhere. When the
 * host has no address for that node, it says so instead.
 */
export function SwitchNodeButton({ view, label }: { view: SessionView; label?: string }) {
  const actions = useActions();
  const host = useHost(view.host);
  const reach = useReach(view.host);
  const pending = usePending(pinPendingKey(view.host)) === "pending";
  if (view.placement !== "elsewhere" || !host) return null;
  // Only a node the hub has connected to (an address on record) can be switched to; any other is just a machine sharing the home.
  const node = host.nodes.find((n) => n.key === view.onNodeKey && !!n.address);
  if (!node) return <span className="faint small" data-testid="node-unreachable">On another machine sharing this home — read-only here</span>;
  return (
    <Button size="sm" icon="refresh" pending={pending} blocked={reach} onClick={() => void actions.pinNode(view.host, view.onNodeKey, host.name)}>
      {label ?? `Switch to ${placementNodeLabel(view.onNode)}`}
    </Button>
  );
}
