import { afterEach, describe, expect, it } from "vitest";
import {
  INFO_SCRIPT,
  SUDO_RULES_SCRIPT,
  parseInfo,
  parsePowerCheck,
} from "../../src/backend/scripts.js";
import { SUDO_COMMANDS } from "../../src/shared/mac.js";
import {
  llAdmin,
  llFolderPassword,
  llNoPassword,
  llOld,
  listingMac,
  type Listing,
} from "./sudo-listing.js";

// Runs the real check script in /bin/sh with a stand-in sudo that answers as
// real sudo did for each sudoers setup. The plugin takes sudo's own word for
// each command, so these cases are about reading that word right.

const { sleep, restart, shutdown } = SUDO_COMMANDS;

// The rule lines `sudo -l` lists for each setup.
const PLUGIN_LINE = `(root) NOPASSWD: ${sleep}, ${restart}, ${shutdown}`;
const ADMIN = "(ALL) ALL";
const SLEEP_ONLY = `(root) NOPASSWD: ${sleep}`;
const FOLDER = "(root) PASSWD: /usr/bin/";

let mac: Awaited<ReturnType<typeof listingMac>> | null = null;

afterEach(async () => {
  await mac?.done();
  mac = null;
});

async function passwordless(listing: Listing) {
  await mac?.done();
  mac = await listingMac(listing);
  const result = await mac.run(SUDO_RULES_SCRIPT);
  expect(result.code).toBe(0);
  return parsePowerCheck(result.stdout).passwordless;
}

describe("passwordless check", () => {
  it("skips the password for what the plugin's sudoers line covers", async () => {
    expect(
      await passwordless({
        rules: [PLUGIN_LINE],
        entries: {
          sleep: llNoPassword(sleep),
          restart: llNoPassword(restart),
          shutdown: llNoPassword(shutdown),
        },
      }),
    ).toEqual({ sleep: true, restart: true, shutdown: true });
  });

  it("needs the password where sudo picks macOS's admin rule", async () => {
    expect(
      await passwordless({
        rules: [ADMIN, SLEEP_ONLY],
        entries: {
          sleep: llNoPassword(sleep),
          restart: llAdmin(restart),
          shutdown: llAdmin(shutdown),
        },
      }),
    ).toEqual({ sleep: true, restart: false, shutdown: false });
  });

  // A NOPASSWD rule for pmset sleepnow, then a password rule for /usr/bin/.
  // sudo uses the later folder rule. The detached sudo -n would fail unseen.
  it("needs the password where a later folder rule asks for one", async () => {
    expect(
      await passwordless({
        rules: [SLEEP_ONLY, FOLDER],
        entries: { sleep: llFolderPassword(sleep) },
      }),
    ).toEqual({ sleep: false, restart: false, shutdown: false });
  });

  // (ALL, !root) NOPASSWD: ALL: sudo lists nothing for a command it won't run as root.
  it("needs the password where sudo lists no entry for the command", async () => {
    expect(
      await passwordless({
        rules: ["(ALL, !root) NOPASSWD: ALL"],
        entries: {},
      }),
    ).toEqual({
      sleep: false,
      restart: false,
      shutdown: false,
    });
  });

  it("asks nothing more when listing itself needs a password", async () => {
    expect(
      await passwordless({
        refused: true,
        entries: { sleep: llNoPassword(sleep) },
      }),
    ).toEqual({ sleep: false, restart: false, shutdown: false });
    const { readFile } = await import("node:fs/promises");
    const argv = await readFile(`${mac!.dir}/argv`, "utf8");
    expect(argv).toBe("-n -l\n");
  });

  describe("sudo before 1.9.15", () => {
    const old = {
      sleep: llOld(sleep),
      restart: llOld(restart),
      shutdown: llOld(shutdown),
    };

    it("skips the password where the plugin's sudoers line is the last rule", async () => {
      expect(
        await passwordless({ rules: [ADMIN, PLUGIN_LINE], entries: old }),
      ).toEqual({ sleep: true, restart: true, shutdown: true });
      expect(
        await passwordless({ rules: [ADMIN, SLEEP_ONLY], entries: old }),
      ).toEqual({ sleep: true, restart: false, shutdown: false });
    });

    it("skips the password where the last rule is NOPASSWD: ALL", async () => {
      expect(
        await passwordless({
          rules: [ADMIN, "(ALL) NOPASSWD: ALL"],
          entries: old,
        }),
      ).toEqual({ sleep: true, restart: true, shutdown: true });
    });

    it("keeps earlier grants when later literal rules apply to other commands", async () => {
      expect(
        await passwordless({
          rules: [
            PLUGIN_LINE,
            "(root) PASSWD: /sbin/shutdown -r now",
            "(root) /usr/bin/uptime",
          ],
          entries: old,
        }),
      ).toEqual({ sleep: true, restart: false, shutdown: true });
    });

    it("keeps the grants where a later rule is for another run-as user", async () => {
      expect(
        await passwordless({
          rules: [PLUGIN_LINE, "(operator) /bin/ls"],
          entries: old,
        }),
      ).toEqual({ sleep: true, restart: true, shutdown: true });
    });

    it("needs the password where a rule after the plugin's line could match", async () => {
      expect(
        await passwordless({ rules: [PLUGIN_LINE, ADMIN], entries: old }),
      ).toEqual({ sleep: false, restart: false, shutdown: false });
      expect(
        await passwordless({ rules: [SLEEP_ONLY, FOLDER], entries: old }),
      ).toEqual({ sleep: false, restart: false, shutdown: false });
    });

    it("needs the password where sudo wouldn't run the command at all", async () => {
      expect(
        await passwordless({
          rules: ["(ALL, !root) NOPASSWD: ALL"],
          entries: {},
        }),
      ).toEqual({ sleep: false, restart: false, shutdown: false });
    });
  });

  it("reads the same in Mac Info", async () => {
    mac = await listingMac({
      rules: [ADMIN, SLEEP_ONLY],
      entries: { sleep: llNoPassword(sleep), restart: llAdmin(restart) },
    });
    const result = await mac.run(INFO_SCRIPT);
    expect(result.code).toBe(0);
    expect(parseInfo(result.stdout)?.sudo).toEqual({
      sleep: true,
      restart: false,
      shutdown: false,
    });
  });
});
