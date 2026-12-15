import { toast } from "../../../ui/toast";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage, isLimitReached, type Api } from "../../../bridge/api";
import { splitKey, type HostId, type PtyInfo } from "../../../bridge/wire";
import { useApi, useReach } from "../../../state";
import { Button, ConfirmDialog, EmptyState, Icon } from "../../../ui";
import { openExternal } from "../SafeLink";
import { terminalKeyHandler, type TerminalKeyActions } from "./terminalKeys";

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** The size asked for when this tab starts a shell; the real size is sent as soon as the terminal is attached. */
const START_COLS = 100;
const START_ROWS = 30;
/** The host's `MAX_SESSION_TERMINALS`: only used to word its `limit_reached` refusal. */
const MAX_TABS = 8;

/** This session's terminals in tab order: oldest first, as the host lists them. */
const sessionTerms = (all: PtyInfo[], session: string) =>
  all.filter((p) => p.session === session).sort((a, b) => a.created_at_ms - b.created_at_ms || a.id.localeCompare(b.id));

/** `loading`: asking the host; `starting`: the session had none and one is being started; `ready`: the list is the host's; `error`: it could not be asked. */
type Phase = { kind: "loading" } | { kind: "starting" } | { kind: "ready" } | { kind: "error"; message: string };

/**
 * Terminal tab: the session's terminals on its host (`pty.*`), one tab each. The host keeps them:
 * opening this tab lists them (starting one only when the session has none), leaving it detaches.
 * Only the active terminal is attached (one xterm, one output subscription); switching reattaches
 * with the host's replay. "+" starts another, × closes one; an exited shell stays as a tab until closed.
 */
export function TerminalTab({ sessionKey }: { sessionKey: string }) {
  const { host, id } = splitKey(sessionKey);
  const api = useApi();
  const reach = useReach(host);
  const [terms, setTerms] = useState<PtyInfo[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [note, setNote] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  /** Bumped to reattach the active pane (after its stream was lost). */
  const [gen, setGen] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  /** Ask the host for the session's terminals; `start`: start one when there is none. `prefer`: the tab to show. */
  const load = useCallback(
    async (start: boolean, prefer?: string) => {
      try {
        let mine = sessionTerms(await api.pty.list(host), id);
        if (!mounted.current) return;
        if (!mine.length && start) {
          setPhase({ kind: "starting" });
          // Not closed when this tab is left meanwhile: it is the session's terminal, and the next visit attaches to it.
          const started = await api.pty.start(host, { target: { session: id }, cols: START_COLS, rows: START_ROWS, new: false });
          if (!mounted.current) return;
          // It had none: the started one is the whole list.
          mine = [started.pty];
          prefer = started.pty.id;
        }
        setTerms(mine);
        setActive((cur) => (prefer && mine.some((p) => p.id === prefer) ? prefer : cur && mine.some((p) => p.id === cur) ? cur : mine[0]?.id ?? null));
        setPhase({ kind: "ready" });
      } catch (e) {
        if (mounted.current) setPhase({ kind: "error", message: errorMessage(e) });
      }
    },
    [api, host, id],
  );

  useEffect(() => {
    setPhase({ kind: "loading" });
    void load(true);
  }, [load]);

  const addTab = async () => {
    if (adding) return;
    setNote(null);
    setAdding(true);
    try {
      const started = await api.pty.start(host, { target: { session: id }, cols: START_COLS, rows: START_ROWS, new: true });
      if (mounted.current) await load(false, started.pty.id);
    } catch (e) {
      if (!mounted.current) return;
      if (isLimitReached(e)) {
        setNote(`This session already has ${MAX_TABS} terminals: close one to open another.`);
        // Some may have been opened elsewhere: show what the host has.
        void load(false);
      }
      else toast({ tone: "err", title: "Could not open a terminal", detail: errorMessage(e) });
    } finally {
      if (mounted.current) setAdding(false);
    }
  };

  const doClose = async (pty: string) => {
    setNote(null);
    setClosing(pty);
    try {
      await api.pty.close(host, pty);
    } catch (e) {
      if (!mounted.current) return;
      toast({ tone: "err", title: "Could not close the terminal", detail: errorMessage(e) });
      // What became of it is the host's to say: reattach rather than guess.
      setGen((g) => g + 1);
    } finally {
      if (mounted.current) setClosing(null);
    }
    if (!mounted.current) return;
    // The neighbour takes the closed tab's place; what is left is the host's to say.
    const i = terms.findIndex((p) => p.id === pty);
    const next = terms.filter((p) => p.id !== pty)[Math.max(0, i - 1)]?.id;
    await load(false, active === pty ? next : active ?? undefined);
  };

  /** × on a tab: an exited shell closes at once; a live one asks first. */
  const closeTab = (pty: string) => {
    const t = terms.find((p) => p.id === pty);
    if (t?.exited) void doClose(pty);
    else setConfirm(pty);
  };

  const switchTab = (dir: -1 | 1) => {
    if (terms.length < 2) return;
    const i = terms.findIndex((p) => p.id === active);
    setActive(terms[(i + dir + terms.length) % terms.length].id);
  };

  const onExit = useCallback((pty: string, code: number | null) => {
    setTerms((l) => l.map((p) => (p.id === pty ? { ...p, exited: true, exit_code: code } : p)));
  }, []);
  const onTitle = useCallback((pty: string, title: string) => setTitles((t) => ({ ...t, [pty]: title })), []);
  const reattach = () => {
    setGen((g) => g + 1);
    void load(false);
  };

  /** The pane's key chords act on the tab strip as it is now, without reattaching the pane when it changes. */
  const keys = useRef<TerminalKeyActions>({ copy: () => undefined, find: () => undefined, newTab: () => undefined, closeTab: () => undefined, switchTab: () => undefined });
  keys.current = { ...keys.current, newTab: () => void addTab(), closeTab: () => active && closeTab(active), switchTab };

  if (phase.kind === "error")
    return (
      <div className="placeholder">
        <EmptyState icon="term" title="Terminal not available" action={<Button size="sm" icon="refresh" onClick={() => { setPhase({ kind: "loading" }); void load(true); }}>Try again</Button>}>
          {phase.message}
        </EmptyState>
      </div>
    );
  if (phase.kind === "ready" && !terms.length)
    return (
      <div className="placeholder">
        <EmptyState icon="term" title="No terminal is open" action={<Button size="sm" variant="primary" icon="term" blocked={reach} onClick={() => { setPhase({ kind: "starting" }); void load(true); }}>Open a new terminal</Button>}>
          The shell and anything that was running in it have ended.
        </EmptyState>
      </div>
    );
  const current = terms.find((p) => p.id === active) ?? null;
  return (
    <div className="termwrap">
      {phase.kind !== "ready" ? (
        <div className="faint term-status" role="status">
          {phase.kind === "loading" ? "Looking for this session's terminal on the host…" : "Starting a shell on the host…"}
        </div>
      ) : (
        <div className="term-tabs">
          <div className="tabs-list" role="tablist" aria-label="Terminals">
            {terms.map((p) => {
              const label = labelOf(terms, titles, p.id);
              return (
                <span key={p.id} className="term-tab">
                  <button role="tab" type="button" aria-selected={p.id === active} tabIndex={p.id === active ? 0 : -1} title={label} onClick={() => setActive(p.id)}>
                    <span className={p.exited ? "faint" : undefined}>{label}{p.exited ? " (exited)" : ""}</span>
                  </button>
                  <button type="button" className="term-tab-x" aria-label={`Close ${label}`} disabled={closing === p.id} onClick={() => closeTab(p.id)}>×</button>
                </span>
              );
            })}
            <button type="button" className="term-tab-add" aria-label="New terminal" title="New terminal (Ctrl+Shift+T)" disabled={adding || !!reach} onClick={() => void addTab()}>+</button>
          </div>
          {note ? <span className="faint term-note" role="alert">{note}</span> : null}
        </div>
      )}
      {current ? (
        <TerminalPane
          key={`${current.id}:${gen}`}
          api={api}
          host={host}
          info={current}
          reach={reach}
          closing={closing === current.id}
          keys={keys}
          onExit={onExit}
          onTitle={onTitle}
          onClose={() => closeTab(current.id)}
          onReattach={reattach}
        />
      ) : null}
      <ConfirmDialog
        open={confirm != null}
        title="Close this terminal?"
        confirmLabel="Close terminal"
        danger
        onConfirm={() => {
          const pty = confirm;
          setConfirm(null);
          if (pty) void doClose(pty);
        }}
        onClose={() => setConfirm(null)}
      >
        <p>The shell and anything running in it will be ended. Marsad cannot tell whether something is still running there.</p>
      </ConfirmDialog>
    </div>
  );
}

/** The shell's own title when it set one, else "Terminal N" by position. */
function labelOf(terms: PtyInfo[], titles: Record<string, string>, pty: string): string {
  return titles[pty] || `Terminal ${terms.findIndex((p) => p.id === pty) + 1}`;
}

/** What the pane knows of its stream: `live`, the shell `exited` (scrollback stays), or the stream was `lost` without an exit. */
type PaneState = { kind: "attaching" } | { kind: "live" } | { kind: "exited"; code: number | null } | { kind: "lost"; message: string };

interface PaneProps {
  api: Api;
  host: HostId;
  info: PtyInfo;
  reach: string | null;
  closing: boolean;
  keys: React.MutableRefObject<TerminalKeyActions>;
  onExit: (pty: string, code: number | null) => void;
  onTitle: (pty: string, title: string) => void;
  onClose: () => void;
  onReattach: () => void;
}

/** One attached terminal: xterm.js on the host's output from the start of its scrollback, input and size sent while live. */
function TerminalPane({ api, host, info, reach, closing, keys, onExit, onTitle, onClose, onReattach }: PaneProps) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<PaneState>(info.exited ? { kind: "exited", code: info.exit_code ?? null } : { kind: "attaching" });
  const [find, setFind] = useState<{ open: boolean; q: string }>({ open: false, q: "" });
  const [note, setNote] = useState<string | null>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const xt = useRef<{ term: import("@xterm/xterm").Terminal; search: import("@xterm/addon-search").SearchAddon } | null>(null);
  /** The one gate for what goes to the shell: set by the host's answers and events, never by what was rendered. */
  const gate = useRef({ live: false, reach: null as string | null });
  gate.current.reach = reach;
  // What the host said when this pane attached: later changes (this pane's own exit) must not reattach it.
  const [initial] = useState(info);
  const ptyId = initial.id;
  const startedExited = initial.exited;
  const startCode = initial.exit_code ?? null;
  const startCwd = initial.cwd;

  const copy = () => {
    const term = xt.current?.term;
    if (!term?.hasSelection()) return;
    navigator.clipboard.writeText(term.getSelection()).catch((e) => setNote(`Could not copy to the clipboard: ${errorMessage(e)}`));
  };
  const paste = () => {
    const term = xt.current?.term;
    if (!term) return;
    // `paste` brackets the text when the shell asked for bracketed paste; it reaches the shell through `onData`.
    navigator.clipboard
      .readText()
      .then((t) => {
        setNote(null);
        term.paste(t);
      })
      .catch((e) => setNote(`Could not read the clipboard: ${errorMessage(e)}`));
  };
  keys.current.copy = copy;
  keys.current.find = () => {
    setFind((f) => ({ ...f, open: true }));
    // Focus once the bar is rendered.
    setTimeout(() => {
      findInput.current?.focus();
      findInput.current?.select();
    }, 0);
  };

  useEffect(() => {
    let disposed = false;
    const cleanup: (() => void)[] = [];
    gate.current.live = false;
    (async () => {
      const { createTerminal } = await import("./xterm");
      if (disposed || !box.current) return;
      const { term, fit, search } = createTerminal(box.current, {
        theme: { background: css("--sunken"), foreground: css("--fg"), cursor: css("--accent") },
        openLink: (url) => void openExternal(api, url),
      });
      xt.current = { term, search };
      cleanup.push(() => {
        xt.current = null;
        term.dispose();
      });
      term.attachCustomKeyEventHandler(terminalKeyHandler(() => keys.current));
      const title = term.onTitleChange((t) => onTitle(ptyId, t));
      cleanup.push(() => title.dispose());
      let over = startedExited;
      gate.current.live = !startedExited;
      setState(startedExited ? { kind: "exited", code: startCode } : { kind: "live" });
      const off = api.pty.output(
        host,
        ptyId,
        0,
        (e) => {
          // `data` is the raw terminal bytes, base64 (marsad-proto `PtyEvent::Output`).
          if (e.kind === "output") return term.write(base64Bytes(e.data));
          over = true;
          gate.current.live = false;
          setState({ kind: "exited", code: e.code ?? null });
          onExit(ptyId, e.code ?? null);
        },
        (end) => {
          // After `exited` the end is expected; anything else is the host or the link.
          if (over) return;
          gate.current.live = false;
          setState({ kind: "lost", message: end ? errorMessage(end) : "The host ended the terminal's output." });
        },
      );
      cleanup.push(off);
      // Keystrokes go out strictly in order: one request at a time, typed-ahead input coalesced
      // (concurrent requests may be served out of order). Only to a terminal the host said is live.
      let pending = "";
      let sending = false;
      const flush = async () => {
        if (sending) return;
        sending = true;
        while (pending && !disposed) {
          const chunk = pending;
          pending = "";
          if (!gate.current.live || gate.current.reach) continue;
          await api.pty.input(host, ptyId, chunk).catch((e) => toast({ tone: "err", title: "Could not send input to the terminal", detail: errorMessage(e) }));
        }
        sending = false;
      };
      const sub = term.onData((d) => {
        if (!gate.current.live || gate.current.reach) return;
        pending += d;
        void flush();
      });
      cleanup.push(() => sub.dispose());
      // The size follows the box; the host is told once attached and on every change after.
      const resize = () => {
        fit.fit();
        if (!gate.current.live || gate.current.reach) return;
        api.pty.resize(host, ptyId, term.cols, term.rows).catch((e) => toast({ tone: "err", title: "Could not resize the terminal", detail: errorMessage(e) }));
      };
      const ro = new ResizeObserver(resize);
      ro.observe(box.current);
      cleanup.push(() => ro.disconnect());
      resize();
      if (!startedExited) term.focus();
    })().catch((e) => {
      if (!disposed) setState({ kind: "lost", message: errorMessage(e) });
    });
    return () => {
      disposed = true;
      gate.current.live = false;
      cleanup.splice(0).reverse().forEach((c) => c());
    };
  }, [api, host, ptyId, startedExited, startCode, keys, onExit, onTitle]);

  // Once the user closed it, nothing more goes to the shell (a refused close reattaches the pane).
  useEffect(() => {
    if (closing) gate.current.live = false;
  }, [closing]);

  const runFind = (back: boolean) => {
    const s = xt.current?.search;
    if (!s || !find.q) return;
    if (back) s.findPrevious(find.q);
    else s.findNext(find.q);
  };
  const closeFind = () => {
    xt.current?.search.clearDecorations();
    setFind((f) => ({ ...f, open: false }));
    xt.current?.term.focus();
  };

  return (
    <>
      <div className="faint term-status" role="status">
        {state.kind === "attaching" ? "Attaching to the terminal…" : null}
        {state.kind === "live" && closing ? "Closing the terminal…" : null}
        {state.kind === "live" && !closing ? (
          reach ? <span className="c-needs"><Icon name="warn" size="xs" /> {reach} Typing is off until it is back.</span> : <span className="mono term-cwd">{startCwd}</span>
        ) : null}
        {state.kind === "exited" ? `The shell exited${state.code != null ? ` with status ${state.code}` : ""}.` : null}
        {state.kind === "lost" ? `Lost the terminal: ${state.message}` : null}
        {note ? <span className="c-needs term-note" role="alert">{note}</span> : null}
        <span className="sp" />
        {state.kind === "live" ? <Button size="sm" variant="ghost" icon="stop" blocked={reach} pending={closing} onClick={onClose}>Close terminal</Button> : null}
        {state.kind === "exited" ? <Button size="sm" variant="ghost" icon="stop" blocked={reach} pending={closing} onClick={onClose}>Close tab</Button> : null}
        {state.kind === "lost" ? <Button size="sm" variant="ghost" icon="refresh" onClick={onReattach}>Reattach</Button> : null}
      </div>
      {find.open ? (
        <div className="term-find" role="search">
          <input
            ref={findInput}
            className="input"
            aria-label="Find in terminal"
            placeholder="Find (Enter: next, Shift+Enter: previous, Esc: close)"
            value={find.q}
            onChange={(e) => setFind({ open: true, q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                // The find bar's Esc: not the page's (interrupt, back).
                e.preventDefault();
                e.stopPropagation();
                closeFind();
              } else if (e.key === "Enter") {
                e.preventDefault();
                runFind(e.shiftKey);
              }
            }}
          />
        </div>
      ) : null}
      <div
        ref={box}
        className="xterm-box"
        aria-label="Terminal"
        onContextMenu={(e) => {
          // Right-click: copy what is selected, else paste.
          e.preventDefault();
          if (xt.current?.term.hasSelection()) copy();
          else paste();
        }}
      />
    </>
  );
}

function base64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
