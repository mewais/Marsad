import { memo } from "react";
import type { SessionKey, SessionSnapshot, TaskInfo } from "../../bridge/wire";
import { Elapsed, Icon } from "../../ui";
import { StopTask, stateIcon } from "./SessionWork";
import { backgroundTasks, taskLabel, taskState } from "./tasks";
import { WorkStrip, type StripMemory } from "./WorkStrip";

/**
 * The strip above the composer listing the session's background tasks that are not subagents (subagents are in their own strip).
 * Finished ones stay listed, so the strip says what ran; hidden when the session has none.
 */
export function BackgroundStrip({
  sessionKey,
  snap,
  memory,
  onOpenCall,
}: {
  sessionKey: SessionKey;
  snap: Pick<SessionSnapshot, "tasks" | "subagents">;
  memory: StripMemory;
  /** Shows the tool call that started the task in the transcript. */
  onOpenCall: (callId: string) => void;
}) {
  return (
    <WorkStrip
      testPrefix="background"
      label="Background"
      icon="term"
      noun="background tasks"
      items={backgroundTasks(snap)}
      rowKey={(t) => t.task_id}
      memory={memory}
      renderRow={(t) => <BackgroundRow sessionKey={sessionKey} t={t} onOpenCall={onOpenCall} />}
    />
  );
}

/**
 * One task: its state, what it is and how long it has run (or ran). Its main part is a button that shows the tool call that started
 * it in the transcript; Stop is beside it, while the task runs and the agent can stop it.
 */
const BackgroundRow = memo(function BackgroundRow({ sessionKey, t, onOpenCall }: { sessionKey: SessionKey; t: TaskInfo; onOpenCall: (callId: string) => void }) {
  const st = taskState(t);
  const { icon, cls } = stateIcon(st);
  const label = taskLabel(t);
  const words = (
    <>
      <Icon name={icon} size="sm" spin={t.running} className={cls} />
      <span className="subrow-name mono ell">{t.kind}</span>
      <span className="subrow-desc ell">{t.description ?? ""}</span>
      <span className={`subrow-st ${cls}`} title={st.why}>{st.word}</span>
      <span className="subrow-meta faint tnum">{t.last_tool ? `${t.last_tool} · ` : ""}<Elapsed t={t} /></span>
    </>
  );
  return (
    <div className="subrow" data-testid="background-strip-row" data-running={t.running ? "" : undefined}>
      {t.call_id ? (
        <button type="button" className="subrow-main" aria-label={`Show ${label} in the transcript`} title="Show the call that started it in the transcript" onClick={() => onOpenCall(t.call_id!)}>
          {words}
        </button>
      ) : (
        <div className="subrow-main">{words}</div>
      )}
      <span className="subrow-acts">{t.running ? <StopTask sessionKey={sessionKey} taskId={t.task_id} what={`task ${label}`} /> : null}</span>
    </div>
  );
});
