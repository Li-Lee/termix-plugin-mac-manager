import { useEffect, useMemo, useState } from "react";
import { Command, Search } from "lucide-react";
import {
  useHosts,
  useToast,
  useTranslation,
  type PluginHostRecord,
  type SettingsComponentProps,
  type TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";
import {
  Button,
  ListRow,
  LoadingState,
  PanelList,
  StatusBadge,
  Switch,
} from "@termix-ssh/plugin-sdk/ui";
import { ENABLE_KEY, PLUGIN_ID, tagsSayMac, type ScanRow } from "../shared/mac";
import { canEditHost, failureOf, scan, setEnabled } from "./api";
import { hostsSaved } from "./hosts-refresh";

interface Row {
  id: number;
  name: string;
  address: string;
  /** The host's own switch. */
  enabled: boolean;
  tagged: boolean;
}

function switchOf(host: PluginHostRecord): boolean {
  return host.pluginSettings?.[PLUGIN_ID]?.[ENABLE_KEY] === true;
}

const isDarwin = (found: ScanRow | undefined) => found?.os === "Darwin";

/**
 * Every SSH host the person can edit, each with its Mac management switch.
 * Find Macs asks each host which system it runs and offers to turn the Macs on.
 */
export function createFindMacs(app: TermixApp) {
  return function FindMacs(_props: SettingsComponentProps) {
    const { t } = useTranslation();
    const toast = useToast();
    const { hosts, loaded } = useHosts();
    const [found, setFound] = useState<Map<number, ScanRow> | null>(null);
    const [scanning, setScanning] = useState(false);
    const [saving, setSaving] = useState<Set<number>>(new Set());
    // What a switch shows until the host list reloads with the saved value.
    const [shown, setShown] = useState<Map<number, boolean>>(new Map());

    useEffect(() => {
      setShown((current) => {
        if (current.size === 0) return current;
        const next = new Map(current);
        for (const host of hosts) {
          const id = Number(host.id);
          if (next.get(id) === switchOf(host)) next.delete(id);
        }
        return next.size === current.size ? current : next;
      });
    }, [hosts]);

    const rows = useMemo<Row[]>(() => {
      const list = hosts
        .filter((host) => host.enableSsh !== false && canEditHost(host))
        .map((host) => {
          const id = Number(host.id);
          return {
            id,
            name: host.name || host.ip,
            address: host.ip,
            enabled: shown.get(id) ?? switchOf(host),
            tagged: tagsSayMac(host.tags),
          };
        });
      list.sort(
        (a, b) =>
          Number(isDarwin(found?.get(b.id))) -
            Number(isDarwin(found?.get(a.id))) || a.name.localeCompare(b.name),
      );
      return list;
    }, [hosts, shown, found]);

    const save = async (ids: number[], on: boolean) => {
      setShown((current) => {
        const next = new Map(current);
        for (const id of ids) next.set(id, on);
        return next;
      });
      setSaving((current) => new Set([...current, ...ids]));
      // Switches go back for hosts that weren't saved; saved ones stay as set.
      const undo = (keep: number[]) =>
        setShown((current) => {
          const saved = new Set(keep);
          const next = new Map(current);
          for (const id of ids) if (!saved.has(id)) next.delete(id);
          return next;
        });
      try {
        const result = await setEnabled(app.api, ids, on);
        const failed = "error" in result;
        // A save can succeed for only some hosts (edit access gone since the
        // list loaded): those it skipped go back too.
        undo(result.changed);
        // Even after a failure, so the ⌘ button shows on the hosts saved.
        if (!failed || result.changed.length > 0) hostsSaved(app);
        if (!failed) {
          const saved = new Set(result.changed);
          const skipped = ids.filter((id) => !saved.has(id));
          if (skipped.length === 1) {
            const row = rows.find((one) => one.id === skipped[0]);
            toast.error(
              t("find.skippedHost", { name: row?.name ?? String(skipped[0]) }),
            );
          } else if (skipped.length > 1) {
            toast.error(t("find.skipped", { count: skipped.length }));
          }
          return result.changed;
        }
        toast.error(failureOf(result.error, t("find.saveFailed")).message);
        return null;
      } catch (error) {
        undo([]);
        toast.error(failureOf(error, t("find.saveFailed")).message);
        return null;
      } finally {
        setSaving((current) => {
          const next = new Set(current);
          for (const id of ids) next.delete(id);
          return next;
        });
      }
    };

    const runScan = async () => {
      setScanning(true);
      try {
        const answers = await scan(
          app.api,
          rows.map((row) => row.id),
        );
        setFound(new Map(answers.map((row) => [row.hostId, row])));
      } catch (error) {
        toast.error(failureOf(error, t("find.failed")).message);
      } finally {
        setScanning(false);
      }
    };

    const macsOff = found
      ? rows.filter(
          (row) => isDarwin(found.get(row.id)) && !row.enabled && !row.tagged,
        )
      : [];

    const turnOnFound = async () => {
      const done = await save(
        macsOff.map((row) => row.id),
        true,
      );
      if (done && done.length > 0) {
        toast.success(t("find.enabled", { count: done.length }));
      }
    };

    if (!loaded) return <LoadingState compact label={t("find.loading")} />;

    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={scanning || rows.length === 0}
            onClick={() => void runScan()}
          >
            <Search className="size-3.5" />
            {t("find.button")}
          </Button>
          {macsOff.length > 0 && !scanning && (
            <Button size="sm" onClick={() => void turnOnFound()}>
              {t("find.enable", { count: macsOff.length })}
            </Button>
          )}
          {found && macsOff.length === 0 && !scanning && (
            <span className="text-xs text-muted-foreground">
              {t("find.none")}
            </span>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{t("find.hint")}</p>
        {scanning && <LoadingState compact label={t("find.scanning")} />}
        <PanelList empty={<p className="p-3 text-xs">{t("find.empty")}</p>}>
          {rows.map((row) => {
            const answer = found?.get(row.id);
            const mac = row.enabled || row.tagged;
            return (
              <ListRow
                key={row.id}
                title={row.name}
                icon={mac ? <Command className="size-3.5" /> : undefined}
                dimmed={Boolean(answer?.os) && !isDarwin(answer)}
                meta={answer?.error ?? answer?.os ?? row.address}
                badges={
                  row.tagged ? (
                    <StatusBadge>{t("find.tagged")}</StatusBadge>
                  ) : undefined
                }
                trailing={
                  <Switch
                    checked={mac}
                    disabled={row.tagged || saving.has(row.id)}
                    onCheckedChange={(on) => void save([row.id], on)}
                    aria-label={row.name}
                  />
                }
              />
            );
          })}
        </PanelList>
      </div>
    );
  };
}
