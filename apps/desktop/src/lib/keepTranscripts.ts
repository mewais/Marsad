import { createStore } from "./store";

/**
 * "Keep transcripts on this device": whether loaded transcripts are cached on disk by the desktop shell (`desktop.cache.*`).
 * A device setting, not a hub one: it says what this computer keeps. On by default.
 */
const KEY = "marsad.keepTranscripts";

function load(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

export const keepTranscripts = createStore<boolean>(load());

export function setKeepTranscripts(on: boolean) {
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    /* storage unavailable: the choice holds for this run */
  }
  keepTranscripts.set(on);
}
