import type { HostView } from "../../state";
import { disconnectPendingKey, reconnectPendingKey, useActions, usePending, useReach } from "../../state";
import { Button } from "../../ui";

/** The link states in which the hub keeps a host connected or trying: Disconnect stops that. */
const DISCONNECTABLE = new Set(["connecting", "reconnecting", "connected", "failed"]);

/**
 * The one control that stops or starts a remote host's link: "Disconnect" while the hub keeps it up or
 * retries it, "Connect" once it is disconnected. Nothing for the local host, nor in the states where the
 * hub waits for the user (their sign-in button is the control there). Reversible, so no confirmation.
 */
export function LinkToggle({ host, size = "sm" }: { host: HostView; size?: "sm" }) {
  const actions = useActions();
  const reach = useReach();
  const disconnecting = !!usePending(disconnectPendingKey(host.id));
  const connecting = !!usePending(reconnectPendingKey(host.id));
  if (host.link.link !== "remote") return null;
  const state = host.link.state.state;
  if (state === "stopped") {
    return (
      <Button size={size} icon="plug" pending={connecting} blocked={reach} onClick={() => void actions.reconnectHost(host.id, host.name)}>
        Connect
      </Button>
    );
  }
  if (!DISCONNECTABLE.has(state)) return null;
  return (
    <Button size={size} icon="stop" pending={disconnecting} blocked={reach} onClick={() => void actions.disconnectHost(host.id, host.name)}>
      Disconnect
    </Button>
  );
}
