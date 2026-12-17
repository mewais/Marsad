import type { ModelUsage, SessionSnapshot, Usage } from "../../bridge/wire";
import { shownUsage } from "../../lib/shownUsage";

/**
 * Share of the prompt tokens that came from the provider's cache, in whole percent:
 * `cache_read / (input + cache_read + cache_creation)`. The three are the prompt's disjoint parts
 * (uncached, served from cache, written to cache), so the denominator is every prompt token the
 * model was given; tokens written to the cache count as a miss, not a hit.
 */
export function cachePercent(u: Pick<Usage, "input_tokens" | "cache_read_tokens" | "cache_creation_tokens">): number {
  const prompt = u.input_tokens + u.cache_read_tokens + u.cache_creation_tokens;
  return prompt ? Math.round((u.cache_read_tokens / prompt) * 100) : 0;
}

export interface UsageSummary {
  /** The agent reports cost / token counts at all (`capabilities`): otherwise the figures below are zeros, not facts. */
  reportsCost: boolean;
  reportsUsage: boolean;
  cost: number;
  turns: number;
  /** Every prompt token: uncached + read from cache + written to cache. */
  promptTokens: number;
  outputTokens: number;
  cacheWrittenTokens: number;
  cachePct: number;
  /** `null`: the agent does not report it. */
  contextPct: number | null;
  /** The whole conversation's cost and tokens per model (every generation, subagents included). */
  perModel: [string, ModelUsage][];
  /**
   * This run (the current process generation, since the last continue or resume), or `null` while it is the whole
   * conversation: a run that is the total adds nothing to show.
   */
  run: RunSummary | null;
}

export interface RunSummary {
  cost: number;
  inputTokens: number;
  outputTokens: number;
  perModel: [string, ModelUsage][];
}

/** This run's figures, unless they are the conversation's (nothing carried from earlier generations). */
function runSummary(snap: SessionSnapshot): RunSummary | null {
  const run = snap.run_usage;
  const total = snap.usage;
  if (!run) return null;
  const same = run.cost_usd === total.cost_usd && run.input_tokens === total.input_tokens && run.output_tokens === total.output_tokens;
  if (same) return null;
  return { cost: run.cost_usd, inputTokens: run.input_tokens, outputTokens: run.output_tokens, perModel: Object.entries(snap.run_usage_by_model ?? {}) };
}

/** Every usage figure of a session in one place: the session sidebar and the header both read it. */
export function usageSummary(snap: SessionSnapshot): UsageSummary {
  const u = shownUsage(snap);
  return {
    reportsCost: snap.capabilities.cost,
    reportsUsage: snap.capabilities.usage,
    cost: u.cost_usd,
    turns: snap.turns_completed,
    promptTokens: u.input_tokens + u.cache_read_tokens + u.cache_creation_tokens,
    outputTokens: u.output_tokens,
    cacheWrittenTokens: u.cache_creation_tokens,
    cachePct: cachePercent(u),
    contextPct: snap.context_pct ?? null,
    perModel: Object.entries(snap.usage_by_model ?? {}),
    run: runSummary(snap),
  };
}
