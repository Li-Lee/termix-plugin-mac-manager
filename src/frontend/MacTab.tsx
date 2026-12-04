import { useCallback, useEffect, useRef, useState } from "react";
import {
  Command,
  Copy,
  Lock,
  Moon,
  Power,
  RotateCw,
  SquareTerminal,
  Sun,
  TriangleAlert,
} from "lucide-react";
import {
  useToast,
  useTranslation,
  type TabProps,
  type TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";
import {
  Button,
  EmptyState,
  InfoGrid,
  LoadingState,
  NoticePanel,
  PanelFrame,
  PanelShell,
  RefreshButton,
  TileFrame,
  TileStack,
} from "@termix-ssh/plugin-sdk/ui";
import {
  formatBytes,
  formatUptime,
  SUDOERS_FILE,
  isSafeUserName,
  sudoersInstallCommand,
  type DiskSmart,
  type MacInfo,
  type PowerAction,
  type PowerCheck,
  type SudoAction,
} from "../shared/mac";
import { runPowerAction } from "./actions";
import { canEditHost, failureOf, getAsleep, getInfo, getUpdates } from "./api";
import { PasswordDialog } from "./PasswordDialog";
import { usePasswordAsk } from "./password-asks";

type View =
  | { kind: "loading" }
  | { kind: "asleep" }
  | { kind: "ready"; info: MacInfo }
  | { kind: "error"; message: string; code: string | null; detail?: string };

interface Updates {
  loading: boolean;
  list?: string[];
  message?: string;
}

const SWITCHES = new Set(["womp", "ttyskeepawake", "tcpkeepalive"]);

function Warning({ text }: { text: string }) {
  return (
    <span className="flex items-center gap-1.5 text-warning">
      <TriangleAlert className="size-3.5 shrink-0" />
      {text}
    </span>
  );
}

export function createMacTab(app: TermixApp) {
  return function MacTab({ host, isVisible }: TabProps) {
    const { t } = useTranslation();
    const toast = useToast();
    const hostId = Number(host?.id);
    const name = host ? host.name || host.ip : "";
    const [view, setView] = useState<View>({ kind: "loading" });
    const [updates, setUpdates] = useState<Updates>({ loading: false });
    const [busy, setBusy] = useState(false);
    const loadedFor = useRef<number | null>(null);
    // Set by the password dialog's own buttons, or by the host menu.
    const [ask, setAsk] = usePasswordAsk(app, hostId, isVisible === true);

    const load = useCallback(async () => {
      if (!host) return;
      setView({ kind: "loading" });
      try {
        // Asking a sleeping Mac anything would wake it, so check first.
        const sleeping = (await getAsleep(app.api)).some(
          (entry) => entry.hostId === hostId,
        );
        if (sleeping) {
          setView({ kind: "asleep" });
          return;
        }
        const { info } = await getInfo(app.api, hostId);
        setView({ kind: "ready", info });
      } catch (error) {
        setView({ kind: "error", ...failureOf(error, "", { t, name }) });
      }
    }, [hostId]);

    useEffect(() => {
      if (isVisible && host && loadedFor.current !== hostId) {
        loadedFor.current = hostId;
        void load();
      }
    }, [isVisible, hostId, load]);

    if (!host) {
      return (
        <PanelFrame>
          <PanelShell
            icon={<Command className="size-4" />}
            title={t("tab.title")}
          >
            <EmptyState icon={Command} title={t("tab.noHost")} />
          </PanelShell>
        </PanelFrame>
      );
    }

    const after = (action: PowerAction) => {
      if (action === "sleep") setView({ kind: "asleep" });
      if (action === "wake") void load();
    };

    // What Mac Info says, so actions and the dialog needn't ask the Mac again.
    const infoCheck: PowerCheck | undefined =
      view.kind === "ready"
        ? {
            passwordless: view.info.sudo,
            fileVault: view.info.fileVault,
            authRestart: view.info.authRestart,
            sshUnlock: view.info.sshUnlock,
          }
        : undefined;

    const act = async (action: "wake" | SudoAction) => {
      setBusy(true);
      const ok = await runPowerAction(app, { id: hostId, name }, action, {
        confirm: app.confirm,
        askPassword: setAsk,
        check: infoCheck,
      });
      setBusy(false);
      if (ok) after(action);
    };

    const checkUpdates = async () => {
      setUpdates({ loading: true });
      try {
        const result = await getUpdates(app.api, hostId);
        setUpdates({
          loading: false,
          list: result.updates,
          message: result.message,
        });
      } catch (error) {
        setUpdates({
          loading: false,
          message: failureOf(error, t("updates.failed"), { t, name }).message,
        });
      }
    };

    const copy = async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast.success(t("setup.copied"));
      } catch {
        toast.error(t("setup.copyFailed"));
      }
    };

    const powerValue = (key: string, value: string) => {
      if (SWITCHES.has(key))
        return value === "1" ? t("power.on") : t("power.off");
      if (value === "0") return t("power.never");
      return /^\d+$/.test(value)
        ? t("power.minutes", { count: Number(value) })
        : value;
    };

    // Warns past the rated life, below the spare threshold and on any error.
    const smartItems = (smart: DiskSmart) => {
      const { percentUsed, spare, spareThreshold, mediaErrors } = smart;
      const wear =
        percentUsed === null
          ? ""
          : t("smart.wearValue", { percent: percentUsed });
      const spareText =
        spare === null ? "" : t("smart.spareValue", { percent: spare });
      return [
        {
          label: t("smart.wear"),
          value:
            percentUsed !== null && percentUsed >= 100 ? (
              <Warning text={wear} />
            ) : (
              wear
            ),
        },
        {
          label: t("smart.spare"),
          value:
            spare !== null &&
            spareThreshold !== null &&
            spare < spareThreshold ? (
              <Warning text={spareText} />
            ) : (
              spareText
            ),
        },
        { label: t("smart.written"), value: formatBytes(smart.bytesWritten) },
        {
          label: t("smart.errors"),
          value:
            mediaErrors === null ? (
              ""
            ) : mediaErrors > 0 ? (
              <Warning text={String(mediaErrors)} />
            ) : (
              t("smart.noErrors")
            ),
        },
        {
          label: t("smart.temperature"),
          value:
            smart.temperatureC === null
              ? ""
              : t("smart.temperatureValue", { degrees: smart.temperatureC }),
        },
      ];
    };

    let body;
    if (view.kind === "loading") {
      body = <LoadingState label={t("tab.loading")} />;
    } else if (view.kind === "asleep") {
      body = (
        <NoticePanel
          icon={Moon}
          title={t("tab.asleep.title", { name })}
          action={
            <Button size="sm" disabled={busy} onClick={() => void act("wake")}>
              <Sun className="size-3.5" />
              {t("action.wake")}
            </Button>
          }
        >
          {t("tab.asleep.body")}
        </NoticePanel>
      );
    } else if (view.kind === "error" && view.code === "sign-in-refused") {
      // Most likely FileVault after a restart. Opening a terminal shows
      // Termix's password prompt, and that password unlocks the Mac.
      body = (
        <NoticePanel
          tone="warning"
          icon={Lock}
          title={t("tab.locked.title", { name })}
          action={
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => app.tabs.connectHost(host)}>
                <SquareTerminal className="size-3.5" />
                {t("tab.locked.openTerminal")}
              </Button>
              <Button size="sm" variant="outline" onClick={() => void load()}>
                {t("tab.retry")}
              </Button>
            </div>
          }
        >
          {t("tab.locked.body")}
        </NoticePanel>
      );
    } else if (view.kind === "error") {
      body = (
        <NoticePanel
          tone="warning"
          title={t("tab.loadFailed")}
          action={
            <Button size="sm" variant="outline" onClick={() => void load()}>
              {t("tab.retry")}
            </Button>
          }
        >
          {view.message}
          {view.detail && (
            <span className="mt-1 block break-all font-mono text-xs text-muted-foreground">
              {view.detail}
            </span>
          )}
        </NoticePanel>
      );
    } else {
      const { info } = view;
      // Sleep, Restart and Shut Down need edit access (the backend checks too).
      const canPower = canEditHost(host);
      const asksPassword =
        canPower &&
        (!info.sudo.sleep || !info.sudo.restart || !info.sudo.shutdown);
      body = (
        <TileStack>
          <TileFrame
            title={info.name || name}
            icon={<Command className="size-4" />}
          >
            {/* TileFrame's body and InfoGrid add no padding of their own. */}
            <InfoGrid
              className="p-3"
              items={[
                { label: t("info.model"), value: info.model },
                { label: t("info.chip"), value: info.chip },
                {
                  label: t("info.memory"),
                  value: formatBytes(info.memoryBytes),
                },
                {
                  label: t("info.macos"),
                  value: info.version
                    ? `${info.version}${info.build ? ` (${info.build})` : ""}`
                    : "",
                },
                {
                  label: t("info.uptime"),
                  value: formatUptime(info.uptimeSeconds),
                },
                {
                  label: t("info.battery"),
                  value: info.battery ?? t("info.noBattery"),
                },
                {
                  label: t("info.disk"),
                  value:
                    info.diskFreeBytes !== null && info.diskTotalBytes !== null
                      ? t("info.diskValue", {
                          free: formatBytes(info.diskFreeBytes),
                          total: formatBytes(info.diskTotalBytes),
                        })
                      : "",
                },
                {
                  label: t("info.diskHealth"),
                  value:
                    info.diskHealth === "failing" ? (
                      <Warning text={t("info.diskFailing")} />
                    ) : info.diskHealth === "verified" ? (
                      t("info.diskVerified")
                    ) : (
                      ""
                    ),
                },
                {
                  label: t("info.fileVault"),
                  value:
                    info.fileVault === null
                      ? ""
                      : t(info.fileVault ? "power.on" : "power.off"),
                },
                { label: t("info.user"), value: info.user, mono: true },
              ]}
            />
          </TileFrame>
          <TileFrame
            title={t("power.title")}
            icon={<Power className="size-4" />}
          >
            <div className="flex flex-col gap-2 p-3">
              {canPower ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void act("sleep")}
                  >
                    <Moon className="size-3.5" />
                    {t("action.sleep")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void act("restart")}
                  >
                    <RotateCw className="size-3.5" />
                    {t("action.restart")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void act("shutdown")}
                  >
                    <Power className="size-3.5" />
                    {t("action.shutdown")}
                  </Button>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t("power.noEdit")}
                </p>
              )}
              {asksPassword && (
                <p className="text-xs text-muted-foreground">
                  {t("power.hint", { user: info.user })}
                </p>
              )}
            </div>
          </TileFrame>
          {asksPassword && isSafeUserName(info.user) && (
            <TileFrame title={t("setup.title")}>
              <details className="p-3 text-xs">
                <summary className="cursor-pointer select-none text-muted-foreground">
                  {t("setup.summary")}
                </summary>
                <div className="mt-2 flex flex-col gap-2">
                  <p>{t("setup.intro", { name, user: info.user })}</p>
                  <pre className="whitespace-pre-wrap break-all border border-border bg-muted/40 p-2 font-mono">
                    {sudoersInstallCommand(info.user)}
                  </pre>
                  <div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void copy(sudoersInstallCommand(info.user))
                      }
                    >
                      <Copy className="size-3.5" />
                      {t("setup.copy")}
                    </Button>
                  </div>
                  <p className="text-muted-foreground">{t("setup.after")}</p>
                  <p className="text-muted-foreground">
                    {t("setup.undo")}{" "}
                    <code className="font-mono">
                      sudo -u root rm {SUDOERS_FILE}
                    </code>
                  </p>
                </div>
              </details>
            </TileFrame>
          )}
          <TileFrame title={t("powerSettings.title")}>
            <InfoGrid
              className="p-3"
              items={Object.entries(info.power).map(([key, value]) => ({
                label: t(`power.${key}`),
                value: powerValue(key, value),
              }))}
            />
          </TileFrame>
          {info.diskSmart && (
            <TileFrame title={t("smart.title")}>
              <InfoGrid className="p-3" items={smartItems(info.diskSmart)} />
            </TileFrame>
          )}
          <TileFrame
            title={t("updates.title")}
            actions={
              <Button
                size="sm"
                variant="outline"
                disabled={updates.loading}
                onClick={() => void checkUpdates()}
              >
                {t("updates.check")}
              </Button>
            }
          >
            <div className="p-3 text-xs">
              {updates.loading ? (
                <LoadingState compact label={t("updates.checking")} />
              ) : updates.list && updates.list.length > 0 ? (
                <ul className="flex flex-col gap-1">
                  {updates.list.map((update) => (
                    <li key={update}>{update}</li>
                  ))}
                </ul>
              ) : updates.list ? (
                <p className="text-muted-foreground">
                  {updates.message || t("updates.none")}
                </p>
              ) : updates.message ? (
                <p className="text-destructive">{updates.message}</p>
              ) : (
                <p className="text-muted-foreground">{t("updates.hint")}</p>
              )}
            </div>
          </TileFrame>
        </TileStack>
      );
    }

    return (
      <PanelFrame>
        <PanelShell
          icon={<Command className="size-4" />}
          title={name}
          actions={
            <RefreshButton
              onClick={() => void load()}
              loading={view.kind === "loading"}
              label={t("tab.refresh")}
            />
          }
        >
          {body}
        </PanelShell>
        <PasswordDialog
          app={app}
          host={{ id: hostId, name }}
          user={view.kind === "ready" ? view.info.user : undefined}
          check={infoCheck}
          ask={ask}
          onClose={() => setAsk(null)}
          onDone={after}
        />
      </PanelFrame>
    );
  };
}
