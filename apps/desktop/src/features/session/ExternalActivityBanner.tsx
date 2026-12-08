import { useState } from "react";
import type { SessionSnapshot } from "../../bridge/wire";
import { agoLong } from "../../lib/format";
import { Icon } from "../../ui";

/**
 * The dismissed `external_activity_at` per session, kept for the life of the app so that leaving and
 * coming back to the session does not show the same note again. Not persisted across app restarts.
 * A new value (new outside work) is not dismissed, so the banner reappears for it.
 */
const dismissed = new Map<string, number>();

/**
 * Says the conversation had work done outside Marsad (e.g. in the CLI) before this reconnect. Non-blocking: it
 * only hides when dismissed, and only until `external_activity_at` changes.
 */
export function ExternalActivityBanner({ sessionKey, snap }: { sessionKey: string; snap: SessionSnapshot }) {
  const at = snap.external_activity_at;
  const [, setTick] = useState(0);
  if (at == null || dismissed.get(sessionKey) === at) return null;
  const dismiss = () => {
    dismissed.set(sessionKey, at);
    setTick((n) => n + 1);
  };
  return (
    <div className="banner info sd-external" role="status" data-testid="external-activity">
      <Icon name="clock" size="sm" />
      <div className="bt">
        <span>This conversation was continued outside Marsad ({agoLong(at)}). The new work is shown below.</span>
      </div>
      <button type="button" className="iconbtn sd-external-x" aria-label="Dismiss" title="Dismiss" onClick={dismiss}>
        ×
      </button>
    </div>
  );
}
