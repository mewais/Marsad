import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SessionSnapshot } from "../../bridge/wire";
import { splitKey } from "../../bridge/wire";
import { errorMessage } from "../../bridge/api";
import { continueState, notContinuableWords, placementBlock, placementNote, sessionModesState, sessionModelsState, useActions, useApi, useHost, usePending, useSessionReach, useSessionView } from "../../state";
import { modelChip, modelChoice } from "../../state/domain";
import { Button, Icon, IconButton, Kbd, Select, useEscape } from "../../ui";
import { ContinuedLink, SwitchNodeButton } from "../common/SessionBits";
import { formatBytes } from "../media/fetch";
import { batchProblem, fromFile, fromPicked, handling, promptFiles, type PendingFile } from "./attachments";
import { appendQuote, clearDraft, onQuote, peekDraft, setDraft } from "./draft";
import { usePromptRecall } from "./usePromptRecall";
import { inShell } from "../../lib/shell";

/** Why a reported slash command cannot be sent with attachments: a command takes text only, so the files or the "/" must go. */
const COMMAND_WITH_FILES = "Commands can't take attachments. Remove the files, or remove the /.";

/** Why a `!` shell command cannot be sent with attachments: a command takes text only, so the files or the "!" must go. */
const SHELL_WITH_FILES = "Shell commands can't take attachments. Remove the files, or remove the !.";

/**
 * The hint under a `!` line, from the agent's run_shell mode: native runs it in the agent's own shell; runtime runs it on the
 * session's host, and the output reaches the agent with the next message.
 */
function shellHintFor(mode: SessionSnapshot["capabilities"]["run_shell_mode"], host: string, cwd: string | null): string {
  return mode === "native" ? "Runs in the agent's shell" : `Runs on ${host} in ${cwd ?? "the session folder"}; the output goes to the agent with your next message`;
}

/** What the composer says when files are pasted or dropped into a `!` command: they are not taken. */
const SHELL_NO_FILES = "Shell commands can't take attachments.";

/** The command in a `!` line: what follows the leading "!", trimmed. */
const shellLineOf = (text: string) => text.slice(1).trim();

/**
 * The slash command a line runs: `/name args`, only when `name` is among the commands the agent reported. Anything else,
 * an unreported `/foo` included, is ordinary prompt text and is sent as it is.
 */
function reportedCommandOf(text: string, commands: readonly { name: string }[]): { name: string; args: string } | null {
  const m = /^\/(\S+)\s*(.*)$/s.exec(text);
  return m && commands.some((c) => c.name === m[1]) ? { name: m[1], args: m[2] } : null;
}

/** Lines the prompt box grows to before it stops growing and scrolls inside itself. */
export const PROMPT_MAX_LINES = 8;

/**
 * The height a prompt box takes for its content, and whether it scrolls. It grows with the content up to `maxLines` lines
 * (plus its vertical padding), then holds at that height and scrolls. Pure, so the rule is checked without layout.
 */
export function promptHeight(scrollHeight: number, lineHeight: number, paddingY: number, maxLines = PROMPT_MAX_LINES): { height: number; scrolls: boolean } {
  const cap = maxLines * lineHeight + paddingY;
  return { height: Math.min(scrollHeight, cap), scrolls: scrollHeight > cap };
}

/**
 * Sizes the prompt box to its content without collapsing the live element. A hidden mirror is given the same width and
 * text so its `scrollHeight` is the content's true height; the live textarea keeps its height until the new value is known,
 * so the composer never momentarily shrinks and the transcript viewport never flickers. The line height comes from the
 * computed style; "normal" (not a length) falls back to 1.2 times the font size, which is how browsers size a normal line.
 */
function fitPrompt(ta: HTMLTextAreaElement) {
  const cs = getComputedStyle(ta);
  const fontSize = parseFloat(cs.fontSize) || 13;
  const parsedLine = parseFloat(cs.lineHeight);
  const lineHeight = Number.isFinite(parsedLine) ? parsedLine : fontSize * 1.2;
  const paddingY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);

  // Measure with a mirror so the live element's height (and therefore the transcript viewport) stays stable.
  const mirror = getMirror();
  mirror.value = ta.value;
  const { height, scrolls } = promptHeight(mirror.scrollHeight, lineHeight, paddingY);

  // Only touch the live element when the height actually changes; overflowY is cheap but also skipped when unchanged.
  const nextHeight = `${height}px`;
  const nextOverflow = scrolls ? "auto" : "hidden";
  if (ta.style.height !== nextHeight) ta.style.height = nextHeight;
  if (ta.style.overflowY !== nextOverflow) ta.style.overflowY = nextOverflow;
}

/** A hidden textarea that mirrors the live prompt box's width and metrics so it can be measured without reflowing the page. */
let mirror: HTMLTextAreaElement | null = null;
function getMirror(): HTMLTextAreaElement {
  if (mirror) return mirror;
  mirror = document.createElement("textarea");
  mirror.setAttribute("aria-hidden", "true");
  mirror.style.cssText =
    "position:absolute;top:-9999px;left:-9999px;visibility:hidden;pointer-events:none;overflow:hidden;resize:none;box-sizing:border-box;";
  document.body.appendChild(mirror);
  return mirror;
}

/** Keep the mirror in sync with the live textarea's width and padding, which affect wrapping and therefore scrollHeight. */
function syncMirror(ta: HTMLTextAreaElement) {
  const m = getMirror();
  const cs = getComputedStyle(ta);
  m.style.width = `${ta.clientWidth}px`;
  m.style.font = cs.font;
  m.style.lineHeight = cs.lineHeight;
  m.style.fontSize = cs.fontSize;
  m.style.paddingTop = cs.paddingTop;
  m.style.paddingBottom = cs.paddingBottom;
  m.style.paddingLeft = cs.paddingLeft;
  m.style.paddingRight = cs.paddingRight;
  m.style.border = cs.border;
  m.style.letterSpacing = cs.letterSpacing;
  m.style.wordSpacing = cs.wordSpacing;
  m.style.textTransform = cs.textTransform;
}

/** Remove the hidden mirror when the composer unmounts. */
export function removePromptMirror() {
  if (mirror) {
    mirror.remove();
    mirror = null;
  }
}

/** Pending attachments: thumbnails or chips, each with its tooltip and a remove button. */
export function PendingList({ files, input, onRemove }: { files: PendingFile[]; input: SessionSnapshot["prompt_input"]; onRemove: (k: string) => void }) {
  if (!files.length) return null;
  return (
    <div className="comp-atts" aria-label="Attachments">
      {files.map((f) => {
        const h = handling(f, input);
        return (
          <div key={f.key} className="comp-att" data-testid="pending-attachment" data-error={!h.ok} title={`${f.name} · ${formatBytes(f.size)}\n${h.note}`}>
            {f.thumb && h.ok ? <img src={f.thumb} alt="" /> : <Icon name={h.ok ? "file" : "warn"} size="sm" />}
            <span className="n">{f.name}</span>
            <span className="faint">{formatBytes(f.size)}</span>
            <IconButton className="x" icon="x" label={`Remove ${f.name}`} onClick={() => onRemove(f.key)} />
          </div>
        );
      })}
    </div>
  );
}

/**
 * Message box for one session. Its text is that session's draft (see draft.ts): it survives the box unmounting (another tab, another
 * session) and is restored when the box mounts again. The box is keyed by session, so a session never shows another's draft.
 */
export function Composer({ sessionKey, snap }: { sessionKey: string; snap: SessionSnapshot }) {
  return <MessageBox key={sessionKey} sessionKey={sessionKey} snap={snap} />;
}

function MessageBox({ sessionKey, snap }: { sessionKey: string; snap: SessionSnapshot }) {
  const actions = useActions();
  const api = useApi();
  const view = useSessionView(sessionKey);
  // A session that lives on another node is read-only here: its node controls it, or it is continued here (its transcript stays).
  // A continued session is closed: its successor carries the conversation on (`ContinuedLink`), so the composer says where that is.
  const movedNotice = view?.moved ? placementNote(view) ?? null : null;
  const remoteNotice = movedNotice ?? (view?.placement === "elsewhere" || view?.placement === "unknown_elsewhere" ? placementBlock(view) : view?.placement === "stopped_elsewhere" ? `${placementNote(view)}. Continue it here to send messages.` : null);
  const blocked = useSessionReach(view) ?? remoteNotice;
  const modesState = sessionModesState(snap);
  const modelsState = sessionModelsState(snap);
  // The draft is what the session's box holds, including a launch that created the session but could not send its first message.
  const [text, setText] = useState(() => peekDraft(sessionKey)?.text ?? "");
  // Kept as it is typed. Attachments stay with the mounted box (their previews are released when it unmounts), so the draft
  // keeps only the text once the box has taken its files over.
  useEffect(() => {
    if (text) setDraft(sessionKey, { text, files: [] });
    else clearDraft(sessionKey);
  }, [sessionKey, text]);
  // A line starting with "!" is a shell command, not a prompt: the composer says so and runs it on the session's side.
  const shell = text.startsWith("!");
  const shellLine = shellLineOf(text);
  const [refused, setRefused] = useState<string | null>(null);
  const [files, setFiles] = useState<PendingFile[]>(() => peekDraft(sessionKey)?.files ?? []);
  const [drag, setDrag] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const input = snap.prompt_input;
  const canAttach = input.max_attachments > 0;
  // A reported command takes no files: that is said while both are here, and Send stays off until one of them goes.
  const problem = useMemo(() => {
    if (!files.length) return null;
    if (shell) return SHELL_WITH_FILES;
    return batchProblem(files, input) ?? (reportedCommandOf(text.trim(), snap.slash_commands) ? COMMAND_WITH_FILES : null);
  }, [files, input, text, snap.slash_commands, shell]);
  const filesRef = useRef(files);
  filesRef.current = files;
  // Thumbnails are object URLs: release them with the composer.
  useEffect(() => () => filesRef.current.forEach((f) => f.thumb && URL.revokeObjectURL(f.thumb)), []);
  const add = (list: PendingFile[]) => list.length && setFiles((fs) => [...fs, ...list]);
  // Files are not taken while the line is a shell command: the composer says so where the user is typing.
  const refuseFiles = () => setRefused(SHELL_NO_FILES);
  const remove = (k: string) =>
    setFiles((fs) => {
      fs.find((f) => f.key === k)?.thumb && URL.revokeObjectURL(fs.find((f) => f.key === k)!.thumb!);
      return fs.filter((f) => f.key !== k);
    });
  const attach = async () => {
    if (!inShell()) return fileInput.current?.click();
    const r = await actions.run(`pick:${sessionKey}`, "Could not open the file picker", () => api.desktop.pickFiles("Attach files"), { local: true });
    if (r) add(r.files.map((p) => fromPicked(api, p)));
  };
  const attachHint = shell
    ? "Shell commands take no attachments"
    : !canAttach
      ? "This agent takes no attachments"
      : input.files === "none"
        ? `Attach images (${input.image_mimes.map((m) => m.slice(6).toUpperCase()).join(", ")})`
        : "Attach images or files — or paste / drop them here";
  const [active, setActive] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // Every change of the text re-sizes the box: typing, a quote, a recalled prompt, a clear after send, and a restored draft on mount.
  useLayoutEffect(() => {
    if (ta.current) {
      syncMirror(ta.current);
      fitPrompt(ta.current);
    }
  }, [text]);
  // Wrapping depends on the width, so a width change re-sizes the box. Height changes of the box itself are not re-measured.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !ta.current) return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (!ta.current || el.clientWidth === width) return;
      width = el.clientWidth;
      syncMirror(ta.current);
      fitPrompt(ta.current);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      removePromptMirror();
    };
  }, []);
  // A quote from a row's ⋯ menu goes into this composer's text while it is open, and the box takes the focus.
  useEffect(() => onQuote(sessionKey, (q) => {
    setText((t) => appendQuote(t, q));
    ta.current?.focus();
  }), [sessionKey]);
  const promptPending = usePending(`cmd:${sessionKey}:prompt`);
  const slashPending = usePending(`cmd:${sessionKey}:run_slash`);
  const shellPending = usePending(`cmd:${sessionKey}:run_shell`);
  const sending = promptPending === "pending" || slashPending === "pending" || shellPending === "pending";
  const recall = usePromptRecall(sessionKey, text, setText, ta);
  // An ended session takes a prompt when the daemon says it can be continued (the daemon starts it again and then delivers
  // the prompt); when it cannot, the box says why and takes nothing.
  const cont = continueState(snap);
  const noSend = cont.kind === "blocked" ? notContinuableWords(cont.why) : null;
  // Mode and model are set on a running agent.
  const setupBlock = cont.kind === "running" ? null : "The session has ended; set this once it is continued.";
  // A shell command always goes to Wasit (`run_shell`), which decides who runs it: the agent's own shell (native) or
  // the host, whose output then goes to the agent with the next message (runtime). Marsad only shows the refusal.
  const hostName = useHost(splitKey(sessionKey).host)?.name ?? splitKey(sessionKey).host;
  const shellHint = shellHintFor(snap.capabilities.run_shell_mode, hostName, snap.cwd ?? null);
  const [failure, setFailure] = useState<string | null>(null);
  // The slash menu belongs to typing a command; a recalled prompt is not being typed. Esc closes it, and nothing else.
  const [menuClosed, setMenuClosed] = useState(false);
  const slash = text.startsWith("/") && !text.includes(" ") && !text.includes("\n") && !recall.browsing && !menuClosed;
  const menuOpen = slash && snap.slash_commands.length > 0;
  useEscape(menuOpen, () => setMenuClosed(true));
  const items = useMemo(() => (slash ? snap.slash_commands.filter((c) => c.name.toLowerCase().startsWith(text.slice(1).toLowerCase())) : []), [slash, text, snap.slash_commands]);

  // What is typed stays until Wasit has taken the command; a refusal (busy, not running, invalid) is shown here, with its reason.
  const submitShell = async () => {
    if (!shellLine || blocked || sending) return;
    setFailure(null);
    const ok = await actions.command(sessionKey, { command: "run_shell", line: shellLine }, { failTitle: "Could not run the command", onError: (e) => (setFailure(errorMessage(e)), true) });
    if (!ok) return;
    recall.reset();
    setText("");
    clearDraft(sessionKey);
  };

  // What is typed stays until the daemon has taken it: nothing is shown as sent that was not.
  const submit = async () => {
    if (shell) return submitShell();
    const t = text.trim();
    if ((!t && !files.length) || sending || problem || blocked || noSend) return;
    setFailure(null);
    const onError = (e: unknown) => (setFailure(errorMessage(e)), true);
    let ok: boolean;
    if (files.length) {
      const { host, id } = splitKey(sessionKey);
      const sent = files;
      ok = await actions.sendPrompt(sessionKey, t, promptFiles(api, host, id, sent), { onError });
      if (ok) sent.forEach((f) => f.thumb && URL.revokeObjectURL(f.thumb));
    } else {
      const cmd = reportedCommandOf(t, snap.slash_commands);
      ok = cmd ? await actions.command(sessionKey, { command: "run_slash", name: cmd.name, args: cmd.args }, { failTitle: "Could not run the command", onError }) : await actions.sendPrompt(sessionKey, t, undefined, { onError });
    }
    if (!ok) return;
    // Cleared here too: the send may finish after this box has unmounted, when the text effect no longer runs.
    clearDraft(sessionKey);
    if (files.length) setFiles([]);
    recall.reset();
    setText("");
  };
  const pick = (name: string) => {
    recall.reset();
    setMenuClosed(false);
    setText(`/${name} `);
    ta.current?.focus();
  };

  return (
    <div className="composer-wrap">
      <div
        ref={box}
        className={`composer${drag ? " drop" : ""}`}
        onDragOver={(e) => {
          if (!canAttach || shell || !e.dataTransfer?.types.includes("Files")) return;
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          setDrag(false);
          if (!canAttach || !e.dataTransfer?.files.length) return;
          e.preventDefault();
          if (shell) return refuseFiles();
          add(Array.from(e.dataTransfer.files).map(fromFile));
        }}
      >
        {menuOpen ? (
          <div className="slash" role="listbox" aria-label="Slash commands">
            {items.length === 0 ? <div className="faint pad8">No command starts with “{text}”</div> : null}
            {items.map((c, i) => (
              <div key={c.name} role="option" aria-selected={i === active} className={`it ${i === active ? "on" : ""}`} onMouseDown={(e) => { e.preventDefault(); pick(c.name); }}>
                <b>/{c.name}</b>
                <span>{c.description}</span>
                <span className="src">{c.argument_hint}</span>
              </div>
            ))}
          </div>
        ) : null}
        <PendingList files={files} input={input} onRemove={remove} />
        {problem ? <div className="comp-msg" role="alert">{problem}</div> : null}
        {refused ? <div className="comp-msg" role="alert" data-testid="shell-refused">{refused}</div> : null}
        {movedNotice && view ? (
          <div className="comp-msg comp-remote" role="status" data-testid="composer-continued">
            <span>{movedNotice}.</span>
            <ContinuedLink view={view} />
          </div>
        ) : remoteNotice && blocked === remoteNotice && view ? (
          <div className="comp-msg comp-remote" role="status" data-testid="composer-elsewhere">
            <span>{remoteNotice}</span>
            <SwitchNodeButton view={view} />
          </div>
        ) : blocked ? <div className="comp-msg" role="status" data-testid="composer-blocked">Cannot send now. {blocked}</div> : null}
        {noSend && !movedNotice ? <div className="comp-msg" role="status" data-testid="composer-ended">Cannot send: {noSend}</div> : null}
        {failure ? <div className="comp-msg" role="alert" data-testid="composer-failure">Not sent. {failure} Your message is still here.</div> : null}
        <input ref={fileInput} type="file" multiple hidden data-testid="attach-input" onChange={(e) => { add(Array.from(e.target.files ?? []).map(fromFile)); e.target.value = ""; }} />
        <textarea
          ref={ta}
          onPaste={(e) => {
            const pasted = Array.from(e.clipboardData?.files ?? []);
            if (!pasted.length || !canAttach) return;
            e.preventDefault();
            if (shell) return refuseFiles();
            add(pasted.map(fromFile));
          }}
          rows={1}
          aria-label="Message"
          placeholder={remoteNotice ?? (cont.kind === "running" ? "Message the agent" : noSend ?? "This session has ended; sending a message continues it")}
          value={text}
          disabled={!!noSend || !!remoteNotice}
          readOnly={sending}
          onChange={(e) => { recall.reset(); setText(e.target.value); setActive(0); setMenuClosed(false); setFailure(null); setRefused(null); }}
          onKeyDown={(e) => {
            if (menuOpen && items.length) {
              if (e.key === "ArrowDown") { e.preventDefault(); return setActive((a) => Math.min(items.length - 1, a + 1)); }
              if (e.key === "ArrowUp") { e.preventDefault(); return setActive((a) => Math.max(0, a - 1)); }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && text.slice(1) !== items[active]?.name)) { e.preventDefault(); return pick(items[active].name); }
            }
            if (recall.onKeyDown(e)) return;
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); }
          }}
        />
        <div className="comp-bar">
          <div className="comp-tools">
            {shell ? <span className="comp-chip" data-testid="shell-mode"><Icon name="term" size="xs" />Shell</span> : null}
            <IconButton icon="clip" label={attachHint} onClick={() => void attach()} disabled={!canAttach || shell || !!blocked || !!noSend} />
            <IconButton icon="slash" label="Slash commands" onClick={() => { recall.reset(); setMenuClosed(false); setText("/"); ta.current?.focus(); }} disabled={!snap.capabilities.slash_commands || !!noSend || !!blocked} />
            {modesState === "ready" ? (
              <Select compact up label="Mode" blocked={blocked ?? setupBlock} leading={<Icon name="shield" size="xs" />} value={snap.mode ?? undefined} options={snap.available_modes.map((m) => ({ value: m.id, label: m.label, description: m.description }))}
                onChange={(v) => void actions.command(sessionKey, { command: "set_mode", mode: v }, { failTitle: "Could not change the mode" })} />
            ) : null}
            {modelsState === "ready" ? (
              <Select compact up label="Model" blocked={blocked ?? setupBlock} leading={<Icon name="sparkle" size="xs" />} value={modelChoice(snap).value} options={modelChoice(snap).options} display={modelChip(snap)?.label} title={modelChip(snap)?.full}
                onChange={(v) => void actions.command(sessionKey, { command: "set_model", model: v }, { failTitle: "Could not change the model" })} />
            ) : null}
          </div>
          <div className="comp-tail">
            {shell ? (
              <span className="faint fs115 comp-hint" data-testid="shell-hint">{shellHint}</span>
            ) : recall.paging ? (
              <span className="faint fs115 comp-hint" role="status">Loading earlier prompts…</span>
            ) : (
              <span className="faint fs115 comp-hint">
                <span className="comp-hint-p"><Kbd>Enter</Kbd> send</span>
                <span aria-hidden="true">·</span>
                <span className="comp-hint-p"><Kbd>⇧ Enter</Kbd> new line</span>
                <span aria-hidden="true">·</span>
                <span className="comp-hint-p"><Kbd>↑</Kbd> earlier prompts</span>
              </span>
            )}
            <Button variant="primary" size="sm" icon="send" pending={sending} blocked={blocked} disabled={(!text.trim() && !files.length) || !!problem || !!noSend || (shell && !shellLine)} onClick={() => void submit()}>Send</Button>
          </div>
        </div>
      </div>
    </div>
  );
}
