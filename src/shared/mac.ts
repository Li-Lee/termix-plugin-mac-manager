// Shared by the backend and the frontend. Plain functions, no Termix imports.

export const PLUGIN_ID = "mac-manager";
export const TAB_ID = "mac-manager";
/** The host switch in the host editor. */
export const ENABLE_KEY = "enableMac";

/** Tags that mark a host as a Mac without turning the switch on, compared without case. */
export const MAC_TAGS = ["macos", "mac", "darwin"];

export type PowerAction =
  "sleep" | "wake" | "restart" | "restart-unlock" | "shutdown";

/** What Sleep, Restart and Shut Down run as root, and all the optional sudoers line allows. */
export const SUDO_COMMANDS = {
  sleep: "/usr/bin/pmset sleepnow",
  restart: "/sbin/shutdown -r now",
  shutdown: "/sbin/shutdown -h now",
} as const;

export type SudoAction = keyof typeof SUDO_COMMANDS;

export const SUDOERS_FILE = "/etc/sudoers.d/termix-mac-manager";

/** The most host ids one /scan or /enable request takes. */
export const MAX_HOST_IDS = 500;

export function tagList(tags: readonly string[] | string | null | undefined) {
  if (!tags) return [];
  const list = typeof tags === "string" ? tags.split(",") : tags;
  return list.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean);
}

export function tagsSayMac(
  tags: readonly string[] | string | null | undefined,
): boolean {
  return tagList(tags).some((tag) => MAC_TAGS.includes(tag));
}

/** A host counts as a Mac when its switch is on or one of its tags says so. */
export function isMacHost(
  enabled: unknown,
  tags: readonly string[] | string | null | undefined,
): boolean {
  return enabled === true || tagsSayMac(tags);
}

const SAFE_USER = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

export function isSafeUserName(user: string): boolean {
  return SAFE_USER.test(user);
}

/** The sudoers line that lets `user` sleep, restart and shut down the Mac. */
export function sudoersLine(user: string): string {
  if (!isSafeUserName(user)) throw new Error("Unexpected user name");
  return `${user} ALL=(root) NOPASSWD: ${Object.values(SUDO_COMMANDS).join(", ")}`;
}

/**
 * What to paste into Terminal on the Mac. It writes the line to a new private
 * file from mktemp (never a fixed /tmp name another account could plant),
 * checks it with visudo before putting it in place, so a mistake can't break
 * sudo, and always deletes the file. One `/bin/sh -c` line, so it works in
 * any shell it's pasted into.
 */
export function sudoersInstallCommand(user: string): string {
  const line = sudoersLine(user);
  const script = [
    `f=$(mktemp) || exit 1`,
    `printf "%s\\n" "${line}" > "$f" && sudo -u root visudo -cf "$f" && sudo -u root install -m 440 -o root -g wheel "$f" ${SUDOERS_FILE}`,
    `s=$?`,
    `rm -f "$f"`,
    `exit $s`,
  ].join("; ");
  return `/bin/sh -c '${script}'`;
}

/** From the NVMe SMART log. Each value is null when the disk didn't give it. */
export interface DiskSmart {
  /** Share of the rated write life used, in percent. It can pass 100. */
  percentUsed: number | null;
  /** Spare blocks left, in percent. */
  spare: number | null;
  /** The disk warns when spare drops below this, in percent. */
  spareThreshold: number | null;
  bytesWritten: number | null;
  /** Data the disk couldn't recover (Media and Data Integrity Errors). */
  mediaErrors: number | null;
  temperatureC: number | null;
}

export interface MacInfo {
  user: string;
  name: string;
  version: string;
  build: string;
  model: string;
  chip: string;
  memoryBytes: number | null;
  uptimeSeconds: number | null;
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  /** The startup disk's SMART status; null when the disk doesn't report one. */
  diskHealth: "verified" | "failing" | null;
  /** The startup disk's NVMe SMART log; null when macOS doesn't share it. */
  diskSmart: DiskSmart | null;
  /** The battery line from pmset, or null on a Mac without one. */
  battery: string | null;
  /** pmset settings that decide how the Mac sleeps and wakes. */
  power: Record<string, string>;
  /** Whether the sudoers line allows each action without a password. */
  sudo: Record<SudoAction, boolean>;
  /** FileVault on or off; null when the Mac didn't say. */
  fileVault: boolean | null;
  /** Whether the Mac can restart with FileVault unlocked once (fdesetup authrestart). */
  authRestart: boolean;
  /** Whether SSH can unlock FileVault after a restart; null when unknown. */
  sshUnlock: boolean | null;
}

/** What the Mac says before Sleep, Restart and Shut Down. */
export interface PowerCheck {
  passwordless: Record<SudoAction, boolean>;
  fileVault: boolean | null;
  authRestart: boolean;
  /** Whether SSH can unlock FileVault after a restart; null when unknown. */
  sshUnlock: boolean | null;
}

/**
 * What the action dialog asks about: Sleep, Restart or Shut Down, with what
 * the Mac said before when the asker knows it.
 */
export interface ActionAsk {
  action: SudoAction;
  check?: PowerCheck;
}

export interface AsleepEntry {
  hostId: number;
  since: string;
}

export interface ScanRow {
  hostId: number;
  name: string;
  /** What `uname -s` answered, like "Darwin" or "Linux". */
  os: string | null;
  enabled: boolean;
  tagged: boolean;
  error: string | null;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** "12 d 3 h", "5 h 20 min" or "7 min". */
export function formatUptime(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "";
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes} min`;
  return `${minutes} min`;
}
