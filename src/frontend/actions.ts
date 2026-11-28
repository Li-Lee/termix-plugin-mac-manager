import { useToast, type TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import type {
  ActionAsk,
  PowerAction,
  PowerCheck,
  SudoAction,
} from "../shared/mac";
import { failureOf, getPowerCheck, postAction, type ApiFailure } from "./api";
import { setAsleep } from "./asleep-store";

export interface ActionTarget {
  id: number;
  name: string;
}

type App = Pick<TermixApp, "api" | "t">;
type Confirm = TermixApp["confirm"];

export interface PowerOptions {
  confirm: Confirm;
  /** Shows the action dialog (password, and Restart and Unlock). */
  askPassword: (ask: ActionAsk) => void;
  /** Already known (the Mac tab has it); asked of the Mac otherwise. */
  check?: PowerCheck;
}

/** Whether Restart's dialog offers Restart and Unlock on this Mac. */
export function canUnlock(action: SudoAction, check?: PowerCheck): boolean {
  return (
    action === "restart" && check?.fileVault === true && !!check.authRestart
  );
}

export interface RestartText {
  text: string;
  /** A second line, if any. */
  line?: string;
  /** Whether the second line is a warning. */
  warn?: boolean;
}

/**
 * Restart's text for what the Mac said. FileVault on: how to unlock it after
 * the restart, or a warning where only someone at the Mac can (SSH can't
 * unlock it: an Intel Mac or macOS before 26). Where Restart and Unlock is
 * offered too, the warning says plain Restart needs someone at the Mac and
 * Restart and Unlock doesn't.
 */
export function restartText(t: App["t"], check?: PowerCheck): RestartText {
  const fileVault = check?.fileVault;
  if (fileVault === false) return { text: t("confirm.restart.descriptionOff") };
  if (fileVault !== true) return { text: t("confirm.restart.description") };
  if (canUnlock("restart", check)) {
    if (check?.sshUnlock === false) {
      return {
        text: t("confirm.restart.descriptionOff"),
        line: t("confirm.restart.unlockOnlyLine"),
        warn: true,
      };
    }
    return {
      text: t("confirm.restart.descriptionOff"),
      line: t("confirm.restart.unlockLine"),
    };
  }
  if (check?.sshUnlock === false) {
    return {
      text: t("confirm.restart.descriptionOff"),
      line: t("confirm.restart.lockedLine"),
      warn: true,
    };
  }
  return { text: t("confirm.restart.descriptionOn") };
}

/** The toast once a plain Restart is on its way. */
function restartDoneKey(check?: PowerCheck): string {
  if (check?.fileVault === false) return "done.restartOff";
  if (check?.fileVault !== true) return "done.restart";
  return check.sshUnlock === false ? "done.restartLocked" : "done.restartOn";
}

/**
 * Sends the action and, when it worked, says so. Answers null when it worked,
 * else the failure for the caller to show. `password` goes to the plugin's
 * route once and is kept nowhere.
 */
export async function sendPowerAction(
  app: App,
  host: ActionTarget,
  action: PowerAction,
  options: { password?: string; check?: PowerCheck } = {},
): Promise<ApiFailure | null> {
  const { t } = app;
  const name = host.name;
  try {
    const result = await postAction(app.api, host.id, action, options.password);
    if (action === "sleep") setAsleep(host.id, true);
    else setAsleep(host.id, false);
    const count =
      typeof result.disconnected === "number" ? result.disconnected : 0;
    const key =
      action === "restart" ? restartDoneKey(options.check) : `done.${action}`;
    useToast().success(t(key, { name, count }));
    return null;
  } catch (error) {
    return failureOf(error, t(`failed.${action}`, { name }), { t, name });
  }
}

/**
 * Wake runs right away. Sleep, Restart and Shut Down ask first: a yes or no
 * where the optional sudoers line lets them run without a password, the
 * action dialog otherwise. Restart also opens the dialog when the Mac can
 * offer Restart and Unlock, even if plain Restart is passwordless.
 */
export async function runPowerAction(
  app: App,
  host: ActionTarget,
  action: "wake" | SudoAction,
  options: PowerOptions,
): Promise<boolean> {
  const { t } = app;
  const name = host.name;
  // The shell's toasts. A frame has no Toaster of its own, so toasts from
  // sonner would never show.
  const toast = useToast();
  if (action === "wake") {
    // Only Wake can take long enough to need a word while it runs.
    toast.info(t("pending.wake", { name }));
    const failure = await sendPowerAction(app, host, action);
    if (failure) toast.error(failure.message);
    return !failure;
  }

  let check = options.check;
  if (!check) {
    try {
      check = await getPowerCheck(app.api, host.id);
    } catch (error) {
      toast.error(
        failureOf(error, t(`failed.${action}`, { name }), { t, name }).message,
      );
      return false;
    }
  }

  if (!check.passwordless[action] || canUnlock(action, check)) {
    options.askPassword({ action, check });
    return false;
  }
  const restart = action === "restart" ? restartText(t, check) : null;
  const ok = await options.confirm({
    title: t(`confirm.${action}.title`, { name }),
    description: restart
      ? [restart.text, restart.line].filter(Boolean).join(" ")
      : t(`confirm.${action}.description`),
    confirmLabel: t(`action.${action}`),
    destructive: action !== "sleep",
  });
  if (!ok) return false;
  const failure = await sendPowerAction(app, host, action, { check });
  if (!failure) return true;
  if (failure.code === "password-required") {
    // The sudoers line went away since we asked.
    options.askPassword({ action, check });
  } else {
    toast.error(failure.message);
  }
  return false;
}
