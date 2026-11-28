import { useEffect, useState } from "react";
import type {
  PluginHostRecord,
  ShellApi,
  TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";
import { TAB_ID, type ActionAsk } from "../shared/mac";

// The host menu runs in the plugin's background frame, which draws nothing, so
// it can't show a password field. When an action needs the Mac's password, the
// menu hands the ask to the host's Mac tab. Each Mac tab listens through this
// private action (functions passed to it arrive as references back to the
// tab's frame) and says whether it is showing. The ask goes to the Mac tab the
// person is looking at. With none showing, the menu opens the host's Mac tab
// (or brings back the one already open) and the ask waits a minute for it.

const ASK_ACTION = "mac-manager.ask-password";
const ASK_FOR_MS = 60_000;

type Listener = (ask: ActionAsk) => unknown;

interface Waiting {
  ask: ActionAsk;
  at: number;
  /** Opens the host's Mac tab, or shows the open one. */
  open: () => void;
}

interface Listening {
  listener: Listener;
  visible: boolean;
  /** Higher = told us later, so the tab shown last wins. */
  order: number;
}

const pending = new Map<number, Waiting>();
const tabs = new Map<number, Map<string, Listening>>();
let told = 0;

/** The host's Mac tab on screen, if any: the one shown last. */
function shownTab(hostId: number): [string, Listening] | null {
  let found: [string, Listening] | null = null;
  for (const entry of tabs.get(hostId) ?? []) {
    if (entry[1].visible && (!found || entry[1].order > found[1].order)) {
      found = entry;
    }
  }
  return found;
}

function forget(hostId: number, token: string, only?: Listening) {
  const forHost = tabs.get(hostId);
  if (!forHost || (only && forHost.get(token) !== only)) return;
  forHost.delete(token);
  if (forHost.size === 0) tabs.delete(hostId);
}

function deliver(hostId: number) {
  const waiting = pending.get(hostId);
  if (!waiting) return;
  if (Date.now() - waiting.at > ASK_FOR_MS) {
    pending.delete(hostId);
    return;
  }
  const shown = shownTab(hostId);
  if (!shown) return; // Waits for a Mac tab to show.
  const [token, tab] = shown;
  pending.delete(hostId);
  void Promise.resolve()
    .then(() => tab.listener(waiting.ask))
    .catch(() => {
      // That tab is gone: try another, or open one.
      forget(hostId, token, tab);
      if (pending.has(hostId)) return; // A newer ask took over.
      pending.set(hostId, waiting);
      if (shownTab(hostId)) deliver(hostId);
      else waiting.open();
    });
}

/** In activate. Only the background frame's registration is used. */
export function bindPasswordAsks(app: TermixApp): () => void {
  const dispose = app.registerAction(
    ASK_ACTION,
    ((hostId: unknown, token: unknown, listener: unknown, visible: unknown) => {
      const id = Number(hostId);
      if (!Number.isInteger(id) || typeof token !== "string") return;
      if (typeof listener !== "function") {
        forget(id, token);
        return;
      }
      let forHost = tabs.get(id);
      if (!forHost) tabs.set(id, (forHost = new Map()));
      forHost.set(token, {
        listener: listener as Listener,
        visible: visible === true,
        order: ++told,
      });
      deliver(id);
    }) as never,
    { private: true },
  );
  return () => {
    dispose();
    pending.clear();
    tabs.clear();
  };
}

/**
 * Opens the host's Mac tab, or shows the one already open. The host list can
 * be set to open every host in a new tab; a second Mac tab for the same Mac
 * is no use, so this asks for the open one.
 */
export function openMacTab(shell: ShellApi, host: PluginHostRecord): void {
  shell.openTab(host, TAB_ID, { forceNewTab: false });
}

/** From the host menu: have the host's Mac tab show the action dialog. */
export function askPasswordInTab(
  shell: ShellApi,
  host: PluginHostRecord,
  ask: ActionAsk,
): void {
  const hostId = Number(host.id);
  const open = () => openMacTab(shell, host);
  pending.set(hostId, { ask, at: Date.now(), open });
  // The person may be looking at the Mac tab already. Opening it again could
  // bring up another one of its tabs, so it gets the ask where it is.
  if (shownTab(hostId)) deliver(hostId);
  else open();
}

/** In the Mac tab: what the host menu wants the action dialog for. */
export function usePasswordAsk(
  app: TermixApp,
  hostId: number,
  visible: boolean,
): [ActionAsk | null, (ask: ActionAsk | null) => void] {
  const [ask, setAsk] = useState<ActionAsk | null>(null);
  useEffect(() => {
    if (!Number.isInteger(hostId)) return;
    const token = Math.random().toString(36).slice(2);
    const listen = (asked: ActionAsk) => setAsk(asked);
    void app
      .invokeAction(ASK_ACTION, hostId, token, listen, visible)
      .catch(() => {});
    return () => {
      void app.invokeAction(ASK_ACTION, hostId, token, null).catch(() => {});
    };
  }, [hostId, visible]);
  return [ask, setAsk];
}
