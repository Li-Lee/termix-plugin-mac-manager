import { useEffect, useId, useState, type FormEvent } from "react";
import { TriangleAlert } from "lucide-react";
import {
  useTranslation,
  type TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  PasswordInput,
} from "@termix-ssh/plugin-sdk/ui";
import type { ActionAsk, PowerAction, PowerCheck } from "../shared/mac";
import {
  canUnlock,
  restartText,
  sendPowerAction,
  type ActionTarget,
} from "./actions";
import type { ApiFailure } from "./api";

/**
 * Asks before Sleep, Restart or Shut Down, with the Mac user's password where
 * sudo needs it. On a Mac with FileVault on, Restart also offers Restart and
 * unlock, which always needs the password. The password lives only in this
 * dialog's state and the one request; it is cleared when the dialog closes or
 * the Mac refuses it.
 */
export function PasswordDialog({
  app,
  host,
  user,
  check: known,
  ask,
  onClose,
  onDone,
}: {
  app: Pick<TermixApp, "api" | "t">;
  host: ActionTarget;
  /** The Mac user, when the tab knows it. */
  user?: string;
  /** What Mac Info says, for an ask that didn't bring its own check. */
  check?: PowerCheck;
  ask: ActionAsk | null;
  onClose: () => void;
  onDone: (action: PowerAction) => void;
}) {
  const { t } = useTranslation();
  const fieldId = useId();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPassword("");
    setError(null);
  }, [ask]);

  const action = ask?.action ?? null;
  const check = ask?.check ?? known;
  const unlock = action !== null && canUnlock(action, check);
  const restart = action === "restart" ? restartText(t, check) : null;
  // Unknown counts as needing it; the route still skips it where it can.
  const passwordless = action !== null && check?.passwordless[action] === true;

  const messageFor = (failure: ApiFailure) => {
    if (failure.code === "wrong-password") return t("password.wrong");
    if (failure.code === "not-sudoer") {
      return t("password.notSudoer", { user: user || t("password.thisUser") });
    }
    return failure.message;
  };

  const run = async (chosen: PowerAction) => {
    if (busy) return;
    setBusy(true);
    const failure = await sendPowerAction(app, host, chosen, {
      password: password || undefined,
      check,
    });
    setBusy(false);
    setPassword("");
    if (failure) {
      setError(messageFor(failure));
    } else {
      onDone(chosen);
      onClose();
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!action) return;
    // Enter runs the plain action, which needs no password where sudo doesn't.
    if (password || passwordless) void run(action);
  };

  const close = () => {
    if (busy) return;
    setPassword("");
    onClose();
  };

  return (
    <Dialog open={action !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent>
        {action && (
          <form className="flex flex-col gap-3" onSubmit={submit}>
            <DialogHeader>
              <DialogTitle>
                {t(`confirm.${action}.title`, { name: host.name })}
              </DialogTitle>
              <DialogDescription>
                {restart ? restart.text : t(`confirm.${action}.description`)}
                {restart?.line && (
                  <span
                    className={`mt-1 flex items-start gap-1.5 ${restart.warn ? "text-warning" : ""}`}
                  >
                    {restart.warn && (
                      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                    )}
                    {restart.line}
                  </span>
                )}
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={fieldId}>
                {user
                  ? t("password.labelUser", { user, name: host.name })
                  : t("password.label", { name: host.name })}
              </Label>
              <PasswordInput
                id={fieldId}
                value={password}
                autoFocus
                autoComplete="off"
                disabled={busy}
                onChange={(event) => setPassword(event.target.value)}
              />
              {error && (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              )}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={close}
              >
                {t("password.cancel")}
              </Button>
              <Button
                type="submit"
                variant={action === "sleep" ? "default" : "destructive"}
                disabled={busy || (!password && !passwordless)}
              >
                {t(`action.${action}`)}
              </Button>
              {unlock && (
                <Button
                  type="button"
                  variant="destructive"
                  title={t("confirm.restart-unlock.hint")}
                  disabled={busy || !password}
                  onClick={() => void run("restart-unlock")}
                >
                  {t("action.restart-unlock")}
                </Button>
              )}
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
