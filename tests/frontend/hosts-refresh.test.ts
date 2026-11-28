import { afterEach, describe, expect, it, vi } from "vitest";
import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";

const notified = vi.hoisted(() => vi.fn());
vi.mock("@termix-ssh/plugin-sdk/frontend", async (original) => ({
  ...(await original<object>()),
  notifyHostsChanged: notified,
}));

const { ASK_AGAIN_MS, HOSTS_SAVED_ACTION, bindHostsRefresh, hostsSaved } =
  await import("../../src/frontend/hosts-refresh");

function fakeApp() {
  const handlers = new Map<string, () => void>();
  const app = {
    registerAction: vi.fn((id: string, handler: () => void) => {
      handlers.set(id, handler);
      return () => handlers.delete(id);
    }),
    invokeAction: vi.fn(async (id: string) => handlers.get(id)?.()),
  };
  return { app: app as unknown as TermixApp, handlers };
}

afterEach(() => {
  vi.useRealTimers();
  notified.mockReset();
});

describe("telling the shell hosts changed", () => {
  it("tells it again until its host cache has run out", async () => {
    vi.useFakeTimers();
    const { app } = fakeApp();
    bindHostsRefresh(app);
    hostsSaved(app);
    await vi.advanceTimersByTimeAsync(0);
    // Once from the view, once from the background frame.
    expect(notified).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS.at(-1)!);
    expect(notified).toHaveBeenCalledTimes(2 + ASK_AGAIN_MS.length);
    expect(ASK_AGAIN_MS.at(-1)).toBeGreaterThan(10_000);
  });

  it("starts over on a new save and stops when disposed", async () => {
    vi.useFakeTimers();
    const { app, handlers } = fakeApp();
    const dispose = bindHostsRefresh(app);
    hostsSaved(app);
    await vi.advanceTimersByTimeAsync(3_000);
    hostsSaved(app);
    await vi.advanceTimersByTimeAsync(0);
    const before = notified.mock.calls.length;
    dispose();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(notified).toHaveBeenCalledTimes(before);
    expect(handlers.has(HOSTS_SAVED_ACTION)).toBe(false);
  });

  it("still tells the shell once when the background frame doesn't answer", async () => {
    const app = {
      invokeAction: vi.fn(async () => {
        throw new Error("no frame");
      }),
    } as unknown as TermixApp;
    hostsSaved(app);
    await Promise.resolve();
    expect(notified).toHaveBeenCalledTimes(1);
  });
});
