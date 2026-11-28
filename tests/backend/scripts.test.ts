import { describe, expect, it } from "vitest";
import {
  NOT_MAC_EXIT,
  detachedSudoScript,
  parseInfo,
  parsePowerCheck,
  parseUpdates,
  listedRulesAllow,
  unlockPlist,
  sudoSetup,
  wakeScriptFor,
} from "../../src/backend/scripts.js";
import {
  formatBytes,
  formatUptime,
  isMacHost,
  sudoersInstallCommand,
  sudoersLine,
  tagsSayMac,
} from "../../src/shared/mac.js";
import { MAC_INFO_OUTPUT } from "./fixtures.js";

describe("parseInfo", () => {
  it("reads what the info script prints on a Mac", () => {
    const info = parseInfo(MAC_INFO_OUTPUT);
    expect(info).toEqual({
      user: "alice",
      name: "Alice's Mac Studio",
      version: "27.2",
      build: "27C55",
      model: "Mac17,4",
      chip: "Apple M5 Max",
      memoryBytes: 137438953472,
      uptimeSeconds: 259200,
      diskTotalBytes: 3907805184 * 1024,
      diskFreeBytes: 2930853888 * 1024,
      battery: null,
      power: {
        sleep: "0",
        displaysleep: "10",
        womp: "1",
        ttyskeepawake: "1",
        tcpkeepalive: "1",
      },
      sudo: { sleep: true, restart: false, shutdown: false },
      fileVault: true,
      authRestart: true,
      sshUnlock: true,
    });
  });

  it("reads FileVault on, off, changing or unknown", () => {
    const vault = (line: string) =>
      parsePowerCheck(`filevault=${line}\n`).fileVault;
    expect(vault("FileVault is On.")).toBe(true);
    expect(vault("FileVault is Off.")).toBe(false);
    expect(vault("Encryption in progress: Percent completed = 42")).toBe(true);
    expect(vault("")).toBeNull();
    expect(parsePowerCheck("authrestart=false\n").authRestart).toBe(false);
  });

  it("says SSH can unlock FileVault only on Apple silicon with macOS 26 or later", () => {
    const ssh = (lines: string) => parsePowerCheck(lines).sshUnlock;
    // As a Mac prints them.
    expect(ssh("arm64=1\nmacos=27.2.1\n")).toBe(true);
    expect(ssh("arm64=1\nmacos=26\n")).toBe(true);
    expect(ssh("arm64=1\nmacos=15.7.2\n")).toBe(false);
    // Intel: no hw.optional.arm64.
    expect(ssh("arm64=\nmacos=26.1\n")).toBe(false);
    expect(ssh("arm64=1\nmacos=\n")).toBeNull();
    expect(ssh("")).toBeNull();
  });

  it("keeps the battery line of a laptop", () => {
    const info = parseInfo(
      `os=Darwin\nbattery=87%; charging; 0:42 remaining present: true\n`,
    );
    expect(info?.battery).toBe("87%; charging; 0:42 remaining present: true");
  });

  it("answers null for a host that isn't a Mac", () => {
    expect(parseInfo("os=Linux\n")).toBeNull();
    expect(parseInfo("")).toBeNull();
  });

  it("takes the boot time from sec, not usec", () => {
    const info = parseInfo(
      "os=Darwin\nboottime={ sec = 1794938048, usec = 16326 } Tue Nov 17 12:54:08 2026\nnow=1795320000\n",
    );
    expect(info?.uptimeSeconds).toBe(1795320000 - 1794938048);
  });

  it("leaves out numbers it can't trust", () => {
    const info = parseInfo(
      "os=Darwin\nmemory=lots\nboottime={ sec = 200, usec = 1 }\nnow=100\ndisk=\n",
    );
    expect(info?.memoryBytes).toBeNull();
    expect(info?.uptimeSeconds).toBeNull();
    expect(info?.diskTotalBytes).toBeNull();
  });
});

describe("parseUpdates", () => {
  it("lists the labels softwareupdate prints", () => {
    const out = `Software Update Tool

Finding available software
Software Update found the following new or updated software:
* Label: macOS Tahoe 27.2.1-27C61
\tTitle: macOS Tahoe 27.2.1, Version: 27.2.1, Size: 1234KiB, Recommended: YES, Action: restart,
* Label: Safari27.2
\tTitle: Safari, Version: 27.2, Size: 99KiB, Recommended: YES,
`;
    expect(parseUpdates(out)).toEqual({
      updates: ["macOS Tahoe 27.2.1-27C61", "Safari27.2"],
      message: "",
    });
  });

  it("reads no updates as none, whatever order the lines come in", () => {
    // As a pipe gives it: stderr first.
    const piped =
      "No new software available.\nSoftware Update Tool\n\nFinding available software\n";
    const terminal =
      "Software Update Tool\n\nFinding available software\nNo new software available.\n";
    for (const out of [piped, terminal]) {
      expect(parseUpdates(out)).toEqual({ updates: [], message: "" });
    }
  });

  it("passes on an error, not a progress line", () => {
    const out =
      "Can't connect to the Apple Software Update server.\nSoftware Update Tool\n\nFinding available software\n";
    expect(parseUpdates(out)).toEqual({
      updates: [],
      message: "Can't connect to the Apple Software Update server.",
    });
  });
});

describe("sudoSetup", () => {
  it("takes sudo's own word for each command", () => {
    expect(sudoSetup("sudo_nopasswd=sleep\n")).toEqual({
      sleep: true,
      restart: false,
      shutdown: false,
    });
    // sudo before 1.9.15 lists the command and its rules separately.
    expect(
      sudoSetup(
        "sudo_rule=(root) NOPASSWD: /usr/bin/pmset sleepnow\nsudo_listed=sleep\nsudo_listed=restart\n",
      ),
    ).toEqual({ sleep: true, restart: false, shutdown: false });
    expect(sudoSetup("")).toEqual({
      sleep: false,
      restart: false,
      shutdown: false,
    });
  });
});

describe("listedRulesAllow", () => {
  const SLEEP = "/usr/bin/pmset sleepnow";
  const lastRuleAllows = (rule: string, command: string) =>
    listedRulesAllow([rule], command);

  it("takes a last rule that surely covers the command", () => {
    const line = `(root) NOPASSWD: ${SLEEP}, /sbin/shutdown -r now, /sbin/shutdown -h now`;
    expect(lastRuleAllows(line, SLEEP)).toBe(true);
    expect(lastRuleAllows(line, "/sbin/shutdown -h now")).toBe(true);
    expect(lastRuleAllows("(ALL) NOPASSWD: ALL", SLEEP)).toBe(true);
    expect(lastRuleAllows("(ALL : ALL) NOPASSWD: ALL", SLEEP)).toBe(true);
  });

  it("walks past later rules for other run-as users, which -u root can't match", () => {
    const line = `(root) NOPASSWD: ${SLEEP}`;
    expect(listedRulesAllow([line, "(operator) /bin/ls"], SLEEP)).toBe(true);
    expect(listedRulesAllow([line, "(_www : staff) ALL"], SLEEP)).toBe(true);
    expect(listedRulesAllow([line, "(operator, _www) ALL"], SLEEP)).toBe(true);
    // Not sure these leave root out: an alias, a group, a uid, a negation.
    expect(listedRulesAllow([line, "(OPERATORS) ALL"], SLEEP)).toBe(false);
    expect(listedRulesAllow([line, "(%admin) ALL"], SLEEP)).toBe(false);
    expect(listedRulesAllow([line, "(#0) ALL"], SLEEP)).toBe(false);
    expect(listedRulesAllow([line, "(ALL, !operator) ALL"], SLEEP)).toBe(false);
    // Root among them: this one can match.
    expect(listedRulesAllow([line, "(operator, root) ALL"], SLEEP)).toBe(false);
  });

  it("needs a password for anything it can't be sure of", () => {
    expect(lastRuleAllows("(ALL) ALL", SLEEP)).toBe(false);
    expect(lastRuleAllows(`(root) PASSWD: ${SLEEP}`, SLEEP)).toBe(false);
    expect(lastRuleAllows("(root) NOPASSWD: /usr/bin/", SLEEP)).toBe(false);
    expect(lastRuleAllows("(root) NOPASSWD: /usr/bin/pmset *", SLEEP)).toBe(
      false,
    );
    expect(lastRuleAllows("(ALL, !root) NOPASSWD: ALL", SLEEP)).toBe(false);
    expect(lastRuleAllows("(operator) NOPASSWD: ALL", SLEEP)).toBe(false);
    expect(lastRuleAllows(`(root) NOPASSWD: ALL, !${SLEEP}`, SLEEP)).toBe(
      false,
    );
    expect(
      lastRuleAllows(`(root) NOPASSWD: ${SLEEP}, PASSWD: ${SLEEP}`, SLEEP),
    ).toBe(false);
    expect(lastRuleAllows(`(root) NOPASSWD: SETENV: ${SLEEP}`, SLEEP)).toBe(
      false,
    );
    expect(lastRuleAllows("", SLEEP)).toBe(false);
  });
});

describe("unlockPlist", () => {
  it("escapes the user and password for the plist", () => {
    const plist = unlockPlist("alice", `a&b<c>"d'e`);
    expect(plist.startsWith('<?xml version="1.0"')).toBe(true);
    expect(plist).toContain(
      "<key>Password</key>\n<string>a&amp;b&lt;c&gt;&quot;d&apos;e</string>",
    );
    expect(plist).toContain("<key>Username</key>\n<string>alice</string>");
  });
});

describe("detachedSudoScript", () => {
  it("checks for a Mac, then runs the command after the delay", () => {
    const script = detachedSudoScript("sleep", 3);
    expect(script).toContain(`exit ${NOT_MAC_EXIT}`);
    expect(script).toContain(
      "nohup /bin/sh -c 'sleep 3; sudo -n -u root /usr/bin/pmset sleepnow' </dev/null",
    );
  });
});

describe("wakeScriptFor", () => {
  it("fails when caffeinate does", () => {
    const script = wakeScriptFor("/usr/bin/caffeinate");
    expect(script).toContain("/usr/bin/caffeinate -u -t 2 || exit 1");
  });
});

describe("shared helpers", () => {
  it("knows a Mac by its switch or a tag", () => {
    expect(isMacHost(true, null)).toBe(true);
    expect(isMacHost(false, "linux, MacOS")).toBe(true);
    expect(isMacHost(undefined, ["Darwin"])).toBe(true);
    expect(isMacHost(false, "linux,proxmox")).toBe(false);
    expect(tagsSayMac("machine")).toBe(false);
    expect(tagsSayMac("apple")).toBe(false);
  });

  it("writes a sudoers line for these three commands only", () => {
    expect(sudoersLine("alice")).toBe(
      "alice ALL=(root) NOPASSWD: /usr/bin/pmset sleepnow, /sbin/shutdown -r now, /sbin/shutdown -h now",
    );
    expect(() => sudoersLine("alice; rm -rf /")).toThrow();
    expect(() => sudoersLine("it's")).toThrow();
  });

  it("checks the sudoers file before installing it", () => {
    const command = sudoersInstallCommand("alice");
    expect(command.indexOf("visudo -cf")).toBeLessThan(
      command.indexOf("sudo -u root install"),
    );
    expect(command).toContain("-m 440 -o root -g wheel");
    expect(command).toContain("/etc/sudoers.d/termix-mac-manager");
    // A private file from mktemp, never a fixed name in /tmp.
    expect(command).toContain("mktemp");
    expect(command).not.toContain("/tmp/");
    // One line, so it pastes into any shell.
    expect(command).not.toMatch(/\n/);
  });

  it("formats sizes and uptime", () => {
    expect(formatBytes(137438953472)).toBe("128 GB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(null)).toBe("");
    expect(formatUptime(259200 + 3 * 3600)).toBe("3 d 3 h");
    expect(formatUptime(5 * 3600 + 20 * 60)).toBe("5 h 20 min");
    expect(formatUptime(420)).toBe("7 min");
  });
});
