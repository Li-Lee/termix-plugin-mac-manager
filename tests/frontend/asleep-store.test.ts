import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import {
  ASLEEP_CHANGED_ACTION,
  bindAsleepStore,
  setAsleep,
  useIsAsleep,
} from "../../src/frontend/asleep-store";

function fakeApp() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const app = {
    api: { get: vi.fn(async () => ({ data: { asleep: [] } })) },
    registerAction: vi.fn(
      (id: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(id, handler);
        return () => handlers.delete(id);
      },
    ),
    invokeAction: vi.fn(async () => {}),
  };
  return { app: app as unknown as TermixApp, handlers, raw: app };
}

let dispose: (() => void) | null = null;

afterEach(() => {
  dispose?.();
  dispose = null;
});

describe("asleep store", () => {
  it("tells the background frame when an action changes a Mac", () => {
    const { app, raw } = fakeApp();
    dispose = bindAsleepStore(app);
    setAsleep(13, true);
    expect(raw.invokeAction).toHaveBeenCalledWith(
      ASLEEP_CHANGED_ACTION,
      13,
      true,
    );
  });

  it("shows a change another frame made, and ignores anything else", async () => {
    const { app, handlers, raw } = fakeApp();
    dispose = bindAsleepStore(app);
    const badge = renderHook(() => useIsAsleep(13));
    await waitFor(() => expect(raw.api.get).toHaveBeenCalledWith("/asleep"));
    // Let the first poll's answer land before the change.
    await act(async () => {});
    const changed = handlers.get(ASLEEP_CHANGED_ACTION)!;
    act(() => void changed("13", "yes"));
    expect(badge.result.current).toBe(false);
    act(() => void changed(13, true));
    expect(badge.result.current).toBe(true);
    badge.unmount();
  });

  it("stops listening when disposed", () => {
    const { app, handlers } = fakeApp();
    bindAsleepStore(app)();
    expect(handlers.has(ASLEEP_CHANGED_ACTION)).toBe(false);
  });
});
