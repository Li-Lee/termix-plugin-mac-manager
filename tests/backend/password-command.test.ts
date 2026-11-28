import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  NOT_MAC_EXIT,
  SUDO_OK,
  passwordCommandFor,
  passwordStdin,
  passwordSudoCommand,
  restartUnlockCommandFor,
  sudoRefusal,
  unlockPlist,
  UNLOCK_FAILED,
  wakeScriptFor,
} from "../../src/backend/scripts.js";
import {
  SUDOERS_FILE,
  sudoersInstallCommand,
  sudoersLine,
} from "../../src/shared/mac.js";

// Runs the password command in a real /bin/sh, the way the Mac's sshd hands it
// to the login shell, with a stand-in sudo and uname on PATH. The command it
// starts only writes a file: the real one would put this machine to sleep.

const PASSWORD = `right horse 'battery' "staple" $HOME \\ ;`;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mac-manager-sudo-"));
  await writeFile(
    join(dir, "sudo"),
    `#!/bin/sh
# Stand-in for sudo -k -S -p '' -u root <command...>: logs its arguments and, like the
# real one, reads a line per try, up to three tries. With KEEP_STDIN it keeps
# what was left on its input, to show what else sudo could have read.
printf '%s\\n' "$*" >> "${dir}/argv"
[ "$1" = -k ] && [ "$2" = -S ] && [ "$3" = -p ] && [ "$4" = "" ] || exit 2
# Root, named: a sudoers runas_default would run it as someone else.
[ "$5" = -u ] && [ "$6" = root ] || exit 2
shift 6
# Like a NOPASSWD rule: sudo then reads nothing.
if [ -z "$NOPASS" ]; then
  tries=0
  while :; do
    IFS= read -r pw || { echo "sudo: no password was provided" >&2; exit 1; }
    tries=$((tries + 1))
    echo try >> "${dir}/attempts"
    [ "$pw" = "$WANT" ] && break
    echo "Sorry, try again." >&2
    [ "$tries" -lt 3 ] || { echo "sudo: 3 incorrect password attempts" >&2; exit 1; }
  done
fi
[ -z "$KEEP_STDIN" ] || { cat > "${dir}/sudo-stdin-left"; exec "$@" </dev/null; }
exec "$@"
`,
  );
  await writeFile(join(dir, "uname"), `#!/bin/sh\necho "$OS"\n`);
  await writeFile(
    join(dir, "caffeinate"),
    `#!/bin/sh\nprintf '%s\\n' "$*" > "${dir}/caffeinate-argv"\nexit \${CAFF_EXIT:-0}\n`,
  );
  await writeFile(
    join(dir, "fdesetup"),
    `#!/bin/sh
# Stand-in for fdesetup authrestart: keeps its arguments and what it read.
printf '%s\\n' "$*" > "${dir}/fdesetup-argv"
cat > "${dir}/plist"
[ -z "$FDE_FAIL" ] || { echo "Error: User could not be authenticated."; exit 1; }
`,
  );
  for (const name of ["sudo", "uname", "fdesetup", "caffeinate"]) {
    await chmod(join(dir, name), 0o755);
  }
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function run(
  command: string,
  stdin: string,
  os = "Darwin",
  shell = "/bin/sh",
  extra: Record<string, string> = {},
) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (resolve) => {
      const child = execFile(
        shell,
        ["-c", command],
        {
          env: {
            PATH: `${dir}:/usr/bin:/bin`,
            WANT: PASSWORD,
            OS: os,
            ...extra,
          },
        },
        (error, stdout, stderr) =>
          resolve({
            code: error ? Number(error.code ?? 1) : 0,
            stdout,
            stderr,
          }),
      );
      child.stdin!.end(stdin);
    },
  );
}

/** How many passwords the stand-in sudo has tried. */
async function attempts(): Promise<number> {
  try {
    return (
      (await readFile(join(dir, "attempts"), "utf8")).split("\n").length - 1
    );
  } catch {
    return 0;
  }
}

async function waitForFile(path: string, ms = 5000): Promise<string> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await readFile(path, "utf8");
    } catch {
      if (Date.now() > until) throw new Error(`${path} never appeared`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

describe("password command", () => {
  it("hands the password to sudo on stdin and starts the action later", async () => {
    const done = join(dir, "done");
    const command = passwordCommandFor(`echo ran > ${done}`, 1);
    expect(command).not.toContain("horse");
    const started = Date.now();
    const result = await run(command, passwordStdin(PASSWORD)!);
    expect(result.stdout).toContain(SUDO_OK);
    expect(result.code).toBe(0);
    // The session ends right away; the action runs a second later.
    expect(Date.now() - started).toBeLessThan(900);
    expect(await waitForFile(done)).toBe("ran\n");
    // sudo got the password on stdin, never as an argument.
    const argv = await readFile(join(dir, "argv"), "utf8");
    expect(argv).not.toContain("horse");
    expect(argv).toMatch(/^-k -S -p {2}-u root \/bin\/sh -c /);
  });

  // sshd hands the command to the login shell first: zsh on a Mac.
  it.runIf(existsSync("/bin/zsh"))(
    "works with zsh as the login shell",
    async () => {
      const done = join(dir, "done");
      const result = await run(
        passwordCommandFor(`echo ran > ${done}`, 0),
        passwordStdin(PASSWORD)!,
        "Darwin",
        "/bin/zsh",
      );
      expect(result.stdout).toContain(SUDO_OK);
      expect(await waitForFile(done)).toBe("ran\n");
    },
  );

  // csh and tcsh refuse a line break inside quotes, so the command is one line.
  it("is one line", () => {
    expect(passwordSudoCommand("sleep", 3)).not.toMatch(/\n/);
    expect(
      restartUnlockCommandFor({ fdesetup: "fdesetup", restart: "true" }, 2),
    ).not.toMatch(/\n/);
  });

  it.runIf(existsSync("/bin/tcsh"))(
    "works with tcsh as the login shell",
    async () => {
      const done = join(dir, "done");
      const result = await run(
        passwordCommandFor(`echo ran > ${done}`, 0),
        passwordStdin(PASSWORD)!,
        "Darwin",
        "/bin/tcsh",
      );
      expect(result.stdout).toContain(SUDO_OK);
      expect(await waitForFile(done)).toBe("ran\n");
    },
  );

  it("says nothing ran when sudo refuses the password", async () => {
    const done = join(dir, "done");
    const result = await run(
      passwordCommandFor(`echo ran > ${done}`, 0),
      "wrong\n",
    );
    expect(result.stdout).not.toContain(SUDO_OK);
    expect(sudoRefusal(result.stderr)).toBe("wrong-password");
    expect(await attempts()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(readFile(done, "utf8")).rejects.toThrow();
  });

  it("stops before sudo on a host that isn't a Mac", async () => {
    const result = await run(
      passwordSudoCommand("sleep", 3),
      passwordStdin(PASSWORD)!,
      "Linux",
    );
    expect(result.code).toBe(NOT_MAC_EXIT);
    expect(result.stdout).toContain("not-mac");
    await expect(readFile(join(dir, "argv"), "utf8")).rejects.toThrow();
  });
});

describe("restart and unlock command", () => {
  const command = () =>
    restartUnlockCommandFor(
      {
        fdesetup: join(dir, "fdesetup"),
        restart: `echo restarted > ${join(dir, "restarted")}`,
      },
      0,
    );
  const stdin = () => passwordStdin(PASSWORD)! + unlockPlist("alice", PASSWORD);

  it("arms the unlocked restart with the plist, then restarts", async () => {
    const result = await run(command(), stdin());
    expect(result.stdout).toContain(SUDO_OK);
    expect(result.code).toBe(0);
    expect(await readFile(join(dir, "plist"), "utf8")).toBe(
      unlockPlist("alice", PASSWORD),
    );
    expect(await readFile(join(dir, "fdesetup-argv"), "utf8")).toBe(
      "authrestart -delayminutes -1 -inputplist\n",
    );
    expect(await waitForFile(join(dir, "restarted"))).toBe("restarted\n");
    expect(await readFile(join(dir, "argv"), "utf8")).not.toContain("horse");
  });

  // After a wrong password sudo reads its next line as another try. With the
  // plist on its input, one typo cost three tries (and sudo -v first didn't
  // help where verifypw lets -v skip the password).
  it("gives sudo the password line and nothing else", async () => {
    const result = await run(command(), stdin(), "Darwin", "/bin/sh", {
      KEEP_STDIN: "1",
    });
    expect(result.stdout).toContain(SUDO_OK);
    const argv = (await readFile(join(dir, "argv"), "utf8")).trim().split("\n");
    expect(argv).toHaveLength(1);
    expect(argv[0]).toMatch(/^-k -S -p {2}-u root \/bin\/sh -c /);
    expect(await readFile(join(dir, "sudo-stdin-left"), "utf8")).toBe("");
    expect(await readFile(join(dir, "plist"), "utf8")).toBe(
      unlockPlist("alice", PASSWORD),
    );
  });

  it("leaves no folder behind and doesn't hang, whatever happens", async () => {
    const tmp = join(dir, "tmp");
    await mkdir(tmp);
    for (const [input, extra] of [
      [stdin(), {}],
      [passwordStdin("wrong")! + unlockPlist("alice", "wrong"), {}],
      [stdin(), { FDE_FAIL: "1" }],
    ] as const) {
      await run(command(), input, "Darwin", "/bin/sh", {
        TMPDIR: tmp,
        ...extra,
      });
      expect(await readdir(tmp)).toEqual([]);
    }
  });

  // sudo reads the next line of stdin as another try after a wrong password.
  // With the plist behind the password, one typo cost three tries.
  it("spends one sudo try on a wrong password", async () => {
    const result = await run(
      command(),
      passwordStdin("wrong")! + unlockPlist("alice", "wrong"),
    );
    expect(result.stdout).not.toContain(SUDO_OK);
    expect(sudoRefusal(result.stderr)).toBe("wrong-password");
    expect(await attempts()).toBe(1);
    await expect(readFile(join(dir, "plist"), "utf8")).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(readFile(join(dir, "restarted"), "utf8")).rejects.toThrow();
  });

  it("hands fdesetup only the plist where sudo needs no password", async () => {
    const result = await run(command(), stdin(), "Darwin", "/bin/sh", {
      NOPASS: "1",
      KEEP_STDIN: "1",
    });
    expect(result.stdout).toContain(SUDO_OK);
    expect(await readFile(join(dir, "plist"), "utf8")).toBe(
      unlockPlist("alice", PASSWORD),
    );
    // sudo read nothing: just the password line was there, never the plist.
    expect(await readFile(join(dir, "sudo-stdin-left"), "utf8")).toBe(
      passwordStdin(PASSWORD),
    );
  });

  it("doesn't restart when fdesetup refuses", async () => {
    const result = await run(command(), stdin(), "Darwin", "/bin/sh", {
      FDE_FAIL: "1",
    });
    expect(result.stdout).toContain(UNLOCK_FAILED);
    expect(result.stdout).toContain("User could not be authenticated");
    expect(result.code).toBe(5);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(readFile(join(dir, "restarted"), "utf8")).rejects.toThrow();
  });
});

describe("wake script", () => {
  const wake = (extra: Record<string, string> = {}) =>
    run(
      "/bin/sh -s",
      wakeScriptFor(join(dir, "caffeinate")),
      "Darwin",
      "/bin/sh",
      extra,
    );

  it("wakes the Mac fully with caffeinate", async () => {
    const result = await wake();
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("ok");
    expect(await readFile(join(dir, "caffeinate-argv"), "utf8")).toBe(
      "-u -t 2\n",
    );
  });

  it("fails when caffeinate does, so a dark wake isn't reported awake", async () => {
    const result = await wake({ CAFF_EXIT: "1" });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("ok");
  });
});

describe("passwordStdin", () => {
  it("refuses what sudo could never take", () => {
    expect(passwordStdin("")).toBeNull();
    expect(passwordStdin("a\nb")).toBeNull();
    expect(passwordStdin("a\rb")).toBeNull();
    expect(passwordStdin("a".repeat(1025))).toBeNull();
    expect(passwordStdin("hunter2")).toBe("hunter2\n");
  });

  it("tells a wrong password from a user who can't use sudo", () => {
    expect(
      sudoRefusal("Sorry, try again.\nsudo: 1 incorrect password attempt"),
    ).toBe("wrong-password");
    expect(sudoRefusal("guest is not in the sudoers file.")).toBe("not-sudoer");
    expect(
      sudoRefusal(
        "Sorry, user guest is not allowed to execute '/bin/sh -c x' as root on mac.",
      ),
    ).toBe("not-sudoer");
    // Not sudo's words: something else failed, not the password.
    expect(
      sudoRefusal("sh: Syntax error: Unterminated quoted string"),
    ).toBeNull();
    expect(sudoRefusal("")).toBeNull();
  });
});

describe("sudoers install command", () => {
  // Runs what Mac Info shows to paste into Terminal, with a stand-in sudo
  // that only records what visudo and install were given.
  async function install(extra: Record<string, string> = {}) {
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "sudo"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/sudo-argv"
[ "$1" = -u ] && [ "$2" = root ] || exit 3
shift 2
case "$1" in
  visudo) cp "$3" "${dir}/checked"; [ -z "$VISUDO_FAIL" ] || exit 1 ;;
  install)
    shift
    while [ $# -gt 2 ]; do shift; done
    cp "$1" "${dir}/installed"
    printf '%s\\n' "$1" > "${dir}/temp-path"
    printf '%s\\n' "$2" > "${dir}/dest" ;;
  *) exit 2 ;;
esac
`,
    );
    await chmod(join(bin, "sudo"), 0o755);
    return new Promise<number>((resolve) => {
      execFile(
        "/bin/sh",
        ["-c", sudoersInstallCommand("alice")],
        { env: { PATH: `${bin}:/usr/bin:/bin`, TMPDIR: dir, ...extra } },
        (error) => resolve(error ? Number(error.code ?? 1) : 0),
      );
    });
  }

  it("installs the checked line from a private temp file, then deletes it", async () => {
    expect(await install()).toBe(0);
    const line = `${sudoersLine("alice")}\n`;
    expect(await readFile(join(dir, "checked"), "utf8")).toBe(line);
    expect(await readFile(join(dir, "installed"), "utf8")).toBe(line);
    expect((await readFile(join(dir, "dest"), "utf8")).trim()).toBe(
      SUDOERS_FILE,
    );
    // mktemp's own random name (macOS: in the user's private temp folder).
    const temp = (await readFile(join(dir, "temp-path"), "utf8")).trim();
    expect(temp).not.toContain("termix-mac-manager");
    expect(existsSync(temp)).toBe(false);
  });

  it("installs nothing when visudo finds a problem, and still deletes the file", async () => {
    expect(await install({ VISUDO_FAIL: "1" })).not.toBe(0);
    expect(existsSync(join(dir, "installed"))).toBe(false);
    const argv = await readFile(join(dir, "sudo-argv"), "utf8");
    const temp = /^-u root visudo -cf (\S+)$/m.exec(argv)?.[1];
    expect(temp).toBeTruthy();
    expect(existsSync(temp!)).toBe(false);
  });
});
