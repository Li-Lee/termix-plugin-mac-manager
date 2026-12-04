import {
  SUDO_COMMANDS,
  type DiskSmart,
  type MacInfo,
  type PowerCheck,
  type SudoAction,
} from "../shared/mac.js";

// Scripts go to `/bin/sh -s` on stdin, so the user's login shell (often zsh
// on a Mac) never parses them. Each prints key=value lines.

export const SCRIPT_SHELL = "/bin/sh -s";

/** The exit code a script uses when the host isn't a Mac. */
export const NOT_MAC_EXIT = 3;

// Every sudo call here names root with `-u root`. A sudoers
// `Defaults runas_default=<user>` makes plain `sudo <command>` run as that
// user: the check would then judge the wrong entry, and the actions would run
// as someone who can't sleep or restart the Mac, reporting success anyway.

// Which of our commands sudo runs without a password, in sudo's own words.
// `sudo -ll <command>` prints the one entry sudo picked for exactly that
// command, and its Options say `!authenticate` when it needs no password.
// sudo does all the matching (aliases, folders, run-as lists, the last match
// winning), so nothing here guesses at sudoers. Anything else, including an
// entry with no Options line, counts as needing the password.
// sudo before 1.9.15 prints only the command for `-ll`, not the entry: then
// the line is `sudo_listed`, and sudoSetup checks the listed rules in reverse.
// Listing needs no password while any rule for the user is NOPASSWD. With
// none, the first call fails and nothing more is asked. The passwordless path
// relies on this, because its sudo runs detached and can't report a refusal.
const SUDO_NOPASSWD = [
  `if list=$(LC_ALL=C sudo -n -l 2>/dev/null); then`,
  `printf '%s\\n' "$list" | sed -n 's/^[[:blank:]]*\\((.*\\)$/sudo_rule=\\1/p'`,
  ...(Object.entries(SUDO_COMMANDS) as [SudoAction, string][]).map(
    ([action, command]) =>
      `ll=$(LC_ALL=C sudo -n -u root -ll ${command} 2>/dev/null); ` +
      `if printf '%s\\n' "$ll" | grep -q 'Options:.*!authenticate'; then echo "sudo_nopasswd=${action}"; ` +
      `elif [ -n "$ll" ] && ! printf '%s\\n' "$ll" | grep -q 'Sudoers entry:'; then echo "sudo_listed=${action}"; fi`,
  ),
  `fi`,
].join("\n");

// FileVault on or off, whether the Mac can restart unlocked once, and its chip
// and macOS version, which say whether SSH can unlock it after a restart. None
// needs root. "FileVault is On.", "FileVault is Off.", or an encryption or
// decryption in progress. hw.optional.arm64 is 1 on Apple silicon, even
// under Rosetta, and missing on Intel.
const FILEVAULT = `echo "filevault=$(fdesetup status 2>/dev/null | head -1)"
echo "authrestart=$(fdesetup supportsauthrestart 2>/dev/null)"
echo "arm64=$(sysctl -n hw.optional.arm64 2>/dev/null)"
echo "macos=$(sw_vers -productVersion 2>/dev/null)"`;

export const INFO_SCRIPT = `os=$(uname -s)
echo "os=$os"
[ "$os" = Darwin ] || exit 0
echo "user=$(id -un)"
echo "name=$(scutil --get ComputerName 2>/dev/null)"
echo "version=$(sw_vers -productVersion 2>/dev/null)"
echo "build=$(sw_vers -buildVersion 2>/dev/null)"
echo "model=$(sysctl -n hw.model 2>/dev/null)"
echo "chip=$(sysctl -n machdep.cpu.brand_string 2>/dev/null)"
echo "memory=$(sysctl -n hw.memsize 2>/dev/null)"
echo "boottime=$(sysctl -n kern.boottime 2>/dev/null)"
echo "now=$(date +%s)"
disk=/System/Volumes/Data
[ -d "$disk" ] || disk=/
df -k "$disk" 2>/dev/null | awk 'NR==2 {print "disk=" $2 " " $4}'
LC_ALL=C diskutil info "$disk" 2>/dev/null | awk -F': *' '$1 ~ /^ *SMART Status$/ {print "smart=" $2}'
LC_ALL=C diskutil info -plist "$disk" 2>/dev/null | plutil -extract SMARTDeviceSpecificKeysMayVaryNotGuaranteed json -o - - 2>/dev/null | awk 'NR==1 && /^\\{/ {print "smart_log=" $0}'
pmset -g batt 2>/dev/null | awk -F'\\t' 'NR==2 {print "battery=" $2}'
pmset -g 2>/dev/null | awk '$1=="sleep"||$1=="displaysleep"||$1=="womp"||$1=="ttyskeepawake"||$1=="tcpkeepalive" {print "pm_" $1 "=" $2}'
${FILEVAULT}
${SUDO_NOPASSWD}
`;

/** Before a sudo action, and for the menu: is it a Mac, and what may the user run without a password. */
export const SUDO_RULES_SCRIPT = `[ "$(uname -s)" = Darwin ] || { echo "not-mac"; exit ${NOT_MAC_EXIT}; }
echo "user=$(id -un)"
${FILEVAULT}
${SUDO_NOPASSWD}
exit 0
`;

/** Printed by the root shell once sudo has taken the password. */
export const SUDO_OK = "mac-manager-sudo-ok";

/** Quotes a value for sh. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * The command for Sleep, Restart or Shut Down with the person's password,
 * sent as stdin (passwordStdin). The password is never in the command: the
 * `read` builtin takes it from stdin and the `printf` builtin hands it to
 * `sudo -S`, so it shows in no process list and is written nowhere. `-k`
 * ignores a cached sudo ticket, so a wrong password is always caught. Once
 * sudo has taken it, the root shell prints SUDO_OK and starts the action a few
 * seconds later, detached, as the passwordless path does.
 */
export function passwordSudoCommand(
  action: SudoAction,
  delaySeconds: number,
): string {
  return passwordCommandFor(SUDO_COMMANDS[action], delaySeconds);
}

/**
 * A script as one `/bin/sh -c` command for sshd to hand to the login shell.
 * One line, because csh and tcsh refuse a line break inside quotes.
 */
function shCommand(lines: string[]): string {
  return `/bin/sh -c ${shellQuote(lines.join("; "))}`;
}

/** passwordSudoCommand for any command. Tests run it with a stand-in sudo. */
export function passwordCommandFor(
  command: string,
  delaySeconds: number,
): string {
  const later = `sleep ${delaySeconds}; ${command}`;
  const asRoot = `echo ${SUDO_OK}; nohup /bin/sh -c ${shellQuote(later)} </dev/null >/dev/null 2>&1 &`;
  return shCommand([
    `[ "$(uname -s)" = Darwin ] || { echo not-mac; exit ${NOT_MAC_EXIT}; }`,
    "IFS= read -r P",
    `printf '%s\\n' "$P" | sudo -k -S -p '' -u root /bin/sh -c ${shellQuote(asRoot)}`,
  ]);
}

/** Printed when fdesetup wouldn't arm the unlocked restart. */
export const UNLOCK_FAILED = "mac-manager-unlock-failed";

/** Escapes text for a plist <string>. */
export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** What `fdesetup authrestart -inputplist` reads. */
export function unlockPlist(user: string, password: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>Username</key>
<string>${xmlEscape(user)}</string>
<key>Password</key>
<string>${xmlEscape(password)}</string>
</dict>
</plist>
`;
}

/**
 * Restart and Unlock: arms `fdesetup authrestart -delayminutes -1` (macOS
 * then unlocks FileVault by itself at the next restart), then restarts a few
 * seconds later, detached, like Restart. stdin is the password line, then
 * unlockPlist.
 *
 * sudo gets the password line and nothing else. After a wrong password sudo
 * reads the next line of its input as another try, so a plist behind the
 * password would turn one typo into three attempts (counted by a lockout
 * policy). The plist goes to the root shell through a named pipe instead, in
 * a private folder from mktemp: in memory only, never on disk. The pipe's
 * path is the root shell's $1. Whatever happens, the folder is removed and the
 * writer stopped. A background job's stdin is /dev/null unless it is handed
 * another descriptor, hence fd 3.
 */
export function restartUnlockCommand(delaySeconds: number): string {
  return restartUnlockCommandFor(
    { fdesetup: "/usr/bin/fdesetup", restart: SUDO_COMMANDS.restart },
    delaySeconds,
  );
}

/** restartUnlockCommand with other programs. Tests run it with stand-ins. */
export function restartUnlockCommandFor(
  programs: { fdesetup: string; restart: string },
  delaySeconds: number,
): string {
  const later = `sleep ${delaySeconds}; ${programs.restart}`;
  const asRoot = [
    `echo ${SUDO_OK}`,
    `${programs.fdesetup} authrestart -delayminutes -1 -inputplist < "$1" 2>&1 || { echo ${UNLOCK_FAILED}; exit 5; }`,
    `nohup /bin/sh -c ${shellQuote(later)} </dev/null >/dev/null 2>&1 &`,
  ].join("; ");
  return shCommand([
    `[ "$(uname -s)" = Darwin ] || { echo not-mac; exit ${NOT_MAC_EXIT}; }`,
    "IFS= read -r P",
    "d=$(mktemp -d) || exit 1",
    `mkfifo "$d/plist" || { rm -rf "$d"; exit 1; }`,
    "exec 3<&0",
    `cat <&3 > "$d/plist" & c=$!`,
    "exec 3<&-",
    `printf '%s\\n' "$P" | sudo -k -S -p '' -u root /bin/sh -c ${shellQuote(asRoot)} sh "$d/plist"`,
    "s=$?",
    `kill "$c" 2>/dev/null`,
    `rm -rf "$d"`,
    "exit $s",
  ]);
}

/** What sudo reads; null for a password it could never take. */
export function passwordStdin(password: string): string | null {
  if (!password || password.length > 1024 || /[\r\n\0]/.test(password)) {
    return null;
  }
  return `${password}\n`;
}

const NOT_SUDOER =
  /not in the sudoers|not allowed to (run|execute)|may not run sudo/i;
const WRONG_PASSWORD =
  /Sorry, try again|incorrect password|no password was provided/i;

/**
 * Why sudo didn't take the password, from what it printed (in English: exec
 * sessions get no locale). null when it wasn't sudo that failed.
 */
export function sudoRefusal(
  stderr: string,
): "not-sudoer" | "wrong-password" | null {
  if (NOT_SUDOER.test(stderr)) return "not-sudoer";
  if (WRONG_PASSWORD.test(stderr)) return "wrong-password";
  return null;
}

/** Runs `command` with sudo a few seconds after the SSH session ends. */
export function detachedSudoScript(action: SudoAction, delaySeconds: number) {
  const command = SUDO_COMMANDS[action];
  return `[ "$(uname -s)" = Darwin ] || { echo "not-mac"; exit ${NOT_MAC_EXIT}; }
nohup /bin/sh -c 'sleep ${delaySeconds}; sudo -n -u root ${command}' </dev/null >/dev/null 2>&1 &
echo ok
`;
}

/**
 * Wakes the Mac fully: a plain connect only reaches a dark wake. Fails when
 * caffeinate does, so a Mac left in a dark wake isn't reported awake.
 */
export function wakeScriptFor(caffeinate: string): string {
  return `[ "$(uname -s)" = Darwin ] || { echo "not-mac"; exit ${NOT_MAC_EXIT}; }
${caffeinate} -u -t 2 || exit 1
echo ok
`;
}

export const WAKE_SCRIPT = wakeScriptFor("/usr/bin/caffeinate");

export const UNAME_SCRIPT = "uname -s\n";

export const UPDATES_SCRIPT = `[ "$(uname -s)" = Darwin ] || { echo "not-mac"; exit ${NOT_MAC_EXIT}; }
softwareupdate -l 2>&1
`;

export function parsePairs(stdout: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    pairs.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  return pairs;
}

/**
 * For sudo before 1.9.15, which says only that it would run a command, not
 * which entry it matched. Walk backward past unrelated literal commands, and
 * past entries for other run-as users: every call names root (`-u root`), so
 * those can't match. An unsupported entry could override an earlier grant, so
 * stop there.
 */
export function listedRulesAllow(
  rules: readonly string[],
  command: string,
): boolean {
  const [path, ...args] = command.split(" ");
  const name = path.slice(path.lastIndexOf("/") + 1);
  for (let i = rules.length - 1; i >= 0; i--) {
    const runAs = /^\(([^():]*)(?::[^()]*)?\)\s/.exec(rules[i]);
    const users = runAs?.[1].split(",").map((user) => user.trim()) ?? [];
    // Plain user names other than root (aliases are uppercase, and %, #, +
    // or ! need sudo to resolve them).
    if (
      users.length > 0 &&
      users.every(
        (user) => /^[a-z_][a-z0-9_.-]*$/.test(user) && user !== "root",
      )
    )
      continue;
    const line =
      /^\((root|ALL|ALL\s*:\s*ALL)\)\s+(?:(NOPASSWD|PASSWD):\s*)?(.+)$/.exec(
        rules[i],
      );
    if (!line) return false;
    const items = line[3].split(",").map((item) => item.trim());
    if (
      !items.every(
        (item) =>
          item === "ALL" ||
          /^\/(?:[\w.+-]+\/)*[\w.+-]+(?: [\w .+-]+)?$/.test(item),
      )
    )
      return false;
    for (const item of items) {
      if (item === "ALL" || item === command || item === path)
        return line[2] === "NOPASSWD";
      const [otherPath, ...otherArgs] = item.split(" ");
      // sudo may match a different path with the same basename and inode.
      if (
        otherPath !== path &&
        otherPath.endsWith("/" + name) &&
        (!otherArgs.length || otherArgs.join(" ") === args.join(" "))
      )
        return false;
    }
  }
  return false;
}

/** Which actions run without a password, from what the check script printed. */
export function sudoSetup(stdout: string): Record<SudoAction, boolean> {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim());
  const has = new Set(lines);
  const rules = lines
    .filter((line) => line.startsWith("sudo_rule="))
    .map((line) => line.slice("sudo_rule=".length));
  const sudo = {} as Record<SudoAction, boolean>;
  for (const action of Object.keys(SUDO_COMMANDS) as SudoAction[]) {
    sudo[action] =
      has.has(`sudo_nopasswd=${action}`) ||
      (has.has(`sudo_listed=${action}`) &&
        listedRulesAllow(rules, SUDO_COMMANDS[action]));
  }
  return sudo;
}

/** FileVault from `fdesetup status`: on (or changing), off, or unknown. */
function fileVaultOf(status: string | undefined): boolean | null {
  if (!status) return null;
  if (/FileVault is Off/i.test(status)) return false;
  if (/FileVault is On|in progress/i.test(status)) return true;
  return null;
}

/**
 * Whether SSH can unlock FileVault after a restart: Apple silicon with macOS 26
 * or later, and Remote Login on (it is: we signed in over SSH). From Apple's
 * Platform Security guide. null when the Mac didn't say its version.
 */
function sshUnlockOf(pairs: Map<string, string>): boolean | null {
  const major = /^(\d+)/.exec(pairs.get("macos") ?? "")?.[1];
  if (!major) return null;
  return pairs.get("arm64") === "1" && Number(major) >= 26;
}

/** What SUDO_RULES_SCRIPT printed, for the menu and before an action. */
export function parsePowerCheck(stdout: string): PowerCheck & { user: string } {
  const pairs = parsePairs(stdout);
  return {
    user: pairs.get("user") ?? "",
    passwordless: sudoSetup(stdout),
    fileVault: fileVaultOf(pairs.get("filevault")),
    authRestart: pairs.get("authrestart") === "true",
    sshUnlock: sshUnlockOf(pairs),
  };
}

function num(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * diskutil's "SMART Status": "Verified", "Failing", or "Not Supported" for a
 * disk that doesn't report one (USB, virtual). Any other word is a warning.
 */
function diskHealthOf(value: string | undefined): MacInfo["diskHealth"] {
  if (!value || /^not supported/i.test(value)) return null;
  return value === "Verified" ? "verified" : "failing";
}

// NVMe counts data in units of 1000 blocks of 512 bytes.
const NVME_DATA_UNIT = 512_000;

/**
 * The NVMe SMART log diskutil shares as SMARTDeviceSpecificKeysMayVaryNotGuaranteed,
 * as one line of JSON. 128-bit counters come split in two: KEY_0 low, KEY_1 high.
 * TEMPERATURE is in kelvin, 0 when not reported.
 */
function diskSmartOf(value: string | undefined): DiskSmart | null {
  if (!value) return null;
  let log: unknown;
  try {
    log = JSON.parse(value);
  } catch {
    return null;
  }
  if (!log || typeof log !== "object" || Array.isArray(log)) return null;
  const entries = log as Record<string, unknown>;
  const count = (key: string): number | null => {
    const found = entries[key];
    return typeof found === "number" &&
      Number.isSafeInteger(found) &&
      found >= 0
      ? found
      : null;
  };
  const wide = (key: string): number | null => {
    const low = count(`${key}_0`);
    return low === null ? null : (count(`${key}_1`) ?? 0) * 2 ** 64 + low;
  };
  const units = wide("DATA_UNITS_WRITTEN");
  const kelvin = count("TEMPERATURE");
  const smart: DiskSmart = {
    percentUsed: count("PERCENTAGE_USED"),
    spare: count("AVAILABLE_SPARE"),
    spareThreshold: count("AVAILABLE_SPARE_THRESHOLD"),
    bytesWritten: units === null ? null : units * NVME_DATA_UNIT,
    mediaErrors: wide("MEDIA_ERRORS"),
    temperatureC: kelvin ? kelvin - 273 : null,
  };
  return Object.values(smart).some((field) => field !== null) ? smart : null;
}

/** null when the host isn't a Mac. */
export function parseInfo(stdout: string): MacInfo | null {
  const pairs = parsePairs(stdout);
  if (pairs.get("os") !== "Darwin") return null;
  // "{ sec = 1794938048, usec = 16326 } Tue Nov 17 12:54:08 2026"
  const boot = num(/\bsec = (\d+)/.exec(pairs.get("boottime") ?? "")?.[1]);
  const now = num(pairs.get("now"));
  const [total, free] = (pairs.get("disk") ?? "").split(/\s+/).map(num);
  const power: Record<string, string> = {};
  for (const [key, value] of pairs) {
    if (key.startsWith("pm_")) power[key.slice(3)] = value;
  }
  const sudo = sudoSetup(stdout);
  return {
    user: pairs.get("user") ?? "",
    name: pairs.get("name") ?? "",
    version: pairs.get("version") ?? "",
    build: pairs.get("build") ?? "",
    model: pairs.get("model") ?? "",
    chip: pairs.get("chip") ?? "",
    memoryBytes: num(pairs.get("memory")),
    uptimeSeconds:
      boot !== null && now !== null && now >= boot ? now - boot : null,
    diskTotalBytes: total != null ? total * 1024 : null,
    diskFreeBytes: free != null ? free * 1024 : null,
    diskHealth: diskHealthOf(pairs.get("smart")),
    diskSmart: diskSmartOf(pairs.get("smart_log")),
    battery: pairs.get("battery") || null,
    power,
    sudo,
    fileVault: fileVaultOf(pairs.get("filevault")),
    authRestart: pairs.get("authrestart") === "true",
    sshUnlock: sshUnlockOf(pairs),
  };
}

export interface UpdateList {
  updates: string[];
  /** The last line softwareupdate printed when it found nothing or failed. */
  message: string;
}

// What softwareupdate prints while it works, not a result.
const UPDATE_PROGRESS =
  /^(Software Update Tool|Finding available software|Software Update found|Title:)/;
const NO_UPDATES = /^No new software available/i;

/**
 * Reads `softwareupdate -l 2>&1`. Through a pipe its results and errors
 * (stderr) come first and its progress lines (stdout) last, so the message is
 * the last line that isn't progress. "No new software available" is no
 * updates, not a message: the tab says that in its own words.
 */
export function parseUpdates(stdout: string): UpdateList {
  const updates: string[] = [];
  let message = "";
  let none = false;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    const label = /^\*\s*Label:\s*(.+)$/.exec(line);
    if (label) {
      updates.push(label[1].trim());
    } else if (NO_UPDATES.test(line)) {
      none = true;
    } else if (line && !UPDATE_PROGRESS.test(line)) {
      message = line;
    }
  }
  return { updates, message: updates.length || none ? "" : message };
}
