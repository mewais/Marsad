import { Fragment, useId, useState, type ReactNode } from "react";
import { Icon, Segmented, type IconName } from "../../ui";

export type StripFilter = "active" | "finished" | "all";

const FILTERS: { value: StripFilter; label: string }[] = [
  { value: "active", label: "Active" },
  { value: "finished", label: "Finished" },
  { value: "all", label: "All" },
];

/** The open and filter state of a strip, kept by its owner so it survives the strip's re-renders (`null` filter: the default). */
export interface StripMemory {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  filter: StripFilter | null;
  onFilterChange: (filter: StripFilter) => void;
}

export function useStripMemory(): StripMemory {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<StripFilter | null>(null);
  return { open, onOpenChange: setOpen, filter, onFilterChange: setFilter };
}

/**
 * The expandable strip directly above the composer that lists one kind of the session's work (subagents, background tasks).
 * Hidden when there is none; collapsed by default to a single summary line; the filter defaults to Active while any are
 * running and to All otherwise. The rows are the caller's: `items` in the order to list them.
 */
export function WorkStrip<T extends { running: boolean }>({
  testPrefix,
  label,
  icon,
  noun,
  items,
  rowKey,
  memory,
  renderRow,
}: {
  /** The prefix of the strip's test ids: `<prefix>-strip`, `<prefix>-strip-toggle`, `<prefix>-strip-list`, `<prefix>-strip-empty`. */
  testPrefix: string;
  /** The strip's name: its section label, its summary's first word, and the filter's group label. */
  label: string;
  /** The icon when nothing is running (a running count shows the spinning working icon instead). */
  icon: IconName;
  /** What the strip lists, plural, for the empty note ("No active subagents."). */
  noun: string;
  items: readonly T[];
  rowKey: (item: T) => string;
  memory: StripMemory;
  renderRow: (item: T) => ReactNode;
}) {
  const panelId = useId();
  if (!items.length) return null;

  const working = items.filter((i) => i.running).length;
  const finished = items.length - working;
  const filter: StripFilter = memory.filter ?? (working > 0 ? "active" : "all");
  const visible = filter === "active" ? items.filter((i) => i.running) : filter === "finished" ? items.filter((i) => !i.running) : items;
  const { open, onOpenChange } = memory;

  return (
    <section className="substrip-wrap" aria-label={label}>
      <div className="substrip" data-testid={`${testPrefix}-strip`} data-open={open ? "" : undefined}>
        <div className="substrip-head">
          <button
            type="button"
            className="substrip-toggle plainbtn"
            data-testid={`${testPrefix}-strip-toggle`}
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => onOpenChange(!open)}
          >
            <Icon name={open ? "chev" : "chevr"} size="xs" className="faint" />
            <Icon name={working > 0 ? "working" : icon} size="sm" spin={working > 0} className={working > 0 ? "c-working" : "faint"} />
            <span className="substrip-summary ell">
              <b className="fg">{label}</b>
              {working > 0 ? <>{" · "}<span className="c-working tnum">{working} working</span></> : null}
              {finished > 0 ? <>{" · "}<span className="faint tnum">{finished} finished</span></> : null}
            </span>
          </button>
          {open ? <Segmented<StripFilter> label={`Filter ${noun}`} value={filter} onChange={memory.onFilterChange} options={FILTERS} /> : null}
        </div>
        {open ? (
          <div id={panelId} className="substrip-list" data-testid={`${testPrefix}-strip-list`}>
            {visible.length ? (
              visible.map((item) => <Fragment key={rowKey(item)}>{renderRow(item)}</Fragment>)
            ) : (
              <div className="substrip-empty faint" data-testid={`${testPrefix}-strip-empty`}>
                {`No ${filter === "active" ? "active" : "finished"} ${noun}.`}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
