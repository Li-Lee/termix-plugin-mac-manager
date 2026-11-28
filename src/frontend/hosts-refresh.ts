import {
  notifyHostsChanged,
  type TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";

export const HOSTS_SAVED_ACTION = "mac-manager.hosts-saved";

/**
 * When the shell is told again that hosts changed. Its host cache keeps a list
 * for 10 s and the reload notifyHostsChanged starts doesn't clear it (Termix
 * 26.11.3), so a reload right after a save can get the old list back. The last
 * one comes after that cache has run out.
 */
export const ASK_AGAIN_MS = [2_500, 5_000, 7_500, 11_000];

/**
 * In activate. Only the background frame's registration is used, and it
 * outlives the settings page, so the ⌘ button shows even when the person
 * leaves Settings right after a change.
 */
export function bindHostsRefresh(app: TermixApp): () => void {
  let timers: ReturnType<typeof setTimeout>[] = [];
  const clear = () => {
    for (const timer of timers) clearTimeout(timer);
    timers = [];
  };
  const dispose = app.registerAction(
    HOSTS_SAVED_ACTION,
    (() => {
      clear();
      notifyHostsChanged();
      timers = ASK_AGAIN_MS.map((ms) => setTimeout(notifyHostsChanged, ms));
    }) as never,
    { private: true },
  );
  return () => {
    clear();
    dispose();
  };
}

/** From a view, after Mac management changed for some hosts. */
export function hostsSaved(app: TermixApp): void {
  notifyHostsChanged();
  void app.invokeAction(HOSTS_SAVED_ACTION).catch(() => {});
}
