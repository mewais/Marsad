import type { ModelUsage, ResumeCommand, SessionSnapshot } from "../../bridge/wire";
import { commandLine } from "../../lib/commandLine";
import { clockTime, compactNumber, money } from "../../lib/format";
import { useDriver } from "../../state";
import { CopyButton } from "../../ui";
import { usageSummary } from "./usage";
import "./SessionFacts.css";

/**
 * The short name of a model id: the part after its last "/" (`amd-openai/gpt-5.1-codex-max` → `gpt-5.1-codex-max`). An id
 * with no "/" is its own short name. The full id stays in the row's tooltip.
 */
export function shortModelId(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1) || id;
}

function tokensText(input: number, output: number): string {
  return `${compactNumber(input)} in / ${compactNumber(output)} out`;
}

/**
 * Per-model rows of a usage figure: the short model name (full id and tokens on hover) and its cost, or its tokens for
 * an agent that reports no cost. A row that is the whole figure (one model did it all) shows only the name: its value
 * is the figure right above it.
 */
function ModelRows({ rows, whole, money: withCost, testId }: { rows: [string, ModelUsage][]; whole: { cost: number; input: number; output: number }; money: boolean; testId: string }) {
  if (!rows.length) return null;
  const isWhole = (x: ModelUsage) => rows.length === 1 && x.cost_usd === whole.cost && x.input_tokens === whole.input && x.output_tokens === whole.output;
  return (
    <>
      <div className="faint small">{withCost ? "Cost by model" : "Tokens by model"}</div>
      <dl className="kvl model-costs" data-testid={testId}>
        {rows.map(([m, x]) => (
          <div key={m} className="contents">
            <dt className="mono model-costs-name" data-testid="side-model-name" title={`${m} · ${tokensText(x.input_tokens, x.output_tokens)}`}>{shortModelId(m) || "unknown model"}</dt>
            <dd className="model-costs-price">
              {isWhole(x) ? null : withCost ? <>{money(x.cost_usd)}{x.estimated ? <span className="faint"> (est.)</span> : null}</> : tokensText(x.input_tokens, x.output_tokens)}
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

/**
 * How to open this conversation in the user's own program: the command the daemon gave (its `argv`, quoted for reading and
 * pasting) and the folder to run it from, each with a copy button. Never built here; shown only when the daemon has it.
 */
function OwnTerminal({ cmd }: { cmd: ResumeCommand }) {
  const line = commandLine(cmd.argv);
  return (
    <div data-testid="side-own-terminal">
      <h4>Open in your own terminal</h4>
      <div className="own">
        <div className="own-row"><code className="mono" data-testid="own-command">{line}</code><CopyButton text={line} label="Copy the command" /></div>
        <div className="faint small">Run it in this folder</div>
        <div className="own-row"><code className="mono" data-testid="own-folder">{cmd.cwd}</code><CopyButton text={cmd.cwd} label="Copy the folder" /></div>
        <p className="faint small">This opens the same conversation in the agent’s own program. The agent’s own session list may not show conversations started by other tools.</p>
      </div>
    </div>
  );
}

/**
 * The session sidebar's facts: model, mode, cost, context window, tokens and cache, cost per
 * model. Everything comes from the snapshot, so it is as live as the snapshot is.
 */
export function SessionFacts({ snap }: { snap: SessionSnapshot }) {
  const drv = useDriver(snap.driver);
  const name = drv?.displayName ?? snap.driver;
  const u = usageSummary(snap);
  const ctx = u.contextPct == null ? null : Math.round(u.contextPct);
  return (
    <>
      <div>
        <h4>Session</h4>
        <dl className="kvl">
          <dt>Model</dt><dd className="mono">{snap.model ?? "n/a"}</dd>
          <dt>Mode</dt><dd>{snap.available_modes.find((m) => m.id === snap.mode)?.label ?? snap.mode ?? "n/a"}</dd>
          <dt>Context window</dt>
          <dd data-testid="side-context">
            {ctx == null ? <span className="faint">not reported</span> : (
              <span className="ctx">
                <span className="bar ctxbar" role="meter" aria-label="Context window used" aria-valuenow={ctx} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${Math.min(100, ctx)}%` }} /></span>
                <span>{ctx}%</span>
              </span>
            )}
          </dd>
          <dt>Tokens in / out</dt>
          <dd data-testid="side-tokens">{u.reportsUsage ? `${compactNumber(u.promptTokens)} / ${compactNumber(u.outputTokens)}` : <span className="faint">{name} does not report usage</span>}</dd>
          {u.reportsUsage ? (
            <>
              <dt>Cache hits</dt><dd data-testid="side-cache">{u.cachePct}%</dd>
              <dt>Written to cache</dt><dd>{compactNumber(u.cacheWrittenTokens)}</dd>
            </>
          ) : null}
          <dt>Started</dt><dd>{clockTime(snap.created_at_ms)}</dd>
        </dl>
      </div>
      <section aria-labelledby="side-total-title" className="usage-block">
        <h4 id="side-total-title">Total</h4>
        <dl className="kvl">
          <dt>{u.reportsCost ? "Cost so far" : "Tokens in / out"}</dt>
          <dd data-testid="side-cost">
            {u.reportsCost ? <><span>{money(u.cost)}</span> <span className="faint">· {u.turns} turn{u.turns === 1 ? "" : "s"}</span></>
              : u.reportsUsage ? tokensText(u.promptTokens, u.outputTokens)
              : <span className="faint">{name} does not report cost</span>}
          </dd>
        </dl>
        <ModelRows rows={u.perModel} whole={{ cost: snap.usage.cost_usd, input: snap.usage.input_tokens, output: snap.usage.output_tokens }} money={u.reportsCost} testId="side-per-model" />
      </section>
      {u.run ? (
        <section aria-labelledby="side-run-title" className="usage-block">
          <h4 id="side-run-title">This run</h4>
          <dl className="kvl">
            <dt>{u.reportsCost ? "Cost" : "Tokens in / out"}</dt>
            <dd data-testid="side-run-cost">{u.reportsCost ? money(u.run.cost) : tokensText(u.run.inputTokens, u.run.outputTokens)}</dd>
          </dl>
          <ModelRows rows={u.run.perModel} whole={{ cost: u.run.cost, input: u.run.inputTokens, output: u.run.outputTokens }} money={u.reportsCost} testId="side-run-per-model" />
        </section>
      ) : null}
      {snap.resume_command ? <OwnTerminal cmd={snap.resume_command} /> : null}
    </>
  );
}
