import { useAppState } from "../../state";
import { Icon } from "../../ui";

/**
 * Marks a gate raised by a subagent (its owner names a call). The name comes from the session's subagent that
 * started under that call; when the session does not list it, the badge says only "Subagent".
 */
export function SubagentOwner({ sessionKey, callId }: { sessionKey: string; callId: string }) {
  const name = useAppState((s) => s.sessions[sessionKey]?.subagents.find((x) => x.call_id === callId)?.name);
  return (
    <span className="gate-owner" data-testid="gate-owner" title="Raised by a subagent">
      <Icon name="sparkle" size="xs" />
      Subagent{name ? <> · <b>{name}</b></> : null}
    </span>
  );
}
