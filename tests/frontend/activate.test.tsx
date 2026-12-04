import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import {
  renderWithApp,
  type RenderedPluginApp,
} from "@termix-ssh/plugin-sdk/testing";
import type { PluginManifest } from "@termix-ssh/plugin-sdk/manifest";
import { useToast, type TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import * as plugin from "../../src/frontend/index";
import manifestJson from "../../manifest.json";
import locales from "../../locales/en.json";
import type { MacInfo, PowerCheck } from "../../src/shared/mac";

const manifest = manifestJson as unknown as PluginManifest;

const macHost = {
  id: "13",
  name: "mac-studio",
  ip: "192.0.2.149",
  port: 22,
  tags: ["macos"],
  enableSsh: true,
};
const switchedHost = {
  id: "14",
  name: "mac-mini",
  ip: "192.0.2.199",
  port: 22,
  tags: [],
  enableSsh: true,
  pluginSettings: { "mac-manager": { enableMac: true } },
};
/** A Mac someone shared with this person to connect only. */
const sharedMac = {
  id: "18",
  name: "shared-mac",
  ip: "192.0.2.152",
  port: 22,
  tags: ["macos"],
  enableSsh: true,
  isShared: true,
  permissionLevel: "connect",
};
const linuxHost = {
  id: "1",
  name: "server",
  ip: "192.0.2.11",
  port: 22,
  tags: ["linux"],
  enableSsh: true,
};

const info: MacInfo = {
  user: "alice",
  name: "Alice's Mac Studio",
  version: "27.2",
  build: "27C55",
  model: "Mac17,4",
  chip: "Apple M5 Max",
  memoryBytes: 137438953472,
  uptimeSeconds: 60 * 86_400,
  diskTotalBytes: 4e12,
  diskFreeBytes: 3e12,
  diskHealth: "verified",
  diskSmart: {
    percentUsed: 2,
    spare: 100,
    spareThreshold: 99,
    bytesWritten: 2 * 1024 ** 4,
    mediaErrors: 0,
    temperatureC: 30,
  },
  battery: null,
  power: { sleep: "0", womp: "1" },
  sudo: { sleep: true, restart: false, shutdown: false },
  fileVault: true,
  authRestart: true,
  sshUnlock: true,
};

let rendered: RenderedPluginApp | null = null;

afterEach(async () => {
  await rendered?.deactivate();
  rendered = null;
});

const PASSWORDLESS = { sleep: true, restart: true, shutdown: true };
const NO_SUDOERS_LINE = { sleep: false, restart: false, shutdown: false };

function api(
  asleep: number[] = [],
  passwordless = PASSWORDLESS,
  fileVault: boolean | null = true,
  infoPatch: Partial<MacInfo> = {},
  checkPatch: Partial<PowerCheck> = {},
) {
  return {
    get: vi.fn(async (path: string) => {
      if (path === "/asleep") {
        return {
          data: { asleep: asleep.map((hostId) => ({ hostId, since: "" })) },
        };
      }
      if (path.endsWith("/sudo")) {
        return {
          data: {
            passwordless,
            fileVault,
            authRestart: true,
            sshUnlock: true,
            ...checkPatch,
          },
        };
      }
      if (path.endsWith("/info")) {
        return { data: { info: { ...info, ...infoPatch }, asleep: false } };
      }
      if (path.endsWith("/updates")) {
        return { data: { updates: ["macOS Tahoe 27.2.1"], message: "" } };
      }
      throw new Error(`unexpected ${path}`);
    }),
    post: vi.fn(async () => ({ data: { ok: true, disconnected: 2 } })),
  };
}

/** One choice of the ⌘ menu, by id. */
function item(
  action: {
    items?: (host: never) => { id: string; run: (...a: never[]) => void }[];
  },
  id: string,
) {
  return action.items!(macHost as never).find((entry) => entry.id === id)!;
}

/**
 * The plugin, with invokeAction reaching the actions it registered. The test
 * kit stubs invokeAction; the shell routes it between the plugin's frames.
 */
const wired = {
  ...plugin,
  activate(app: TermixApp) {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const register = app.registerAction.bind(app);
    app.registerAction = ((id, handler, options) => {
      handlers.set(id, handler as (...args: unknown[]) => unknown);
      return register(id, handler, options);
    }) as TermixApp["registerAction"];
    app.invokeAction = async (id, ...args) => handlers.get(id)?.(...args);
    return plugin.activate(app);
  },
};

describe("mac-manager activate", () => {
  it("registers the host button, badge, tab and Find Macs", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api() as never,
    });
    expect(rendered.registered.hostActions()).toEqual([
      expect.objectContaining({ id: "mac-manager" }),
    ]);
    expect(rendered.registered.tabs()).toEqual(["mac-manager"]);
    expect(rendered.registered.settingsComponents()).toEqual(["find-macs"]);
  });

  it("shows the button on Macs only, with the five choices", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api() as never,
    });
    expect(rendered.registered.hostActionsFor(macHost)).toHaveLength(1);
    expect(rendered.registered.hostActionsFor(switchedHost)).toHaveLength(1);
    expect(rendered.registered.hostActionsFor(linuxHost)).toHaveLength(0);
    expect(
      rendered.registered.hostActionsFor({ ...macHost, enableSsh: false }),
    ).toHaveLength(0);
    const [action] = rendered.registered.hostActionsFor(macHost);
    expect(action.items?.(macHost as never).map((item) => item.label)).toEqual([
      "Sleep",
      "Wake",
      "Restart",
      "Shut Down",
      "Mac Info",
    ]);
  });

  it("offers only Wake and Mac Info on a host shared to connect", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api() as never,
    });
    const [action] = rendered.registered.hostActionsFor(sharedMac);
    expect(
      action.items?.(sharedMac as never).map((item) => item.label),
    ).toEqual(["Wake", "Mac Info"]);
    const editable = { ...sharedMac, permissionLevel: "edit" };
    expect(action.items?.(editable as never)).toHaveLength(5);
  });

  it("opens Mac Info in the Mac's open tab, never a second one", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api() as never,
    });
    const shell = { openTab: vi.fn() };
    const [action] = rendered.registered.hostActionsFor(macHost);
    item(action, "info").run(macHost as never, shell as never);
    // Set even when the host list opens every host in a new tab.
    expect(shell.openTab).toHaveBeenCalledWith(
      expect.objectContaining({ id: "13" }),
      "mac-manager",
      { forceNewTab: false },
    );
  });

  it("asks before sleeping and posts to the route", async () => {
    const client = api();
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
    });
    const confirm = vi.spyOn(rendered.app, "confirm").mockResolvedValue(true);
    const [action] = rendered.registered.hostActionsFor(macHost);
    const sleep = action.items!(macHost as never)[0];
    sleep.run(macHost as never, {} as never);
    await waitFor(() =>
      expect(client.post).toHaveBeenCalledWith("/hosts/13/sleep", {}),
    );
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Put mac-studio to sleep?" }),
    );
  });

  // A frame has no Toaster, so only the shell's toasts are seen (not sonner's).
  it("says how it went through the shell's toasts", async () => {
    const client = api();
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
    });
    const toast = useToast();
    const info = vi.spyOn(toast, "info");
    const success = vi.spyOn(toast, "success");
    const [action] = rendered.registered.hostActionsFor(macHost);
    action.items!(macHost as never)[1].run(macHost as never, {} as never);
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith("mac-studio is awake."),
    );
    expect(info).toHaveBeenCalledWith("Waking mac-studio\u2026");

    vi.spyOn(rendered.app, "confirm").mockResolvedValue(true);
    action.items!(macHost as never)[0].run(macHost as never, {} as never);
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith(
        "mac-studio goes to sleep in a few seconds. Closed 2 connections.",
      ),
    );
  });

  it("does nothing when the person says no", async () => {
    const client = api();
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
    });
    vi.spyOn(rendered.app, "confirm").mockResolvedValue(false);
    const [action] = rendered.registered.hostActionsFor(macHost);
    item(action, "shutdown").run(macHost as never, {} as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.post).not.toHaveBeenCalled();
  });

  it("wakes without asking", async () => {
    const client = api();
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
    });
    const confirm = vi.spyOn(rendered.app, "confirm");
    const [action] = rendered.registered.hostActionsFor(macHost);
    action.items!(macHost as never)[1].run(macHost as never, {} as never);
    await waitFor(() =>
      expect(client.post).toHaveBeenCalledWith("/hosts/13/wake", {}),
    );
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("password", () => {
  it("asks for it in the Mac tab when no sudoers line allows the action", async () => {
    const client = api([], NO_SUDOERS_LINE);
    rendered = await renderWithApp(wired, {
      manifest,
      locales,
      api: client as never,
    });
    const confirm = vi.spyOn(rendered.app, "confirm");
    const shell = { openTab: vi.fn() };
    const [action] = rendered.registered.hostActionsFor(macHost);
    action.items!(macHost as never)[0].run(macHost as never, shell as never);
    await waitFor(() =>
      expect(shell.openTab).toHaveBeenCalledWith(
        expect.objectContaining({ id: "13" }),
        "mac-manager",
        { forceNewTab: false },
      ),
    );
    expect(confirm).not.toHaveBeenCalled();

    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    expect(await screen.findByText("Put mac-studio to sleep?")).toBeTruthy();
    const field = await screen.findByLabelText(
      "Password for alice on mac-studio",
    );
    fireEvent.change(field, { target: { value: "hunter2" } });
    fireEvent.submit(field.closest("form")!);
    await waitFor(() =>
      expect(client.post).toHaveBeenCalledWith("/hosts/13/sleep", {
        password: "hunter2",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Put mac-studio to sleep?")).toBeNull(),
    );
  });

  it("asks in the Mac tab on screen without opening another", async () => {
    rendered = await renderWithApp(wired, {
      manifest,
      locales,
      api: api([], NO_SUDOERS_LINE) as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    await screen.findByRole("button", { name: "Restart" });
    const shell = { openTab: vi.fn() };
    const [action] = rendered.registered.hostActionsFor(macHost);
    item(action, "shutdown").run(macHost as never, shell as never);
    expect(await screen.findByText("Shut Down mac-studio?")).toBeTruthy();
    expect(shell.openTab).not.toHaveBeenCalled();
  });

  it("brings up the open Mac tab and asks there once it shows", async () => {
    rendered = await renderWithApp(wired, {
      manifest,
      locales,
      api: api([], NO_SUDOERS_LINE) as never,
    });
    // A Mac tab in the background: it must not get the ask.
    rendered.renderTab("mac-manager", { host: macHost, isVisible: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const shell = { openTab: vi.fn() };
    const [action] = rendered.registered.hostActionsFor(macHost);
    item(action, "shutdown").run(macHost as never, shell as never);
    await waitFor(() =>
      expect(shell.openTab).toHaveBeenCalledWith(
        expect.objectContaining({ id: "13" }),
        "mac-manager",
        { forceNewTab: false },
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Shut Down mac-studio?")).toBeNull();

    // The shell shows the tab.
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    expect(await screen.findAllByText("Shut Down mac-studio?")).toHaveLength(1);
  });

  it("keeps the dialog open when the Mac doesn't take it", async () => {
    const client = api([], NO_SUDOERS_LINE);
    client.post.mockRejectedValueOnce({
      response: {
        data: { code: "wrong-password", error: "The Mac didn't take it" },
      },
    });
    rendered = await renderWithApp(wired, {
      manifest,
      locales,
      api: client as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    // info says only Sleep is passwordless, so Restart asks right away.
    fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
    expect(client.get).not.toHaveBeenCalledWith("/hosts/13/sudo");
    const field = await screen.findByLabelText(
      "Password for alice on mac-studio",
    );
    fireEvent.change(field, { target: { value: "wrong" } });
    fireEvent.submit(field.closest("form")!);
    expect(await screen.findByText(locales.password.wrong)).toBeTruthy();
    expect((field as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Restart mac-studio?")).toBeTruthy();
  });

  it("asks only yes or no where the sudoers line covers the action", async () => {
    const client = api();
    rendered = await renderWithApp(wired, {
      manifest,
      locales,
      api: client as never,
    });
    const confirm = vi.spyOn(rendered.app, "confirm").mockResolvedValue(true);
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    // info says Sleep is passwordless.
    fireEvent.click(await screen.findByRole("button", { name: "Sleep" }));
    await waitFor(() =>
      expect(client.post).toHaveBeenCalledWith("/hosts/13/sleep", {}),
    );
    expect(confirm).toHaveBeenCalled();
    expect(screen.queryByLabelText(/Password for/)).toBeNull();
  });
});

describe("FileVault", () => {
  /** Restart from the ⌘ menu, then the Mac tab that opens for it. */
  async function restartFromMenu(client: ReturnType<typeof api>) {
    rendered = await renderWithApp(wired, {
      manifest,
      locales,
      api: client as never,
    });
    const confirm = vi.spyOn(rendered.app, "confirm");
    const shell = { openTab: vi.fn() };
    const [action] = rendered.registered.hostActionsFor(macHost);
    item(action, "restart").run(macHost as never, shell as never);
    await waitFor(() => expect(shell.openTab).toHaveBeenCalled());
    expect(confirm).not.toHaveBeenCalled();
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    await screen.findByText("Restart mac-studio?");
  }

  it("offers Restart and Unlock in Restart's dialog where FileVault is on", async () => {
    const client = api();
    // The sudoers line covers Restart, but the dialog still opens for the choice.
    await restartFromMenu(client);
    expect(
      screen.getByText(locales.confirm.restart.descriptionOff),
    ).toBeTruthy();
    expect(screen.getByText(locales.confirm.restart.unlockLine)).toBeTruthy();
    const unlock = screen.getByRole("button", { name: "Restart and Unlock" });
    // Both restart the Mac the same way, so they look the same.
    expect(unlock.className).toBe(
      screen.getByRole("button", { name: "Restart" }).className,
    );
    expect(unlock.getAttribute("title")).toBe(
      locales.confirm["restart-unlock"].hint,
    );
    // Restart needs no password here; Restart and Unlock does.
    expect((unlock as HTMLButtonElement).disabled).toBe(true);
    const field = await screen.findByLabelText(
      "Password for alice on mac-studio",
    );
    fireEvent.change(field, { target: { value: "hunter2" } });
    fireEvent.click(unlock);
    await waitFor(() =>
      expect(client.post).toHaveBeenCalledWith("/hosts/13/restart-unlock", {
        password: "hunter2",
      }),
    );
  });

  it("restarts plainly from the same dialog, without a password where sudo needs none", async () => {
    const client = api();
    await restartFromMenu(client);
    const restart = screen.getByRole("button", { name: "Restart" });
    expect((restart as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(restart);
    await waitFor(() =>
      expect(client.post).toHaveBeenCalledWith("/hosts/13/restart", {}),
    );
  });

  it("asks only yes or no to restart where FileVault is off", async () => {
    const client = api([], PASSWORDLESS, false);
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
    });
    const confirm = vi.spyOn(rendered.app, "confirm").mockResolvedValue(false);
    const [action] = rendered.registered.hostActionsFor(macHost);
    item(action, "restart").run(macHost as never, {} as never);
    await waitFor(() =>
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          description: locales.confirm.restart.descriptionOff,
        }),
      ),
    );
  });

  it("offers no unlock where FileVault is off", async () => {
    rendered = await renderWithApp(wired, {
      manifest,
      locales,
      api: api([], NO_SUDOERS_LINE, false, { fileVault: false }) as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
    await screen.findByText("Restart mac-studio?");
    expect(
      screen.queryByRole("button", { name: "Restart and Unlock" }),
    ).toBeNull();
  });

  it("warns in Restart's window where only someone at the Mac can unlock FileVault", async () => {
    // No Restart and Unlock, and SSH can't unlock it (Intel, or macOS before 26).
    const client = api([], NO_SUDOERS_LINE, true, {
      authRestart: false,
      sshUnlock: false,
    });
    rendered = await renderWithApp(wired, {
      manifest,
      locales,
      api: client as never,
    });
    const success = vi.spyOn(useToast(), "success");
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
    await screen.findByText("Restart mac-studio?");
    expect(
      screen.getByText(locales.confirm.restart.descriptionOff),
    ).toBeTruthy();
    const warning = screen.getByText(locales.confirm.restart.lockedLine);
    expect(warning.className).toContain("text-warning");
    expect(
      screen.queryByRole("button", { name: "Restart and Unlock" }),
    ).toBeNull();
    const field = await screen.findByLabelText(
      "Password for alice on mac-studio",
    );
    fireEvent.change(field, { target: { value: "hunter2" } });
    fireEvent.submit(field.closest("form")!);
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith(
        locales.done.restartLocked.replace("{{name}}", "mac-studio"),
      ),
    );
  });

  it("warns beside plain Restart where Restart and Unlock is the only remote way back", async () => {
    // Restart and Unlock works, but SSH can't unlock FileVault after a plain
    // Restart (Intel, or macOS before 26): say so before, not after.
    rendered = await renderWithApp(wired, {
      manifest,
      locales,
      api: api([], NO_SUDOERS_LINE, true, { sshUnlock: false }) as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
    await screen.findByText("Restart mac-studio?");
    const warning = screen.getByText(locales.confirm.restart.unlockOnlyLine);
    expect(warning.className).toContain("text-warning");
    expect(screen.queryByText(locales.confirm.restart.unlockLine)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Restart and Unlock" }),
    ).toBeTruthy();
  });

  it("says to unlock from a terminal where SSH can", async () => {
    rendered = await renderWithApp(wired, {
      manifest,
      locales,
      api: api([], NO_SUDOERS_LINE, true, { authRestart: false }) as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
    await screen.findByText("Restart mac-studio?");
    expect(
      screen.getByText(locales.confirm.restart.descriptionOn),
    ).toBeTruthy();
    expect(screen.queryByText(locales.confirm.restart.lockedLine)).toBeNull();
  });

  it("warns in the yes or no question too, where the sudoers line skips the password", async () => {
    const client = api(
      [],
      PASSWORDLESS,
      true,
      {},
      {
        authRestart: false,
        sshUnlock: false,
      },
    );
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
    });
    const confirm = vi.spyOn(rendered.app, "confirm").mockResolvedValue(false);
    const [action] = rendered.registered.hostActionsFor(macHost);
    item(action, "restart").run(macHost as never, {} as never);
    await waitFor(() =>
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          description: `${locales.confirm.restart.descriptionOff} ${locales.confirm.restart.lockedLine}`,
        }),
      ),
    );
  });

  it("shows FileVault in Mac Info", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api() as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    expect(await screen.findByText("FileVault")).toBeTruthy();
    // The choice lives in Restart's dialog, not as a button of its own.
    expect(
      screen.queryByRole("button", { name: "Restart and Unlock" }),
    ).toBeNull();
  });
});

describe("Mac tab", () => {
  it("shows the Mac's details and the setup command", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api() as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    expect(await screen.findByText("Mac17,4")).toBeTruthy();
    expect(screen.getByText("Apple M5 Max")).toBeTruthy();
    expect(screen.getByText("128 GB")).toBeTruthy();
    expect(screen.getByText("27.2 (27C55)")).toBeTruthy();
    expect(screen.getByText("60 d 0 h")).toBeTruthy();
    expect(screen.getByText("Disk health")).toBeTruthy();
    expect(screen.getByText("Verified")).toBeTruthy();
    // Inset like the other sections: TileFrame and InfoGrid add no padding.
    expect(screen.getByText("Mac17,4").closest("dl")?.className).toContain(
      "p-3",
    );
    expect(screen.getByText(/sudo -u root visudo -cf/)).toBeTruthy();
    // Root named here too: with a sudoers runas_default, plain sudo rm runs
    // as another user and can't delete the file.
    expect(
      screen.getByText("sudo -u root rm /etc/sudoers.d/termix-mac-manager"),
    ).toBeTruthy();
  });

  it("warns when the disk is failing", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api([], PASSWORDLESS, true, { diskHealth: "failing" }) as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    const warning = await screen.findByText("Failing. Back up this Mac now.");
    expect(warning.closest("span")?.className).toContain("text-warning");
  });

  it("shows the startup disk's wear, data written and temperature", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api() as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    expect(await screen.findByText("Startup disk")).toBeTruthy();
    expect(screen.getByText("2% of rated life")).toBeTruthy();
    expect(screen.getByText("100%")).toBeTruthy();
    expect(screen.getByText("2.0 TB")).toBeTruthy();
    expect(screen.getByText("None")).toBeTruthy();
    expect(screen.getByText("30 °C")).toBeTruthy();
    expect(
      screen.getByText("2% of rated life").closest(".text-warning"),
    ).toBeNull();
  });

  it("warns past the rated life, below the spare threshold and on data errors", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api([], PASSWORDLESS, true, {
        diskSmart: {
          percentUsed: 103,
          spare: 5,
          spareThreshold: 10,
          bytesWritten: null,
          mediaErrors: 3,
          temperatureC: null,
        },
      }) as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    for (const text of ["103% of rated life", "5%", "3"]) {
      const value = await screen.findByText(text);
      expect(value.closest("span")?.className).toContain("text-warning");
    }
    expect(screen.queryByText("Data written")).toBeNull();
    expect(screen.queryByText("Temperature")).toBeNull();
  });

  it("leaves out disk health and the startup disk when the disk doesn't report them", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api([], PASSWORDLESS, true, {
        diskHealth: null,
        diskSmart: null,
      }) as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    expect(await screen.findByText("Mac17,4")).toBeTruthy();
    expect(screen.queryByText("Disk health")).toBeNull();
    expect(screen.queryByText("Startup disk")).toBeNull();
  });

  it("explains a refused sign-in and opens a terminal to unlock FileVault", async () => {
    const client = api();
    client.get.mockImplementation(async (path: string) => {
      if (path === "/asleep") return { data: { asleep: [] } };
      throw {
        response: {
          data: { code: "sign-in-refused", error: "Termix can't sign in" },
        },
      };
    });
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
    });
    const connect = vi
      .spyOn(rendered.app.tabs, "connectHost")
      .mockImplementation(() => {});
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    expect(
      await screen.findByText("Termix can't sign in to mac-studio"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ id: "13" }));
  });

  it("says in its own words when the Mac doesn't answer", async () => {
    const client = api();
    client.get.mockImplementation(async (path: string) => {
      if (path === "/asleep") return { data: { asleep: [] } };
      throw {
        response: {
          data: {
            code: "unreachable",
            error: "connect EHOSTUNREACH 192.0.2.149:22",
          },
        },
      };
    });
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    expect(
      await screen.findByText(
        "mac-studio didn't answer. It may be off or offline.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("connect EHOSTUNREACH 192.0.2.149:22"),
    ).toBeTruthy();
  });

  it("leaves out Sleep, Restart and Shut Down on a host shared to connect", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api([], NO_SUDOERS_LINE) as never,
    });
    rendered.renderTab("mac-manager", { host: sharedMac, isVisible: true });
    expect(await screen.findByText(locales.power.noEdit)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sleep" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Shut Down" })).toBeNull();
    expect(screen.queryByText(/sudo -u root visudo -cf/)).toBeNull();
  });

  it("doesn't ask a sleeping Mac anything", async () => {
    const client = api([13]);
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    expect(await screen.findByText("mac-studio is asleep")).toBeTruthy();
    expect(client.get).not.toHaveBeenCalledWith("/hosts/13/info");
  });

  it("lists waiting software updates", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api() as never,
    });
    rendered.renderTab("mac-manager", { host: macHost, isVisible: true });
    fireEvent.click(await screen.findByText(locales.updates.check));
    expect(await screen.findByText("macOS Tahoe 27.2.1")).toBeTruthy();
  });
});

describe("Mac management list", () => {
  const untaggedMac = {
    id: "15",
    name: "mac-air",
    ip: "192.0.2.150",
    port: 22,
    tags: [],
    enableSsh: true,
  };
  const rdpOnly = {
    id: "16",
    name: "windows",
    ip: "192.0.2.206",
    port: 22,
    tags: [],
    enableSsh: false,
  };
  const sharedToView = {
    id: "17",
    name: "someone-elses-mac",
    ip: "192.0.2.151",
    port: 22,
    tags: [],
    enableSsh: true,
    isShared: true,
    permissionLevel: "connect",
  };
  const scanRow = (hostId: number, name: string, os: string) => ({
    hostId,
    name,
    os,
    enabled: false,
    tagged: false,
    error: null,
  });

  async function renderList(client: Record<string, unknown>) {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
      hosts: [
        macHost,
        switchedHost,
        linuxHost,
        untaggedMac,
        rdpOnly,
        sharedToView,
      ],
    });
    rendered.renderSettingsComponent("find-macs", {
      pluginId: "mac-manager",
      values: {},
      setValue: () => {},
      running: true,
    });
  }

  const switchFor = (name: string) =>
    screen.getByRole("switch", { name }) as HTMLButtonElement;

  it("lists every SSH host the user can edit, with its switch", async () => {
    await renderList({ get: vi.fn(), post: vi.fn() });
    expect(await screen.findByText("server")).toBeTruthy();
    expect(screen.queryByText("windows")).toBeNull();
    expect(screen.queryByText("someone-elses-mac")).toBeNull();
    expect(switchFor("mac-mini").getAttribute("aria-checked")).toBe("true");
    expect(switchFor("server").getAttribute("aria-checked")).toBe("false");
    // A tagged host is a Mac whatever its switch says.
    expect(switchFor("mac-studio").getAttribute("aria-checked")).toBe("true");
    expect(switchFor("mac-studio").disabled).toBe(true);
  });

  it("turns a host on and off from its switch", async () => {
    const client = {
      get: vi.fn(),
      post: vi.fn(async (_path: string, body: { hostIds: number[] }) => ({
        data: { hostIds: body.hostIds },
      })),
    };
    await renderList(client);
    fireEvent.click(await screen.findByRole("switch", { name: "server" }));
    await waitFor(() =>
      expect(client.post).toHaveBeenCalledWith("/enable", {
        hostIds: [1],
        enabled: true,
      }),
    );
    expect(switchFor("server").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(switchFor("mac-mini"));
    await waitFor(() =>
      expect(client.post).toHaveBeenCalledWith("/enable", {
        hostIds: [14],
        enabled: false,
      }),
    );
  });

  it("puts a switch back for a host the save skipped", async () => {
    // The save succeeds, but the server skips a host the person can no longer
    // edit and answers only the ones it changed.
    const client = {
      get: vi.fn(),
      post: vi.fn(async () => ({ data: { hostIds: [] } })),
    };
    await renderList(client);
    const error = vi.spyOn(useToast(), "error");
    fireEvent.click(await screen.findByRole("switch", { name: "server" }));
    await waitFor(() => expect(client.post).toHaveBeenCalled());
    await waitFor(() =>
      expect(switchFor("server").getAttribute("aria-checked")).toBe("false"),
    );
    // Not silently: the person learns why the switch went back.
    expect(error).toHaveBeenCalledWith(
      locales.find.skippedHost.replace("{{name}}", "server"),
    );
  });

  it("says how many Macs it couldn't turn on, and not that it turned on none", async () => {
    // Find Macs finds two Macs that are off, and the server skips both.
    const client = {
      get: vi.fn(),
      post: vi.fn(async (path: string) =>
        path === "/scan"
          ? {
              data: {
                rows: [
                  scanRow(1, "server", "Darwin"),
                  scanRow(15, "mac-air", "Darwin"),
                ],
              },
            }
          : { data: { hostIds: [] } },
      ),
    };
    await renderList(client);
    const error = vi.spyOn(useToast(), "error");
    const success = vi.spyOn(useToast(), "success");
    fireEvent.click(await screen.findByText(locales.find.button));
    fireEvent.click(
      await screen.findByText("Turn on Mac management for 2 hosts"),
    );
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        locales.find.skipped_other.replace("{{count}}", "2"),
      ),
    );
    expect(success).not.toHaveBeenCalled();
    expect(switchFor("mac-air").getAttribute("aria-checked")).toBe("false");
  });

  it("puts a switch back when saving fails", async () => {
    const client = {
      get: vi.fn(),
      post: vi.fn(async () => {
        throw new Error("offline");
      }),
    };
    await renderList(client);
    fireEvent.click(await screen.findByRole("switch", { name: "server" }));
    await waitFor(() =>
      expect(switchFor("server").getAttribute("aria-checked")).toBe("false"),
    );
  });

  it("keeps the Macs saved before a failed batch, and shows them", async () => {
    // 501 Macs to turn on go out as 500 and 1, and the second request fails.
    const macs = Array.from({ length: 501 }, (_, i) => ({
      id: String(1000 + i),
      name: `mac-${i}`,
      ip: `192.0.2.${i % 250}`,
      port: 22,
      tags: [],
      enableSsh: true,
    }));
    let failed = 0;
    const client = {
      get: vi.fn(),
      post: vi.fn(async (path: string, body: { hostIds: number[] }) => {
        if (path === "/scan") {
          return {
            data: {
              rows: body.hostIds.map((id) =>
                scanRow(id, `mac-${id - 1000}`, "Darwin"),
              ),
            },
          };
        }
        if (body.hostIds.length === 1) {
          failed = body.hostIds[0];
          throw new Error("offline");
        }
        return { data: { hostIds: body.hostIds } };
      }),
    };
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: client as never,
      hosts: macs,
    });
    const invoke = vi.spyOn(rendered.app, "invokeAction");
    const error = vi.spyOn(useToast(), "error");
    rendered.renderSettingsComponent("find-macs", {
      pluginId: "mac-manager",
      values: {},
      setValue: () => {},
      running: true,
    });
    fireEvent.click(await screen.findByText(locales.find.button));
    fireEvent.click(
      await screen.findByText(/Turn on Mac management for 501 hosts/),
    );
    await waitFor(() => expect(error).toHaveBeenCalled());
    const name = (id: number) => `mac-${id - 1000}`;
    expect(switchFor(name(failed)).getAttribute("aria-checked")).toBe("false");
    const saved = macs
      .map((mac) => Number(mac.id))
      .filter((id) => id !== failed);
    expect(saved).toHaveLength(500);
    for (const id of saved) {
      expect(switchFor(name(id)).getAttribute("aria-checked")).toBe("true");
    }
    // The host list reloads, so the ⌘ button shows on the Macs saved.
    expect(invoke).toHaveBeenCalledWith("mac-manager.hosts-saved");
  }, 30_000);

  it("finds the Macs and turns them on", async () => {
    const client = {
      get: vi.fn(),
      post: vi.fn(async (path: string, body?: { hostIds: number[] }) =>
        path === "/scan"
          ? {
              data: {
                rows: [
                  scanRow(1, "server", "Linux"),
                  scanRow(13, "mac-studio", "Darwin"),
                  scanRow(14, "mac-mini", "Darwin"),
                  scanRow(15, "mac-air", "Darwin"),
                ],
              },
            }
          : { data: { hostIds: body?.hostIds ?? [] } },
      ),
    };
    await renderList(client);
    fireEvent.click(await screen.findByText(locales.find.button));
    // Only the hosts listed, so only hosts this person can edit.
    await waitFor(() =>
      expect(client.post).toHaveBeenCalledWith("/scan", {
        hostIds: expect.any(Array),
      }),
    );
    const sent = client.post.mock.calls[0][1] as { hostIds: number[] };
    expect([...sent.hostIds].sort((a, b) => a - b)).toEqual([1, 13, 14, 15]);
    // mac-studio is tagged and mac-mini is on already: only mac-air is left.
    fireEvent.click(
      await screen.findByText("Turn on Mac management for 1 host"),
    );
    await waitFor(() =>
      expect(client.post).toHaveBeenCalledWith("/enable", {
        hostIds: [15],
        enabled: true,
      }),
    );
    expect(switchFor("mac-air").getAttribute("aria-checked")).toBe("true");
  });

  it("says so when it finds no other Macs", async () => {
    const client = {
      get: vi.fn(),
      post: vi.fn(async () => ({
        data: {
          rows: [
            scanRow(1, "server", "Linux"),
            scanRow(14, "mac-mini", "Darwin"),
          ],
        },
      })),
    };
    await renderList(client);
    fireEvent.click(await screen.findByText(locales.find.button));
    expect(await screen.findByText(locales.find.none)).toBeTruthy();
  });
});
