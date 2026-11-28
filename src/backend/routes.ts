import type { Request, Response, Router } from "express";
import type {
  PluginContext,
  PluginHostShareLevel,
  PluginHostSummary,
  PluginSshExecOptions,
  PluginSshExecResult,
} from "@termix-ssh/plugin-sdk/backend";
import {
  ENABLE_KEY,
  MAX_HOST_IDS,
  PLUGIN_ID,
  isMacHost,
  isSafeUserName,
  tagsSayMac,
  type ScanRow,
  type SudoAction,
} from "../shared/mac.js";
import type { AsleepHosts } from "./asleep.js";
import {
  INFO_SCRIPT,
  NOT_MAC_EXIT,
  SCRIPT_SHELL,
  SUDO_RULES_SCRIPT,
  UNAME_SCRIPT,
  SUDO_OK,
  UNLOCK_FAILED,
  UPDATES_SCRIPT,
  WAKE_SCRIPT,
  detachedSudoScript,
  parseInfo,
  parsePowerCheck,
  parseUpdates,
  passwordStdin,
  passwordSudoCommand,
  restartUnlockCommand,
  sudoRefusal,
  sudoSetup,
  unlockPlist,
} from "./scripts.js";

export interface RunOptions extends PluginSshExecOptions {
  /** The command to run instead of SCRIPT_SHELL; stdin is then its input. */
  command?: string;
}

/** Runs a script (or `options.command`) on a host, with `stdin`. Tests pass their own. */
export type ScriptRunner = (
  hostId: number,
  stdin: string,
  options?: RunOptions,
) => Promise<PluginSshExecResult>;

export function sshRunner(ctx: PluginContext): ScriptRunner {
  return (hostId, stdin, options = {}) => {
    const { command = SCRIPT_SHELL, ...rest } = options;
    return ctx.ssh.exec(hostId, command, {
      purpose: PLUGIN_ID,
      ...rest,
      stdin,
    });
  };
}

// What ssh2 says when the Mac turns down every way of signing in. A Mac with
// FileVault on says it after a restart, until someone unlocks it: the user's
// authorized_keys is on the locked disk, so only a password gets in (and that
// password unlocks the disk).
const SIGN_IN_REFUSED = /All configured authentication methods failed/i;

// What Wake's script may take once connected (caffeinate runs 2 seconds).
// Connecting itself is capped by Termix at 30 seconds a try, and a waking Mac
// can take about 15 seconds to answer, so Wake tries twice.
const WAKE_SCRIPT_MS = 20_000;
// What `uname -s` may take once connected. A host that's off still takes up to
// Termix's 30 second connect cap, so Find Macs asks several hosts at a time.
const SCAN_SCRIPT_MS = 10_000;
const SCAN_PARALLEL = 4;
// The sleep or restart starts this long after the SSH session ends, so Termix
// can close every other connection first.
const ACTION_DELAY_SECONDS: Record<SudoAction, number> = {
  sleep: 3,
  restart: 2,
  shutdown: 2,
};

/** An answer the caller should see. Always a 4xx, so it never counts as a plugin error. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/** The password sent with Sleep, Restart or Shut Down; null when none was. */
function passwordOf(req: Request): string | null {
  const value: unknown = req.body?.password;
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !passwordStdin(value)) {
    throw new Refusal(
      400,
      "bad-password",
      "The password can't be empty, longer than 1024 characters or contain a line break",
    );
  }
  return value;
}

/** A list of host ids from the body; null when `optional` and none was sent. */
function hostIdsOf(value: unknown, optional = false): number[] | null {
  if (optional && value === undefined) return null;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_HOST_IDS ||
    !value.every((id) => Number.isInteger(id) && (id as number) > 0)
  ) {
    throw new Refusal(400, "bad-request", "hostIds must be a list of host ids");
  }
  return [...new Set(value as number[])];
}

function hostIdOf(req: Request): number {
  const hostId = Number(req.params.hostId);
  if (!Number.isInteger(hostId) || hostId <= 0) {
    throw new Refusal(400, "bad-host", "Invalid host id");
  }
  return hostId;
}

export function registerRoutes(
  router: Router,
  ctx: PluginContext,
  asleep: AsleepHosts,
  run: ScriptRunner = sshRunner(ctx),
): void {
  router.use(ctx.rbac.require("use") as never);

  const handle =
    (fn: (req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      try {
        await fn(req, res);
      } catch (error) {
        if (error instanceof Refusal) {
          res
            .status(error.status)
            .json({ code: error.code, error: error.message });
          return;
        }
        throw error;
      }
    };

  /**
   * The host, when the caller has `level` access to it. Someone who can only
   * connect to it gets a 403 for what needs edit access, so the page can say
   * why. Without any access it doesn't exist for them.
   */
  async function hostFor(
    hostId: number,
    level: PluginHostShareLevel,
  ): Promise<PluginHostSummary> {
    const access = await ctx.hosts.checkAccess(hostId, level);
    const host = access.hasAccess ? await ctx.hosts.get(hostId) : null;
    if (host) return host;
    if (
      level !== "connect" &&
      (await ctx.hosts.checkAccess(hostId, "connect")).hasAccess
    ) {
      throw new Refusal(
        403,
        "no-edit-access",
        "Sleep, Restart and Shut Down need edit access to this host",
      );
    }
    throw new Refusal(404, "not-found", "Host not found");
  }

  async function checkMac(host: PluginHostSummary): Promise<void> {
    const enabled = await ctx.settings.getHost(host.id, ENABLE_KEY);
    if (!isMacHost(enabled, host.tags)) {
      throw new Refusal(
        409,
        "not-enabled",
        "Mac management is off for this host. Turn it on in Settings or the host editor, or tag the host macos.",
      );
    }
  }

  /** The host, when the caller has `level` access to it and it counts as a Mac. */
  async function macHost(
    hostId: number,
    level: PluginHostShareLevel,
  ): Promise<PluginHostSummary> {
    const host = await hostFor(hostId, level);
    await checkMac(host);
    return host;
  }

  async function runOn(
    hostId: number,
    stdin: string,
    options?: RunOptions,
  ): Promise<PluginSshExecResult> {
    let result: PluginSshExecResult;
    try {
      result = await run(hostId, stdin, options);
    } catch (error) {
      const message = errorText(error);
      if (SIGN_IN_REFUSED.test(message)) {
        throw new Refusal(
          409,
          "sign-in-refused",
          "Termix can't sign in to the Mac. If FileVault is on and the Mac just restarted, it's waiting to be unlocked: open a terminal to it and enter the Mac's password.",
        );
      }
      throw new Refusal(409, "unreachable", message);
    }
    if (result.code === NOT_MAC_EXIT && result.stdout.includes("not-mac")) {
      throw new Refusal(409, "not-mac", "This host doesn't run macOS");
    }
    if (result.timedOut) {
      throw new Refusal(409, "timeout", "The Mac took too long to answer");
    }
    return result;
  }

  function failed(result: PluginSshExecResult): never {
    const detail = (result.stderr || result.stdout).trim().slice(0, 500);
    throw new Refusal(
      409,
      "failed",
      detail || `Exited with code ${result.code}`,
    );
  }

  async function audit(
    action: string,
    host: PluginHostSummary,
    success: boolean,
    errorMessage?: string,
  ) {
    await ctx.audit
      .record({
        action: `${PLUGIN_ID}.${action}`,
        resourceType: "host",
        resourceId: String(host.id),
        resourceName: host.name || host.ip,
        success,
        ...(errorMessage ? { errorMessage } : {}),
      })
      .catch(() => {});
  }

  /** Throws when sudo didn't take the password (no SUDO_OK printed). */
  function refusedBySudo(result: PluginSshExecResult): void {
    if (result.stdout.includes(SUDO_OK)) return;
    const code = sudoRefusal(result.stderr);
    if (code === null) failed(result);
    throw new Refusal(
      409,
      code,
      code === "not-sudoer"
        ? "This user can't use sudo on the Mac"
        : "The Mac didn't take the password",
    );
  }

  /**
   * Starts sleep, restart or shut down on the Mac, a few seconds from now:
   * without a password when the optional sudoers line allows it, otherwise
   * with the password the person typed (sudo's stdin, never kept or logged).
   */
  async function startSudoAction(
    host: PluginHostSummary,
    action: SudoAction,
    password: string | null,
  ) {
    const delay = ACTION_DELAY_SECONDS[action];
    try {
      // The detached command can't report a sudo refusal, so check first.
      const rules = await runOn(host.id, SUDO_RULES_SCRIPT);
      if (sudoSetup(rules.stdout)[action]) {
        const result = await runOn(host.id, detachedSudoScript(action, delay));
        if (result.code !== 0 || !result.stdout.includes("ok")) failed(result);
        return;
      }
      if (password === null) {
        throw new Refusal(
          409,
          "password-required",
          "Sleep, Restart and Shut Down need the Mac user's password",
        );
      }
      const result = await runOn(host.id, passwordStdin(password)!, {
        command: passwordSudoCommand(action, delay),
      });
      refusedBySudo(result);
    } catch (error) {
      await audit(action, host, false, errorText(error));
      throw error;
    }
  }

  /**
   * @openapi
   * /plugin-api/mac-manager/asleep:
   *   get:
   *     summary: Macs this plugin put to sleep, among the hosts the caller can see
   *     tags:
   *       - Mac Manager
   *     responses:
   *       200:
   *         description: The sleeping hosts and since when
   */
  router.get(
    "/asleep",
    handle(async (_req, res) => {
      const visible = new Set((await ctx.hosts.list()).map((host) => host.id));
      res.json({
        asleep: asleep.list().filter((entry) => visible.has(entry.hostId)),
      });
    }),
  );

  /**
   * @openapi
   * /plugin-api/mac-manager/hosts/{hostId}/info:
   *   get:
   *     summary: Model, macOS version, uptime, battery, disk and sudo setup of a Mac
   *     tags:
   *       - Mac Manager
   *     parameters:
   *       - in: path
   *         name: hostId
   *         required: true
   *         schema:
   *           type: integer
   *     responses:
   *       200:
   *         description: What the Mac reported
   *       404:
   *         description: No such host, or no connect access to it
   *       409:
   *         description: Not a Mac, Mac management off, or the Mac didn't answer
   */
  router.get(
    "/hosts/:hostId/info",
    handle(async (req, res) => {
      const hostId = hostIdOf(req);
      await macHost(hostId, "connect");
      const result = await runOn(hostId, INFO_SCRIPT);
      if (result.code !== 0) failed(result);
      const info = parseInfo(result.stdout);
      if (!info)
        throw new Refusal(409, "not-mac", "This host doesn't run macOS");
      res.json({ info, asleep: asleep.has(hostId) });
    }),
  );

  /**
   * @openapi
   * /plugin-api/mac-manager/hosts/{hostId}/sudo:
   *   get:
   *     summary: Which of Sleep, Restart and Shut Down run without a password on a Mac, and whether FileVault is on
   *     tags:
   *       - Mac Manager
   *     parameters:
   *       - in: path
   *         name: hostId
   *         required: true
   *         schema:
   *           type: integer
   *     responses:
   *       200:
   *         description: One flag per action, true where the optional sudoers line allows it; FileVault on or off (null when unknown); whether Restart and Unlock works; whether SSH can unlock FileVault after a restart (Apple silicon with macOS 26 or later, null when unknown)
   *       404:
   *         description: No such host, or no connect access to it
   *       409:
   *         description: Not a Mac, Mac management off, or the Mac didn't answer
   */
  router.get(
    "/hosts/:hostId/sudo",
    handle(async (req, res) => {
      const hostId = hostIdOf(req);
      await macHost(hostId, "connect");
      const result = await runOn(hostId, SUDO_RULES_SCRIPT);
      const { passwordless, fileVault, authRestart, sshUnlock } =
        parsePowerCheck(result.stdout);
      res.json({ passwordless, fileVault, authRestart, sshUnlock });
    }),
  );

  /**
   * @openapi
   * /plugin-api/mac-manager/hosts/{hostId}/updates:
   *   get:
   *     summary: Ask the Mac which software updates it has waiting
   *     tags:
   *       - Mac Manager
   *     parameters:
   *       - in: path
   *         name: hostId
   *         required: true
   *         schema:
   *           type: integer
   *     responses:
   *       200:
   *         description: The update names, or softwareupdate's message
   *       404:
   *         description: No such host, or no connect access to it
   *       409:
   *         description: Not a Mac, Mac management off, or the Mac didn't answer
   */
  router.get(
    "/hosts/:hostId/updates",
    handle(async (req, res) => {
      const hostId = hostIdOf(req);
      await macHost(hostId, "connect");
      const result = await runOn(hostId, UPDATES_SCRIPT, {
        timeoutMs: 180_000,
      });
      res.json(parseUpdates(result.stdout));
    }),
  );

  /**
   * @openapi
   * /plugin-api/mac-manager/hosts/{hostId}/sleep:
   *   post:
   *     summary: Put a Mac to sleep and close every Termix connection to it
   *     tags:
   *       - Mac Manager
   *     parameters:
   *       - in: path
   *         name: hostId
   *         required: true
   *         schema:
   *           type: integer
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               password:
   *                 type: string
   *                 description: The Mac user's password for sudo, used once and never kept. Not needed where the optional sudoers line allows the action.
   *     responses:
   *       200:
   *         description: The Mac goes to sleep in a few seconds; how many connections were closed
   *       400:
   *         description: A password that can't be right (empty, too long, a line break)
   *       403:
   *         description: The caller can connect to the host but not edit it
   *       404:
   *         description: No such host, or no access to it
   *       409:
   *         description: Not a Mac, password needed or not taken, or the Mac didn't answer
   */
  router.post(
    "/hosts/:hostId/sleep",
    handle(async (req, res) => {
      const host = await macHost(hostIdOf(req), "edit");
      await startSudoAction(host, "sleep", passwordOf(req));
      await asleep.mark(host.id, ctx.currentActor() ?? "");
      const disconnect = ctx.hosts.connectPolicy.disconnect;
      const disconnected = disconnect
        ? await disconnect(host.id, { reason: "Put to sleep from Mac Manager" })
        : null;
      await audit("sleep", host, true);
      res.json({ ok: true, disconnected });
    }),
  );

  /**
   * @openapi
   * /plugin-api/mac-manager/hosts/{hostId}/wake:
   *   post:
   *     summary: Wake a Mac fully by connecting to it
   *     tags:
   *       - Mac Manager
   *     parameters:
   *       - in: path
   *         name: hostId
   *         required: true
   *         schema:
   *           type: integer
   *     responses:
   *       200:
   *         description: The Mac is awake
   *       404:
   *         description: No such host, or no connect access to it
   *       409:
   *         description: Not a Mac, or the Mac didn't wake
   */
  router.post(
    "/hosts/:hostId/wake",
    handle(async (req, res) => {
      const host = await hostFor(hostIdOf(req), "connect");
      // Before the Mac check: a host whose switch went off while it slept
      // must not stay marked, with background connections refused.
      await asleep.clear(host.id);
      await checkMac(host);
      const options: PluginSshExecOptions = { timeoutMs: WAKE_SCRIPT_MS };
      let result: PluginSshExecResult;
      try {
        result = await runOn(host.id, WAKE_SCRIPT, options);
      } catch (error) {
        if (!(error instanceof Refusal) || error.code !== "unreachable")
          throw error;
        // The first connect can fail while the Mac is still waking up.
        result = await runOn(host.id, WAKE_SCRIPT, options).catch(
          async (again) => {
            await audit("wake", host, false, errorText(again));
            throw again;
          },
        );
      }
      if (result.code !== 0) failed(result);
      await audit("wake", host, true);
      res.json({ ok: true });
    }),
  );

  for (const action of ["restart", "shutdown"] as const) {
    /**
     * @openapi
     * /plugin-api/mac-manager/hosts/{hostId}/restart:
     *   post:
     *     summary: Restart a Mac
     *     tags:
     *       - Mac Manager
     *     parameters:
     *       - in: path
     *         name: hostId
     *         required: true
     *         schema:
     *           type: integer
     *     requestBody:
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               password:
     *                 type: string
     *                 description: The Mac user's password for sudo, used once and never kept. Not needed where the optional sudoers line allows the action.
     *     responses:
     *       200:
     *         description: The Mac restarts in a few seconds
     *       400:
     *         description: A password that can't be right (empty, too long, a line break)
     *       403:
     *         description: The caller can connect to the host but not edit it
     *       404:
     *         description: No such host, or no access to it
     *       409:
     *         description: Not a Mac, password needed or not taken, or the Mac didn't answer
     * /plugin-api/mac-manager/hosts/{hostId}/shutdown:
     *   post:
     *     summary: Shut a Mac down
     *     tags:
     *       - Mac Manager
     *     parameters:
     *       - in: path
     *         name: hostId
     *         required: true
     *         schema:
     *           type: integer
     *     requestBody:
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               password:
     *                 type: string
     *                 description: The Mac user's password for sudo, used once and never kept. Not needed where the optional sudoers line allows the action.
     *     responses:
     *       200:
     *         description: The Mac shuts down in a few seconds
     *       400:
     *         description: A password that can't be right (empty, too long, a line break)
     *       403:
     *         description: The caller can connect to the host but not edit it
     *       404:
     *         description: No such host, or no access to it
     *       409:
     *         description: Not a Mac, password needed or not taken, or the Mac didn't answer
     */
    router.post(
      `/hosts/:hostId/${action}`,
      handle(async (req, res) => {
        const host = await macHost(hostIdOf(req), "edit");
        await startSudoAction(host, action, passwordOf(req));
        await asleep.clear(host.id);
        await audit(action, host, true);
        res.json({ ok: true });
      }),
    );
  }

  /**
   * @openapi
   * /plugin-api/mac-manager/hosts/{hostId}/restart-unlock:
   *   post:
   *     summary: Restart a Mac with FileVault unlocked once, so it comes back all the way
   *     description: Runs fdesetup authrestart, which keeps an unlock key in memory until this restart. Always needs the Mac user's password, which must be able to unlock FileVault.
   *     tags:
   *       - Mac Manager
   *     parameters:
   *       - in: path
   *         name: hostId
   *         required: true
   *         schema:
   *           type: integer
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               password:
   *                 type: string
   *                 description: The Mac user's password, used once for sudo and fdesetup and never kept
   *     responses:
   *       200:
   *         description: The Mac restarts in a few seconds and unlocks by itself
   *       400:
   *         description: A password that can't be right (empty, too long, a line break)
   *       403:
   *         description: The caller can connect to the host but not edit it
   *       404:
   *         description: No such host, or no access to it
   *       409:
   *         description: Not a Mac, FileVault off, no unlocked restart on this Mac, password needed or not taken, or the Mac didn't answer
   */
  router.post(
    "/hosts/:hostId/restart-unlock",
    handle(async (req, res) => {
      const host = await macHost(hostIdOf(req), "edit");
      const password = passwordOf(req);
      try {
        if (password === null) {
          throw new Refusal(
            409,
            "password-required",
            "Restart and Unlock needs the Mac user's password",
          );
        }
        const check = parsePowerCheck(
          (await runOn(host.id, SUDO_RULES_SCRIPT)).stdout,
        );
        if (check.fileVault === false) {
          throw new Refusal(
            409,
            "filevault-off",
            "FileVault is off on this Mac, so a plain Restart comes back by itself",
          );
        }
        if (!check.authRestart) {
          throw new Refusal(
            409,
            "no-auth-restart",
            "This Mac can't restart with FileVault unlocked",
          );
        }
        if (!isSafeUserName(check.user)) {
          throw new Refusal(
            409,
            "failed",
            "The Mac reported an unexpected user name",
          );
        }
        const result = await runOn(
          host.id,
          `${passwordStdin(password)}${unlockPlist(check.user, password)}`,
          { command: restartUnlockCommand(ACTION_DELAY_SECONDS.restart) },
        );
        refusedBySudo(result);
        if (result.stdout.includes(UNLOCK_FAILED) || result.code !== 0) {
          const detail = result.stdout
            .split(/\r?\n/)
            .filter(
              (line) => line && line !== SUDO_OK && line !== UNLOCK_FAILED,
            )
            .join(" ")
            .slice(0, 300);
          throw new Refusal(
            409,
            "unlock-failed",
            `macOS wouldn't set up the unlocked restart${detail ? `: ${detail}` : ""}`,
          );
        }
      } catch (error) {
        await audit("restart-unlock", host, false, errorText(error));
        throw error;
      }
      await asleep.clear(host.id);
      await audit("restart-unlock", host, true);
      res.json({ ok: true });
    }),
  );

  /**
   * @openapi
   * /plugin-api/mac-manager/scan:
   *   post:
   *     summary: Ask each host the caller can edit which OS it runs, once
   *     tags:
   *       - Mac Manager
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               hostIds:
   *                 type: array
   *                 items:
   *                   type: integer
   *                 description: Only these hosts (the SSH hosts the page lists). All the caller can edit when left out.
   *     responses:
   *       200:
   *         description: One row per host, with what uname -s answered
   *       400:
   *         description: hostIds isn't a list of host ids
   */
  router.post(
    "/scan",
    handle(async (req, res) => {
      const only = hostIdsOf(req.body?.hostIds, true);
      const wanted = only ? new Set(only) : null;
      const hosts = await ctx.hosts.list();
      const editable: PluginHostSummary[] = [];
      for (const host of hosts) {
        if (wanted && !wanted.has(host.id)) continue;
        if ((await ctx.hosts.checkAccess(host.id, "edit")).hasAccess)
          editable.push(host);
      }
      const rows: ScanRow[] = new Array(editable.length);
      let next = 0;
      const worker = async () => {
        while (next < editable.length) {
          const index = next++;
          const host = editable[index];
          const row: ScanRow = {
            hostId: host.id,
            name: host.name || host.ip,
            os: null,
            enabled: (await ctx.settings.getHost(host.id, ENABLE_KEY)) === true,
            tagged: tagsSayMac(host.tags),
            error: null,
          };
          if (asleep.has(host.id)) {
            row.os = "Darwin";
          } else {
            try {
              const result = await run(host.id, UNAME_SCRIPT, {
                timeoutMs: SCAN_SCRIPT_MS,
              });
              const os = result.stdout.trim().split(/\s+/)[0];
              if (result.code === 0 && os) row.os = os;
              else
                row.error = (result.stderr || "No answer").trim().slice(0, 200);
            } catch (error) {
              row.error = errorText(error).slice(0, 200);
            }
          }
          rows[index] = row;
        }
      };
      await Promise.all(Array.from({ length: SCAN_PARALLEL }, worker));
      res.json({ rows });
    }),
  );

  /**
   * @openapi
   * /plugin-api/mac-manager/enable:
   *   post:
   *     summary: Turn Mac management on or off for hosts the caller can edit
   *     tags:
   *       - Mac Manager
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               hostIds:
   *                 type: array
   *                 items:
   *                   type: integer
   *               enabled:
   *                 type: boolean
   *                 description: On (the default) or off
   *     responses:
   *       200:
   *         description: The hosts that were changed
   *       400:
   *         description: No host ids, not a list of numbers, or enabled isn't true or false
   */
  router.post(
    "/enable",
    handle(async (req, res) => {
      const ids = hostIdsOf(req.body?.hostIds)!;
      const on: unknown = req.body?.enabled ?? true;
      if (typeof on !== "boolean") {
        throw new Refusal(400, "bad-request", "enabled must be true or false");
      }
      const changed: number[] = [];
      for (const hostId of ids) {
        if (!(await ctx.hosts.checkAccess(hostId, "edit")).hasAccess) continue;
        await ctx.settings.setHost(hostId, ENABLE_KEY, on);
        // A host that is no longer a Mac must not stay marked asleep, with
        // background connections refused and no Wake to clear it.
        if (!on && !tagsSayMac((await ctx.hosts.get(hostId))?.tags)) {
          await asleep.clear(hostId);
        }
        changed.push(hostId);
      }
      res.json({ hostIds: changed });
    }),
  );
}
