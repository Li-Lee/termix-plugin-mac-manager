import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Router } from "express";
import {
  createMockCtx,
  type MockPluginContext,
} from "@termix-ssh/plugin-sdk/testing";
import type {
  PluginConnectPolicyInput,
  PluginHostSummary,
  PluginSshExecResult,
} from "@termix-ssh/plugin-sdk/backend";
import type { PluginManifest } from "@termix-ssh/plugin-sdk/manifest";
import manifestJson from "../../manifest.json";
import { activate } from "../../src/backend/index.js";
import type { ScriptRunner } from "../../src/backend/routes.js";
import { SUDO_OK, UNLOCK_FAILED } from "../../src/backend/scripts.js";
import { ALL_SET_UP, MAC_INFO_OUTPUT, STUDIO_CHECK } from "./fixtures.js";
import {
  llFolderPassword,
  llNoPassword,
  llOld,
  listingMac,
  type Listing,
} from "./sudo-listing.js";

const manifest = manifestJson as unknown as PluginManifest;

function host(
  id: number,
  name: string,
  tags: string | null,
): PluginHostSummary {
  return {
    id,
    userId: "user-1",
    name,
    ip: `192.0.2.${id}`,
    port: 22,
    username: "alice",
    tags,
    folder: null,
    authType: "credential",
  };
}

const MAC = host(13, "mac-studio", "macos");
const SWITCHED = host(14, "mac-mini", null);
const LINUX = host(1, "server", "linux");

const ok = (stdout: string, code = 0): PluginSshExecResult => ({
  stdout,
  stderr: "",
  code,
  truncated: false,
  timedOut: false,
});

let mock: MockPluginContext;
let server: http.Server;
let port: number;
let runner: ReturnType<typeof vi.fn<ScriptRunner>>;

async function start(permissions = ["mac-manager.use"]) {
  let router: Router | null = null;
  mock = createMockCtx({
    pluginId: manifest.id,
    manifest,
    sandbox: true,
    capabilities: manifest.capabilities,
    router: () => (router = express.Router()),
    permissions,
    hosts: [MAC, SWITCHED, LINUX],
  });
  runner = vi.fn<ScriptRunner>(async () => ok(MAC_INFO_OUTPUT));
  await activate(mock.ctx, runner);
  await mock.ctx.settings.setHost(SWITCHED.id, "enableMac", true);

  const app = express();
  app.use(express.json());
  app.use((_req, _res, next) => {
    mock.setActor("user-1");
    next();
  });
  app.use((req, res, next) => router!(req, res, next));
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as AddressInfo).port;
}

/**
 * Closes the server and every connection to it. fetch keeps connections
 * alive, and the next test's server can get the same port, so a kept
 * connection would otherwise reach the old server.
 */
async function stop() {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

beforeEach(async () => {
  await start();
});

afterEach(async () => {
  await stop();
});

async function request(method: string, path: string, body?: unknown) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

function policyInput(
  hostId: number,
  extra: Partial<PluginConnectPolicyInput> = {},
): PluginConnectPolicyInput {
  return {
    userId: "user-1",
    hostId,
    protocol: "ssh",
    purpose: "tmux-monitor",
    profile: "background",
    interactive: false,
    origin: "tmux-monitor",
    stepUpAt: null,
    ...extra,
  } as PluginConnectPolicyInput;
}

const policy = () => mock.connectPolicyProviders[0];

/** The sudo check passes, then the detached command starts. */
function sudoActionStarts() {
  runner
    .mockResolvedValueOnce(ok(ALL_SET_UP))
    .mockResolvedValueOnce(ok("ok\n"));
}

describe("info", () => {
  it("answers what a tagged Mac reports", async () => {
    const res = await request("GET", `/hosts/${MAC.id}/info`);
    expect(res.status).toBe(200);
    expect(res.body.info).toMatchObject({
      model: "Mac17,4",
      user: "alice",
      uptimeSeconds: 259200,
    });
    expect(res.body.asleep).toBe(false);
    expect(runner).toHaveBeenCalledWith(
      MAC.id,
      expect.stringContaining("sw_vers"),
      undefined,
    );
  });

  it("works for a host with the switch on and no tag", async () => {
    const res = await request("GET", `/hosts/${SWITCHED.id}/info`);
    expect(res.status).toBe(200);
  });

  it("refuses a host that isn't marked as a Mac, without connecting", async () => {
    const res = await request("GET", `/hosts/${LINUX.id}/info`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("not-enabled");
    expect(runner).not.toHaveBeenCalled();
  });

  it("says when the host turns out not to be a Mac", async () => {
    runner.mockResolvedValueOnce(ok("os=Linux\n"));
    const res = await request("GET", `/hosts/${MAC.id}/info`);
    expect(res.body.code).toBe("not-mac");
  });

  it("answers 404 for a host the user can't reach", async () => {
    expect((await request("GET", "/hosts/999/info")).status).toBe(404);
    expect((await request("GET", "/hosts/abc/info")).status).toBe(400);
  });

  it("says when the Mac turns down the sign-in, as a FileVault Mac does after a restart", async () => {
    runner.mockRejectedValueOnce(
      new Error("All configured authentication methods failed"),
    );
    const res = await request("GET", `/hosts/${MAC.id}/info`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("sign-in-refused");
    expect(res.body.error).toContain("FileVault");
  });

  it("turns a failed connection into a 409 with the reason", async () => {
    runner.mockRejectedValueOnce(new Error("Host key not verified"));
    const res = await request("GET", `/hosts/${MAC.id}/info`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      code: "unreachable",
      error: "Host key not verified",
    });
  });
});

describe("sleep", () => {
  it("starts the sleep, marks the host and closes its connections", async () => {
    sudoActionStarts();
    const res = await request("POST", `/hosts/${MAC.id}/sleep`);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(runner.mock.calls[1][1]).toContain(
      "sleep 3; sudo -n -u root /usr/bin/pmset sleepnow",
    );
    expect(mock.disconnects).toEqual([
      { hostId: MAC.id, reason: "Put to sleep from Mac Manager" },
    ]);
    expect((await request("GET", "/asleep")).body.asleep).toEqual([
      { hostId: MAC.id, since: expect.any(String) },
    ]);
  });

  it("asks for the password when no sudoers line allows it", async () => {
    // A password rule like (ALL) ALL prints no sudo_nopasswd line.
    runner.mockResolvedValueOnce(ok(""));
    const res = await request("POST", `/hosts/${MAC.id}/sleep`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("password-required");
    expect(runner).toHaveBeenCalledTimes(1);
    expect(mock.disconnects).toEqual([]);
    expect((await request("GET", "/asleep")).body.asleep).toEqual([]);
  });

  // The real check script, with sudo answering as it did for each setup.
  async function sleepWith(listing: Listing) {
    const mac = await listingMac(listing);
    try {
      runner
        .mockImplementationOnce(async (_hostId, script) => {
          const result = await mac.run(script);
          return ok(result.stdout, result.code);
        })
        // The detached sleep, if the route gets that far.
        .mockResolvedValueOnce(ok("ok\n"));
      return await request("POST", `/hosts/${MAC.id}/sleep`);
    } finally {
      await mac.done();
    }
  }

  it("keeps everyone connected when a later sudoers rule wants a password", async () => {
    // NOPASSWD for pmset sleepnow, then PASSWD: /usr/bin/. sudo uses the folder
    // rule, so the detached sudo -n would fail unseen after Termix had cut
    // every connection and marked the Mac asleep.
    const res = await sleepWith({
      rules: [
        "(root) NOPASSWD: /usr/bin/pmset sleepnow",
        "(root) PASSWD: /usr/bin/",
      ],
      entries: { sleep: llFolderPassword("/usr/bin/pmset sleepnow") },
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("password-required");
    expect(runner).toHaveBeenCalledTimes(1);
    expect(mock.disconnects).toEqual([]);
    expect((await request("GET", "/asleep")).body.asleep).toEqual([]);
  });

  it("sleeps without a password on sudo before 1.9.15 with the plugin's sudoers line", async () => {
    // Old sudo says only that it would run the command; the line is last.
    const res = await sleepWith({
      rules: [
        "(ALL) ALL",
        "(root) NOPASSWD: /usr/bin/pmset sleepnow, /sbin/shutdown -r now, /sbin/shutdown -h now",
      ],
      entries: { sleep: llOld("/usr/bin/pmset sleepnow") },
    });
    expect(res.status).toBe(200);
    expect(runner.mock.calls[1][1]).toContain(
      "sudo -n -u root /usr/bin/pmset sleepnow",
    );
    expect(mock.disconnects).toHaveLength(1);
  });

  it("sleeps without a password where sudo's own entry needs none", async () => {
    const res = await sleepWith({
      rules: ["(ALL) ALL", "(root) NOPASSWD: /usr/bin/pmset sleepnow"],
      entries: { sleep: llNoPassword("/usr/bin/pmset sleepnow") },
    });
    expect(res.status).toBe(200);
    expect(runner.mock.calls[1][1]).toContain(
      "sudo -n -u root /usr/bin/pmset sleepnow",
    );
    expect(mock.disconnects).toHaveLength(1);
  });

  it("sleeps with the password, which only sudo's stdin gets", async () => {
    runner
      .mockResolvedValueOnce(ok(""))
      .mockResolvedValueOnce(ok(`${SUDO_OK}\n`));
    const res = await request("POST", `/hosts/${MAC.id}/sleep`, {
      password: "hunter2",
    });
    expect(res.status).toBe(200);
    const [hostId, stdin, options] = runner.mock.calls[1];
    expect(hostId).toBe(MAC.id);
    expect(stdin).toBe("hunter2\n");
    expect(options?.command).toContain("sudo -k -S -p");
    expect(options?.command).toContain("sleep 3; /usr/bin/pmset sleepnow");
    expect(options?.command).not.toContain("hunter2");
    expect(mock.disconnects).toHaveLength(1);
    expect(mock.audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(mock.audits)).not.toContain("hunter2");
  });

  it("reports a failure that isn't sudo's as failed, not as a wrong password", async () => {
    runner.mockResolvedValueOnce(ok("")).mockResolvedValueOnce({
      ...ok("", 1),
      stderr: "sh: Syntax error: Unterminated quoted string\n",
    });
    const res = await request("POST", `/hosts/${MAC.id}/sleep`, {
      password: "hunter2",
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("failed");
    expect(mock.disconnects).toEqual([]);
  });

  it("tells someone who can only connect that Sleep needs edit access", async () => {
    vi.spyOn(mock.ctx.hosts, "checkAccess").mockImplementation(
      async (_hostId, level) => ({ hasAccess: level === "connect" }) as never,
    );
    const res = await request("POST", `/hosts/${MAC.id}/sleep`, {
      password: "hunter2",
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("no-edit-access");
    expect(runner).not.toHaveBeenCalled();
  });

  it("says when the Mac doesn't take the password, and leaves the host alone", async () => {
    runner.mockResolvedValueOnce(ok("")).mockResolvedValueOnce({
      ...ok("", 1),
      stderr: "Sorry, try again.\nsudo: 1 incorrect password attempt\n",
    });
    const res = await request("POST", `/hosts/${MAC.id}/sleep`, {
      password: "wrong",
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("wrong-password");
    expect(JSON.stringify(res.body)).not.toContain('wrong"');
    expect(mock.disconnects).toEqual([]);
    expect((await request("GET", "/asleep")).body.asleep).toEqual([]);
  });

  it("says when the user can't use sudo at all", async () => {
    runner.mockResolvedValueOnce(ok("")).mockResolvedValueOnce({
      ...ok("", 1),
      stderr: "alice is not in the sudoers file.\n",
    });
    const res = await request("POST", `/hosts/${MAC.id}/sleep`, {
      password: "hunter2",
    });
    expect(res.body.code).toBe("not-sudoer");
  });

  it("refuses a password sudo could never take, without connecting", async () => {
    for (const password of ["", "a\nb", 42]) {
      const res = await request("POST", `/hosts/${MAC.id}/sleep`, {
        password,
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("bad-password");
    }
    expect(runner).not.toHaveBeenCalled();
  });

  it("uses the sudoers line when there is one, even with a password", async () => {
    sudoActionStarts();
    const res = await request("POST", `/hosts/${MAC.id}/sleep`, {
      password: "hunter2",
    });
    expect(res.status).toBe(200);
    expect(runner.mock.calls[1][1]).toContain("sudo -n -u root /usr/bin/pmset");
    expect(JSON.stringify(runner.mock.calls)).not.toContain("hunter2");
  });

  it("keeps background work and status checks away until someone wakes it", async () => {
    sudoActionStarts();
    await request("POST", `/hosts/${MAC.id}/sleep`);
    expect(policy().probes).toBe(true);
    expect(await policy().check(policyInput(MAC.id))).toMatchObject({
      decision: "deny",
    });
    expect(
      await policy().check(
        policyInput(MAC.id, { profile: "probe", origin: "core" }),
      ),
    ).toMatchObject({
      decision: "deny",
    });
    expect(await policy().check(policyInput(LINUX.id))).toEqual({
      decision: "allow",
    });
    // Our own connections always get through.
    expect(
      await policy().check(policyInput(MAC.id, { origin: "mac-manager" })),
    ).toEqual({
      decision: "allow",
    });
  });

  it("lets a person open a terminal, which wakes the Mac and clears the mark", async () => {
    sudoActionStarts();
    await request("POST", `/hosts/${MAC.id}/sleep`);
    const opened = await policy().check(
      policyInput(MAC.id, {
        interactive: true,
        profile: "terminal",
        origin: "ssh-terminal",
      }),
    );
    expect(opened).toEqual({ decision: "allow" });
    await vi.waitFor(async () =>
      expect((await request("GET", "/asleep")).body.asleep).toEqual([]),
    );
    expect(await policy().check(policyInput(MAC.id))).toEqual({
      decision: "allow",
    });
  });

  it("remembers sleeping hosts across a restart of the plugin", async () => {
    sudoActionStarts();
    await request("POST", `/hosts/${MAC.id}/sleep`);
    const saved = mock.kv.get("asleep");
    expect(saved).toHaveProperty(String(MAC.id));
  });
});

describe("passwordless check", () => {
  it("says which actions the sudoers line covers", async () => {
    runner.mockResolvedValueOnce(ok("sudo_nopasswd=sleep\n"));
    const res = await request("GET", `/hosts/${MAC.id}/sudo`);
    expect(res.status).toBe(200);
    expect(res.body.passwordless).toEqual({
      sleep: true,
      restart: false,
      shutdown: false,
    });
  });

  it("says whether FileVault is on, Restart and Unlock works and SSH can unlock it", async () => {
    runner.mockResolvedValueOnce(ok(STUDIO_CHECK));
    const res = await request("GET", `/hosts/${MAC.id}/sudo`);
    expect(res.body).toMatchObject({
      fileVault: true,
      authRestart: true,
      sshUnlock: true,
    });
    expect(res.body).not.toHaveProperty("user");
  });

  it("refuses a host that isn't a Mac, without connecting", async () => {
    const res = await request("GET", `/hosts/${LINUX.id}/sudo`);
    expect(res.status).toBe(409);
    expect(runner).not.toHaveBeenCalled();
  });
});

describe("wake", () => {
  it("clears the mark and wakes the Mac fully", async () => {
    sudoActionStarts();
    await request("POST", `/hosts/${MAC.id}/sleep`);
    runner.mockResolvedValueOnce(ok("ok\n"));
    const res = await request("POST", `/hosts/${MAC.id}/wake`);
    expect(res.status).toBe(200);
    const [, script, options] = runner.mock.calls[2];
    expect(script).toContain("caffeinate -u");
    expect(options).toEqual({ timeoutMs: 20_000 });
    expect((await request("GET", "/asleep")).body.asleep).toEqual([]);
  });

  it("clears the mark even when Mac management went off while it slept", async () => {
    sudoActionStarts();
    await request("POST", `/hosts/${SWITCHED.id}/sleep`);
    await mock.ctx.settings.setHost(SWITCHED.id, "enableMac", false);
    const res = await request("POST", `/hosts/${SWITCHED.id}/wake`);
    expect(res.body.code).toBe("not-enabled");
    expect((await request("GET", "/asleep")).body.asleep).toEqual([]);
  });

  it("tries a second time while the Mac is still waking", async () => {
    runner.mockRejectedValueOnce(
      new Error("Timed out while waiting for handshake"),
    );
    runner.mockResolvedValueOnce(ok("ok\n"));
    const res = await request("POST", `/hosts/${MAC.id}/wake`);
    expect(res.status).toBe(200);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("doesn't try again when the Mac turns down the sign-in", async () => {
    runner.mockRejectedValue(
      new Error("All configured authentication methods failed"),
    );
    const res = await request("POST", `/hosts/${MAC.id}/wake`);
    expect(res.body.code).toBe("sign-in-refused");
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("gives up after the second try", async () => {
    runner.mockRejectedValue(new Error("No route to host"));
    const res = await request("POST", `/hosts/${MAC.id}/wake`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("unreachable");
  });
});

describe("restart and shut down", () => {
  for (const [action, command] of [
    ["restart", "/sbin/shutdown -r now"],
    ["shutdown", "/sbin/shutdown -h now"],
  ] as const) {
    it(`${action} runs ${command} after the session ends`, async () => {
      sudoActionStarts();
      const res = await request("POST", `/hosts/${MAC.id}/${action}`);
      expect(res.status).toBe(200);
      expect(runner.mock.calls[1][1]).toContain(
        `sleep 2; sudo -n -u root ${command}`,
      );
    });
  }

  it("asks for the password to restart a Mac where only Sleep is passwordless", async () => {
    // (ALL) ALL with a password, plus pmset sleepnow without one.
    runner.mockResolvedValueOnce(ok("sudo_nopasswd=sleep\n"));
    const res = await request("POST", `/hosts/${MAC.id}/restart`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("password-required");
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("restarts with the password", async () => {
    runner
      .mockResolvedValueOnce(ok(""))
      .mockResolvedValueOnce(ok(`${SUDO_OK}\n`));
    const res = await request("POST", `/hosts/${MAC.id}/restart`, {
      password: "hunter2",
    });
    expect(res.status).toBe(200);
    expect(runner.mock.calls[1][2]?.command).toContain(
      "sleep 2; /sbin/shutdown -r now",
    );
  });

  it("refuses a host that isn't a Mac", async () => {
    const res = await request("POST", `/hosts/${LINUX.id}/shutdown`);
    expect(res.status).toBe(409);
    expect(runner).not.toHaveBeenCalled();
  });
});

describe("restart and unlock", () => {
  const PASSWORD = `p&ss<'"`;

  it("arms the unlocked restart with the password, then restarts", async () => {
    runner
      .mockResolvedValueOnce(ok(STUDIO_CHECK))
      .mockResolvedValueOnce(ok(`${SUDO_OK}\n`));
    const res = await request("POST", `/hosts/${MAC.id}/restart-unlock`, {
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
    const [, stdin, options] = runner.mock.calls[1];
    // sudo's line, then the plist fdesetup reads.
    expect(stdin.startsWith(`${PASSWORD}\n<?xml version=`)).toBe(true);
    expect(stdin).toContain("<string>p&amp;ss&lt;&apos;&quot;</string>");
    expect(stdin).toContain("<string>alice</string>");
    expect(options?.command).toContain(
      "fdesetup authrestart -delayminutes -1 -inputplist",
    );
    expect(options?.command).toContain("sleep 2; /sbin/shutdown -r now");
    expect(options?.command).not.toContain("p&ss");
    expect(JSON.stringify(mock.audits)).not.toContain("p&ss");
  });

  it("always needs the password, even with the sudoers line", async () => {
    const res = await request("POST", `/hosts/${MAC.id}/restart-unlock`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("password-required");
    expect(runner).not.toHaveBeenCalled();
  });

  it("refuses where FileVault is off or the Mac can't do it", async () => {
    runner.mockResolvedValueOnce(
      ok("user=alice\nfilevault=FileVault is Off.\nauthrestart=true\n"),
    );
    let res = await request("POST", `/hosts/${MAC.id}/restart-unlock`, {
      password: PASSWORD,
    });
    expect(res.body.code).toBe("filevault-off");
    runner.mockResolvedValueOnce(
      ok("user=alice\nfilevault=FileVault is On.\nauthrestart=false\n"),
    );
    res = await request("POST", `/hosts/${MAC.id}/restart-unlock`, {
      password: PASSWORD,
    });
    expect(res.body.code).toBe("no-auth-restart");
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("passes on why macOS wouldn't arm it", async () => {
    runner
      .mockResolvedValueOnce(ok(STUDIO_CHECK))
      .mockResolvedValueOnce(
        ok(
          `${SUDO_OK}\nError: User could not be authenticated.\n${UNLOCK_FAILED}\n`,
          5,
        ),
      );
    const res = await request("POST", `/hosts/${MAC.id}/restart-unlock`, {
      password: PASSWORD,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("unlock-failed");
    expect(res.body.error).toContain("User could not be authenticated");
  });

  it("says when sudo doesn't take the password", async () => {
    runner.mockResolvedValueOnce(ok(STUDIO_CHECK)).mockResolvedValueOnce({
      ...ok("", 1),
      stderr: "Sorry, try again.\n",
    });
    const res = await request("POST", `/hosts/${MAC.id}/restart-unlock`, {
      password: "wrong",
    });
    expect(res.body.code).toBe("wrong-password");
  });
});

describe("find Macs", () => {
  it("asks each host which system it runs", async () => {
    runner.mockImplementation(async (hostId) =>
      hostId === LINUX.id ? ok("Linux\n") : ok("Darwin\n"),
    );
    const res = await request("POST", "/scan");
    expect(res.status).toBe(200);
    expect(res.body.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hostId: MAC.id,
          os: "Darwin",
          tagged: true,
          enabled: false,
        }),
        expect.objectContaining({
          hostId: SWITCHED.id,
          os: "Darwin",
          enabled: true,
        }),
        expect.objectContaining({
          hostId: LINUX.id,
          os: "Linux",
          tagged: false,
        }),
      ]),
    );
  });

  it("reports a host it couldn't reach", async () => {
    runner.mockRejectedValue(new Error("HOST_KEY_UNVERIFIED"));
    const res = await request("POST", "/scan");
    expect(res.body.rows[0]).toMatchObject({
      os: null,
      error: "HOST_KEY_UNVERIFIED",
    });
  });

  it("turns the switch on", async () => {
    const res = await request("POST", "/enable", { hostIds: [LINUX.id, 999] });
    expect(res.body.hostIds).toEqual([LINUX.id]);
    expect(await mock.ctx.settings.getHost(LINUX.id, "enableMac")).toBe(true);
    expect((await request("GET", `/hosts/${LINUX.id}/info`)).status).toBe(200);
  });

  it("turns the switch off", async () => {
    const res = await request("POST", "/enable", {
      hostIds: [SWITCHED.id],
      enabled: false,
    });
    expect(res.body.hostIds).toEqual([SWITCHED.id]);
    expect(await mock.ctx.settings.getHost(SWITCHED.id, "enableMac")).toBe(
      false,
    );
  });

  it("takes up to 500 host ids in one request", async () => {
    const ids = (count: number) =>
      Array.from({ length: count }, (_, i) => i + 1);
    expect(
      (await request("POST", "/enable", { hostIds: ids(500), enabled: false }))
        .status,
    ).toBe(200);
    expect(
      (await request("POST", "/enable", { hostIds: ids(501), enabled: false }))
        .status,
    ).toBe(400);
    expect((await request("POST", "/scan", { hostIds: ids(500) })).status).toBe(
      200,
    );
    expect((await request("POST", "/scan", { hostIds: ids(501) })).status).toBe(
      400,
    );
  });

  it("refuses a body without host ids", async () => {
    expect((await request("POST", "/enable", { hostIds: [] })).status).toBe(
      400,
    );
    expect((await request("POST", "/enable", { hostIds: ["1"] })).status).toBe(
      400,
    );
    expect(
      (await request("POST", "/enable", { hostIds: [1], enabled: "no" }))
        .status,
    ).toBe(400);
  });
  it("asks only the hosts it's given", async () => {
    runner.mockResolvedValue(ok("Darwin\n"));
    const res = await request("POST", "/scan", { hostIds: [MAC.id] });
    expect(res.body.rows.map((row: { hostId: number }) => row.hostId)).toEqual([
      MAC.id,
    ]);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("clears the mark of a host that stops being a Mac", async () => {
    sudoActionStarts();
    await request("POST", `/hosts/${SWITCHED.id}/sleep`);
    await request("POST", "/enable", {
      hostIds: [SWITCHED.id],
      enabled: false,
    });
    expect((await request("GET", "/asleep")).body.asleep).toEqual([]);
    expect(policy().check(policyInput(SWITCHED.id))).toMatchObject({
      decision: "allow",
    });
  });

  it("keeps the mark of a tagged Mac whose switch goes off", async () => {
    sudoActionStarts();
    await request("POST", `/hosts/${MAC.id}/sleep`);
    await request("POST", "/enable", { hostIds: [MAC.id], enabled: false });
    expect((await request("GET", "/asleep")).body.asleep).toHaveLength(1);
  });
});

describe("permissions", () => {
  it("refuses every route without Use Mac Manager", async () => {
    await stop();
    await start([]);
    expect((await request("GET", "/asleep")).status).toBe(403);
    expect((await request("POST", `/hosts/${MAC.id}/sleep`)).status).toBe(403);
    expect((await request("POST", "/scan")).status).toBe(403);
    expect(runner).not.toHaveBeenCalled();
  });
});
