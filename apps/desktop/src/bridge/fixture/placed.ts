import { SPECS, type Spec } from "./sessions";

/**
 * Sessions that live on another node of the host `hz` (a login-node cluster): one running on `narval2`, read-only here, and one
 * stopped on `narval`, whose transcript is readable and which can be continued here. Opt in with `quietBackend({ specs: [...SPECS,
 * ...PLACED_SPECS] })`, or `applyPlaced()`, so the default fixture keeps its sessions.
 */
export const PLACED_SPECS: Spec[] = [
  {
    n: 60, name: "narval-training-sweep", driver: "claude", host: "hz", proj: "marsad", branch: "exp/lr-sweep", agoMin: 2, cost: 0.9, kind: "working",
    line: "Running the learning-rate sweep on narval2", placement: "elsewhere", node: { key: "narval2", hostname: "narval2" },
  },
  {
    n: 61, name: "narval-bench-notes", driver: "codex", host: "hz", proj: "ledgerline", branch: "perf/bench-notes", agoMin: 30, cost: 0.4, kind: "idle",
    line: "Finished on narval at 09:14 · seen", placement: "stopped_elsewhere", node: { key: "narval", hostname: "narval" },
  },
];

export function applyPlaced() {
  for (const s of PLACED_SPECS) if (!SPECS.some((x) => x.n === s.n)) SPECS.push(s);
}
