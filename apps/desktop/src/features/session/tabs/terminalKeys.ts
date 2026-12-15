/** What the terminal's own Ctrl+Shift chords do; the pane supplies each. */
export interface TerminalKeyActions {
  copy: () => void;
  find: () => void;
  newTab: () => void;
  closeTab: () => void;
  switchTab: (dir: -1 | 1) => void;
}

/**
 * xterm.js custom key handler (`attachCustomKeyEventHandler`): returns false for every Ctrl+Shift
 * chord, so none of them ever reaches the shell (Ctrl+Shift+C must not send ^C). The terminal's own
 * chords are prevented so the app's shortcut registry skips them; Ctrl+Shift+V is left alone so the
 * browser's native paste event reaches xterm.js (which brackets it when the shell asked); any other
 * Ctrl+Shift chord goes on to the app's shortcuts.
 */
export function terminalKeyHandler(act: () => TerminalKeyActions) {
  return (e: KeyboardEvent): boolean => {
    if (!(e.ctrlKey && e.shiftKey) || e.altKey || e.metaKey) return true;
    if (e.type !== "keydown") return false;
    const a = act();
    const run = (f: () => void) => {
      e.preventDefault();
      f();
    };
    switch (e.key.length === 1 ? e.key.toLowerCase() : e.key) {
      case "c": run(a.copy); break;
      case "f": run(a.find); break;
      case "t": run(a.newTab); break;
      case "w": run(a.closeTab); break;
      case "ArrowLeft": run(() => a.switchTab(-1)); break;
      case "ArrowRight": run(() => a.switchTab(1)); break;
    }
    return false;
  };
}
