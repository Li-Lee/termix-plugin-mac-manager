import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUDO_COMMANDS, type SudoAction } from "../../src/shared/mac.js";

// What real sudo prints for `LC_ALL=C sudo -n -u root -ll <command>`, for the
// sudoers setups named below. sudo 1.9.15 and later print the one entry it
// picked for that command: copied from 1.9.16p2 (Debian 13) and 1.9.17p2
// (macOS 27). Older sudo prints only the command (llOld): copied from 1.9.13p3
// (Debian 12). macOS shipped 1.9.5p2, then 1.9.13p2 for many releases, then
// 1.9.17p2 (Apple's sudo source); no older Mac was at hand to copy from.

/** A NOPASSWD rule that sudo matched last: no password. */
export const llNoPassword = (
  command: string,
) => `Sudoers entry: /private/etc/sudoers.d/termix-mac-manager
    RunAsUsers: root
    Options: !authenticate
    Commands:
\t${command}
    Matched: ${command}
`;

/** macOS's own `%admin ALL = (ALL) ALL`: a password, and no Options line at all. */
export const llAdmin = (command: string) => `Sudoers entry: /private/etc/sudoers
    RunAsUsers: ALL
    Commands:
\tALL
    Matched: ${command}
`;

/**
 * A NOPASSWD rule for `/usr/bin/pmset sleepnow`, then `PASSWD: /usr/bin/`: sudo
 * takes the folder rule, the later match, and asks for a password.
 */
export const llFolderPassword = (
  command: string,
) => `Sudoers entry: /etc/sudoers.d/alice
    RunAsUsers: root
    Options: authenticate
    Commands:
\t/usr/bin/
    Matched: ${command}
`;

/**
 * sudo before 1.9.15 (here 1.9.13p3, Debian 12): `-ll <command>` prints only the
 * command when sudo would run it, whichever entry matched, and nothing when not.
 */
export const llOld = (command: string) => `${command}
`;

export interface Listing {
  /** `sudo -n -l` fails: the user has no NOPASSWD rule, so listing needs a password. */
  refused?: boolean;
  /** The rule lines `sudo -n -l` lists, as sudo prints them. */
  rules?: string[];
  /** What `sudo -n -ll <command>` prints for each action; nothing when left out. */
  entries?: Partial<Record<SudoAction, string>>;
}

/**
 * A folder with stand-ins for sudo (listing only) and uname, to run the real
 * check script the way a Mac's /bin/sh would. Remove it with `done()`.
 */
export async function listingMac(listing: Listing) {
  const dir = await mkdtemp(join(tmpdir(), "mac-manager-listing-"));
  // `sudo -n -l <command>` prints the command when sudo permits it at all,
  // whichever entry it uses; `sudo -n -ll <command>` prints that entry.
  const cases = (Object.keys(SUDO_COMMANDS) as SudoAction[])
    .map((action) => {
      const file = join(dir, `ll-${action}`);
      const command = SUDO_COMMANDS[action];
      return [
        `  "-n -l ${command}") [ -s "${file}" ] && echo "${command}" ;;`,
        `  "-n -u root -ll ${command}") cat "${file}" 2>/dev/null ;;`,
      ].join("\n");
    })
    .join("\n");
  const listed = (listing.rules ?? []).map((rule) => `    ${rule}`).join("\n");
  await writeFile(
    join(dir, "sudo"),
    `#!/bin/sh
# Stand-in for sudo -n -l and sudo -n -u root -ll <command>. Without -u root it
# answers nothing. It never runs anything.
printf '%s\\n' "$*" >> "${dir}/argv"
case "$*" in
  "-n -l") [ -z "${listing.refused ? "1" : ""}" ] || { echo "sudo: a password is required" >&2; exit 1; }
    printf '%s\\n' "User alice may run the following commands on this host:"
    cat "${dir}/rules" ;;
${cases}
  *) exit 2 ;;
esac
`,
  );
  await writeFile(join(dir, "uname"), `#!/bin/sh\necho Darwin\n`);
  await writeFile(join(dir, "rules"), listed ? `${listed}\n` : "");
  await chmod(join(dir, "sudo"), 0o755);
  await chmod(join(dir, "uname"), 0o755);
  for (const [action, text] of Object.entries(listing.entries ?? {})) {
    await writeFile(join(dir, `ll-${action}`), text);
  }

  /** Runs a script on stdin of /bin/sh -s, as the plugin sends it. */
  const run = (script: string) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = execFile(
        "/bin/sh",
        ["-s"],
        { env: { PATH: `${dir}:/usr/bin:/bin`, LC_ALL: "C" } },
        (error, stdout, stderr) =>
          resolve({
            code: error ? Number(error.code ?? 1) : 0,
            stdout,
            stderr,
          }),
      );
      child.stdin!.end(script);
    });

  return {
    dir,
    run,
    done: () => rm(dir, { recursive: true, force: true }),
  };
}
