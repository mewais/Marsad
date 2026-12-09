import type { SessionSnapshot, Usage } from "../bridge/wire";

/**
 * The usage a session shows, decided once for every surface (header, sidebar, inbox, graph): the agent's own
 * figures, never a total Marsad adds up.
 *
 * `usage` is the agent's cumulative total as of its last completed turn. `live_usage` is the agent's latest live
 * report, which only runs ahead of that total while a turn is running; once the turn completes, `usage` carries the
 * settled figure. So the live report is shown while `turn` is set, and the snapshot's `usage` otherwise. Nothing
 * here compares the two numbers: the wire does not say which one is newer.
 */
export function shownUsage(snap: Pick<SessionSnapshot, "usage" | "live_usage" | "turn">): Usage {
  return snap.turn && snap.live_usage ? snap.live_usage : snap.usage;
}
