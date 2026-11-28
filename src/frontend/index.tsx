import { Command } from "lucide-react";
import type {
  PluginHostRecord,
  ShellApi,
  TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";
import { PLUGIN_ID, TAB_ID, type SudoAction } from "../shared/mac";
import { runPowerAction } from "./actions";
import { canEditHost, isMac } from "./api";
import { bindAsleepStore, useIsAsleep } from "./asleep-store";
import { createFindMacs } from "./FindMacs";
import { bindHostsRefresh } from "./hosts-refresh";
import { createMacTab } from "./MacTab";
import {
  askPasswordInTab,
  bindPasswordAsks,
  openMacTab,
} from "./password-asks";

export function activate(app: TermixApp) {
  app.onDispose(bindAsleepStore(app));
  app.onDispose(bindPasswordAsks(app));
  app.onDispose(bindHostsRefresh(app));

  const target = (host: PluginHostRecord) => ({
    id: Number(host.id),
    name: host.name || host.ip,
  });
  const power =
    (action: "wake" | SudoAction) =>
    (host: PluginHostRecord, shell: ShellApi) => {
      void runPowerAction(app, target(host), action, {
        confirm: app.confirm,
        askPassword: (ask) => askPasswordInTab(shell, host, ask),
      });
    };

  // The shell keeps each answer until the host itself changes, so the menu
  // depends only on the host. Whether a Mac sleeps shows as a badge instead.
  app.registerHostAction({
    id: PLUGIN_ID,
    titleKey: "action.title",
    icon: Command,
    kind: "open",
    order: 80,
    when: (host) => isMac(host),
    // Sleep, Restart and Shut Down need edit access. Someone a host is shared
    // with to connect gets Wake and Mac Info only.
    items: (host) => {
      const edit = canEditHost(host);
      return [
        ...(edit
          ? [{ id: "sleep", label: app.t("action.sleep"), run: power("sleep") }]
          : []),
        { id: "wake", label: app.t("action.wake"), run: power("wake") },
        ...(edit
          ? [
              {
                id: "restart",
                label: app.t("action.restart"),
                run: power("restart"),
              },
              {
                id: "shutdown",
                label: app.t("action.shutdown"),
                run: power("shutdown"),
              },
            ]
          : []),
        {
          id: "info",
          label: app.t("action.info"),
          run: (host: PluginHostRecord, shell: ShellApi) =>
            openMacTab(shell, host),
        },
      ];
    },
  });

  app.registerHostBadge({
    id: "asleep",
    when: (host) => isMac(host),
    useValue: (host) => {
      const asleep = useIsAsleep(Number(host.id));
      return asleep
        ? {
            shape: "badge",
            label: app.t("badge.asleep"),
            tooltip: app.t("badge.tooltip"),
            tone: "muted",
            icon: "Moon",
          }
        : null;
    },
  });

  app.registerTab(TAB_ID, createMacTab(app), {
    icon: Command,
    titleKey: "tab.title",
  });

  app.registerSettingsComponent("find-macs", createFindMacs(app));
}
