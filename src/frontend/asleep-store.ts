import { useEffect, useSyncExternalStore } from "react";
import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import { getAsleep } from "./api";

// Which hosts are asleep, for the badge on host rows. Each frame has its own
// copy; it polls only while a row or tab is watching.

const POLL_MS = 60_000;

/** Tells the background frame, which draws the badges, about a change. */
export const ASLEEP_CHANGED_ACTION = "mac-manager.asleep-changed";

let asleep = new Set<number>();
let api: TermixApp["api"] | null = null;
let invoke: TermixApp["invokeAction"] | null = null;
const listeners = new Set<() => void>();
let watchers = 0;
let timer: ReturnType<typeof setInterval> | null = null;

function publish(next: Set<number>) {
  const same =
    next.size === asleep.size && [...next].every((id) => asleep.has(id));
  if (same) return;
  asleep = next;
  for (const listener of listeners) listener();
}

/** In activate. Only the background frame's action is used. */
export function bindAsleepStore(app: TermixApp): () => void {
  api = app.api;
  invoke = app.invokeAction;
  const dispose = app.registerAction(
    ASLEEP_CHANGED_ACTION,
    ((hostId: unknown, value: unknown) => {
      if (typeof hostId === "number" && typeof value === "boolean")
        mark(hostId, value);
    }) as never,
    { private: true },
  );
  return () => {
    dispose();
    if (timer) clearInterval(timer);
    timer = null;
    watchers = 0;
    api = null;
    invoke = null;
    asleep = new Set();
  };
}

export async function refreshAsleep(): Promise<void> {
  if (!api) return;
  try {
    publish(new Set((await getAsleep(api)).map((entry) => entry.hostId)));
  } catch {
    // Keep what we had; the next poll tries again.
  }
}

function mark(hostId: number, value: boolean) {
  const next = new Set(asleep);
  if (value) next.add(hostId);
  else next.delete(hostId);
  publish(next);
}

/**
 * For the actions: show the change before the next poll, in this frame and in
 * the background frame (a Mac tab's Sleep button runs in the tab's frame).
 */
export function setAsleep(hostId: number, value: boolean) {
  mark(hostId, value);
  if (invoke) void invoke(ASLEEP_CHANGED_ACTION, hostId, value).catch(() => {});
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useIsAsleep(hostId: number): boolean {
  useEffect(() => {
    watchers += 1;
    if (watchers === 1) {
      void refreshAsleep();
      timer = setInterval(() => void refreshAsleep(), POLL_MS);
    }
    return () => {
      watchers -= 1;
      if (watchers === 0 && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
  }, []);
  return useSyncExternalStore(
    subscribe,
    () => asleep.has(hostId),
    () => false,
  );
}
