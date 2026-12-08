import type { GateRequest } from "../bridge/wire";

/**
 * How a permission gate reads, from the driver's typed `kind` of the tool call (no tool-name table, no look into
 * `raw_input`): an execution is a command, a question with options is a question (its "command" is the question text),
 * and any other tool call (edit a file, fetch a URL…) is a tool.
 */
type Perm = Extract<GateRequest, { gate_type: "permission" }>;
export type PermissionKind = "command" | "question" | "tool";


export function permissionKind(g: Perm): PermissionKind {
  return g.kind === "execute" ? "command" : g.kind === "question" ? "question" : "tool";
}

/** Headline: "Run a shell command" / "Question" / "Use <tool>". */
export function permissionTitle(g: Perm): string {
  const k = permissionKind(g);
  return k === "command" ? "Run a shell command" : k === "question" ? "Question" : `Use ${g.tool_name}`;
}

/** One-line form: `{ prefix, text }`, e.g. "Run" + "pnpm test"; a question has no prefix. */
export function permissionLine(g: Perm): { prefix: string; text: string; code: boolean } {
  const k = permissionKind(g);
  if (k === "command") return { prefix: "Run ", text: g.command, code: true };
  if (k === "question") return { prefix: "", text: g.command, code: false };
  return { prefix: `${g.tool_name}: `, text: g.command, code: true };
}

/** Short label for lists (session side panel). */
export function permissionShort(g: Perm, max = 28): string {
  const l = permissionLine(g);
  const t = l.text.length > max ? `${l.text.slice(0, max - 1)}…` : l.text;
  return `${l.prefix}${t}`;
}

/** What a gate asked for, as a phrase to put a sentence about its ending on ("the request to start scout"). */
export function gateWhat(g: GateRequest): string {
  switch (g.gate_type) {
    case "spawn":
      return `the request to start ${g.name}`;
    case "handoff":
      return `the handoff from ${g.from} to ${g.to}`;
    case "question":
      return "the agent’s question";
    case "plan":
      return "the plan waiting for approval";
    default:
      return "the agent’s request";
  }
}
