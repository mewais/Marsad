/**
 * The section each session was last on (Activity, Terminal, Changes…), by session key. Kept in memory like the composer's drafts:
 * leaving a session and coming back lands on the section it was left on, and a fresh app starts every session on Activity.
 * Only an explicit section in the address is remembered (see `SessionPage`); a subagent's transcript has no sections of its own.
 */
const lastTab = new Map<string, string>();

/** Remember `tab` as the section `sessionKey` is on. */
export function rememberTab(sessionKey: string, tab: string) {
  lastTab.set(sessionKey, tab);
}

/** The section `sessionKey` was last on, if it was ever set. The caller checks it still applies. */
export function rememberedTab(sessionKey: string): string | undefined {
  return lastTab.get(sessionKey);
}

/** Forget every session's section: a fresh app starts each session on Activity. */
export function clearAllTabMemory() {
  lastTab.clear();
}
