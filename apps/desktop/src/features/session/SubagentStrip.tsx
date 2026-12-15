import type { SessionKey, SessionSnapshot } from "../../bridge/wire";
import { SubagentRow } from "./SessionWork";
import { orderSubagents } from "./tasks";
import { WorkStrip, type StripMemory } from "./WorkStrip";

/** The strip above the composer listing the session's subagents. */
export function SubagentStrip({
  sessionKey,
  host,
  id,
  snap,
  selected,
  memory,
}: {
  sessionKey: SessionKey;
  host: string;
  id: string;
  snap: Pick<SessionSnapshot, "subagents" | "capabilities">;
  selected?: string;
  memory: StripMemory;
}) {
  return (
    <WorkStrip
      testPrefix="subagent"
      label="Subagents"
      icon="sub"
      noun="subagents"
      items={orderSubagents(snap.subagents)}
      rowKey={(s) => s.call_id}
      memory={memory}
      renderRow={(s) => (
        <SubagentRow sessionKey={sessionKey} host={host} id={id} s={s} selected={s.call_id === selected} caps={snap.capabilities.subagents} />
      )}
    />
  );
}
