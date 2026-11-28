import { describe, expect, it, vi } from "vitest";
import {
  canEditHost,
  failureOf,
  scan,
  setEnabled,
} from "../../src/frontend/api";
import locales from "../../locales/en.json";

const t = (key: string, options?: Record<string, unknown> | string) => {
  const text = key
    .split(".")
    .reduce<unknown>(
      (node, part) => (node as Record<string, unknown>)?.[part],
      locales,
    );
  if (typeof text !== "string") return key;
  const values = typeof options === "object" ? options : {};
  return text.replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name]));
};

const refused = (code: string, error: string) => ({
  response: { data: { code, error } },
});

describe("failureOf", () => {
  it("explains known failures with the host's name and keeps the route's words", () => {
    const failure = failureOf(
      refused("unreachable", "connect ETIMEDOUT 192.0.2.5:22"),
      "Couldn't wake studio.",
      { t, name: "studio" },
    );
    expect(failure).toEqual({
      code: "unreachable",
      message: "studio didn't answer. It may be off or offline.",
      detail: "connect ETIMEDOUT 192.0.2.5:22",
    });
  });

  it("has text for every code it explains", () => {
    for (const code of [
      "unreachable",
      "timeout",
      "not-mac",
      "not-enabled",
      "no-edit-access",
      "sign-in-refused",
      "not-found",
    ]) {
      const { message } = failureOf(refused(code, "x"), "", {
        t,
        name: "studio",
      });
      expect(message).toContain("studio");
    }
  });

  it("adds a failed command's output to what was being done", () => {
    expect(
      failureOf(
        refused("failed", "sudo: a terminal is required"),
        "Couldn't put studio to sleep.",
        { t, name: "studio" },
      ).message,
    ).toBe("Couldn't put studio to sleep. sudo: a terminal is required");
  });

  it("shows the route's message for other codes, and the fallback without one", () => {
    expect(
      failureOf(refused("bad-request", "hostIds must be a list"), "x").message,
    ).toBe("hostIds must be a list");
    expect(failureOf(new Error("Network Error"), "Couldn't check.")).toEqual({
      code: null,
      message: "Couldn't check.",
    });
  });
});

describe("canEditHost", () => {
  it("allows own hosts and hosts shared to edit or manage", () => {
    expect(canEditHost({ id: 1 } as never)).toBe(true);
    for (const level of ["edit", "manage"]) {
      expect(
        canEditHost({ id: 1, isShared: true, permissionLevel: level } as never),
      ).toBe(true);
    }
    for (const level of ["connect", "view"]) {
      expect(
        canEditHost({ id: 1, isShared: true, permissionLevel: level } as never),
      ).toBe(false);
    }
  });
});

describe("scan and setEnabled", () => {
  // The routes take at most 500 host ids per request.
  const fakeApi = () => ({
    post: vi.fn(async (path: string, body: { hostIds: number[] }) => ({
      data:
        path === "/scan"
          ? { rows: body.hostIds.map((hostId) => ({ hostId })) }
          : { hostIds: body.hostIds },
    })),
  });
  const ids = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

  it("sends 501 hosts as 500 and 1, and joins the answers", async () => {
    const api = fakeApi();
    const rows = await scan(api as never, ids(501));
    expect(api.post.mock.calls.map(([, body]) => body.hostIds.length)).toEqual([
      500, 1,
    ]);
    expect(rows).toHaveLength(501);
    const result = await setEnabled(api as never, ids(501), true);
    expect(result).toEqual({ changed: ids(501) });
    expect(api.post.mock.calls[3][1]).toEqual({
      hostIds: [501],
      enabled: true,
    });
  });

  it("keeps the hosts saved before a batch failed, with the error", async () => {
    const api = fakeApi();
    const offline = new Error("offline");
    api.post
      .mockImplementationOnce(api.post.getMockImplementation()!)
      .mockRejectedValueOnce(offline);
    const result = await setEnabled(api as never, ids(1001), true);
    // The first 500 are saved; the failed batch stops the rest.
    expect(result).toEqual({ changed: ids(500), error: offline });
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it("sends 500 hosts in one request, and none for no hosts", async () => {
    const api = fakeApi();
    await scan(api as never, ids(500));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(await scan(api as never, [])).toEqual([]);
    expect(api.post).toHaveBeenCalledTimes(1);
  });
});
