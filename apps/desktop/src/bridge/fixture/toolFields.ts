import type { AgentEvent, JsonValue, ToolKind } from "../wire";

/**
 * Fixture-only: the typed fields a Wasit driver sends with a tool call (`summary`, `kind`, `locations`, and a subagent's
 * `subagent_type` and `description`). The fixture plays the driver, so the per-tool knowledge lives here, not in Marsad.
 */
type Fields = { summary?: string; kind: ToolKind; locations?: string[]; subagent_type?: string; description?: string };

const str = (v: JsonValue | undefined): string | undefined => (typeof v === "string" && v ? v : undefined);

/** What the driver reports for a call of `name` with `input`, as the CLI's tool names map to Wasit's kinds. */
export function driverFields(name: string, input: JsonValue): Fields {
  const o = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, JsonValue>;
  switch (name) {
    case "Bash":
    case "shell":
      return { kind: "execute", summary: str(o.command) ?? str(o.description) };
    case "Read":
      return { kind: "read", summary: str(o.file_path), locations: str(o.file_path) ? [o.file_path as string] : [] };
    case "Edit":
    case "MultiEdit":
      return { kind: "edit", summary: str(o.file_path), locations: str(o.file_path) ? [o.file_path as string] : [] };
    case "Write":
      return { kind: "write", summary: str(o.file_path), locations: str(o.file_path) ? [o.file_path as string] : [] };
    case "Grep":
    case "Glob":
      return { kind: "search", summary: str(o.pattern) ? `"${o.pattern}"${str(o.path) ? ` in ${o.path}` : ""}` : undefined, locations: str(o.path) ? [o.path as string] : [] };
    case "WebFetch":
      return { kind: "fetch", summary: str(o.url) };
    case "Task":
    case "Agent":
      return { kind: "subagent", summary: str(o.description), subagent_type: str(o.subagent_type), description: str(o.description) };
    default:
      return { kind: "other" };
  }
}

/** The event with its tool call's typed fields filled in (a call that already carries them is left as it is). */
export function withToolFields(e: AgentEvent): AgentEvent {
  if (e.type === "scoped") return { ...e, event: withToolFields(e.event) };
  if (e.type === "history") return { ...e, event: withToolFields(e.event) };
  if (e.type !== "tool_call_started" || e.summary !== undefined || e.kind !== undefined) return e;
  const f = driverFields(e.name, e.input);
  return { ...e, summary: f.summary, kind: f.kind, locations: f.locations ?? [], subagent_type: f.subagent_type, description: f.description };
}
