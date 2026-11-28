import type {
  PluginHostRecord,
  TermixApp,
  TranslateFn,
} from "@termix-ssh/plugin-sdk/frontend";
import {
  ENABLE_KEY,
  MAX_HOST_IDS,
  PLUGIN_ID,
  isMacHost,
  type AsleepEntry,
  type MacInfo,
  type PowerAction,
  type PowerCheck,
  type ScanRow,
} from "../shared/mac";

type Api = TermixApp["api"];

export function isMac(host: PluginHostRecord | null | undefined): boolean {
  if (!host || host.enableSsh === false) return false;
  return isMacHost(host.pluginSettings?.[PLUGIN_ID]?.[ENABLE_KEY], host.tags);
}

/**
 * Whether the person may Sleep, Restart and Shut Down this host. UI only: the
 * backend checks edit access again.
 */
export function canEditHost(host: PluginHostRecord): boolean {
  return (
    !host.isShared ||
    host.permissionLevel === "edit" ||
    host.permissionLevel === "manage"
  );
}

export interface ApiFailure {
  code: string | null;
  message: string;
  /** What the route said, when `message` is the plugin's own text. */
  detail?: string;
}

/** Failures the plugin explains in its own words, with the host's name. */
const EXPLAINED = new Set([
  "unreachable",
  "timeout",
  "not-mac",
  "not-enabled",
  "no-edit-access",
  "sign-in-refused",
  "not-found",
]);

/**
 * The route's code and a message to show. With `host`, known codes get the
 * plugin's own text and the route's words move to `detail`. A failed command
 * adds its output to `fallback`. Anything else shows the route's message, or
 * `fallback` when there is none (a network error).
 */
export function failureOf(
  error: unknown,
  fallback: string,
  host?: { t: TranslateFn; name: string },
): ApiFailure {
  const data = (error as { response?: { data?: unknown } })?.response?.data as
    { code?: unknown; error?: unknown } | undefined;
  const code = typeof data?.code === "string" ? data.code : null;
  const said = typeof data?.error === "string" ? data.error.trim() : "";
  if (host && code && EXPLAINED.has(code)) {
    const message = host.t(`error.${code}`, { name: host.name });
    return { code, message, ...(said ? { detail: said } : {}) };
  }
  if (code === "failed" && said) {
    return { code, message: [fallback, said].filter(Boolean).join(" ") };
  }
  return { code, message: said || fallback };
}

export async function getAsleep(api: Api): Promise<AsleepEntry[]> {
  const { data } = await api.get<{ asleep: AsleepEntry[] }>("/asleep");
  return Array.isArray(data?.asleep) ? data.asleep : [];
}

export async function getInfo(
  api: Api,
  hostId: number,
): Promise<{ info: MacInfo; asleep: boolean }> {
  const { data } = await api.get<{ info: MacInfo; asleep: boolean }>(
    `/hosts/${hostId}/info`,
  );
  return data;
}

export async function getUpdates(
  api: Api,
  hostId: number,
): Promise<{ updates: string[]; message: string }> {
  const { data } = await api.get<{ updates: string[]; message: string }>(
    `/hosts/${hostId}/updates`,
  );
  return data;
}

/** Which actions run without a password, and whether FileVault is on. */
export async function getPowerCheck(
  api: Api,
  hostId: number,
): Promise<PowerCheck> {
  const { data } = await api.get<PowerCheck>(`/hosts/${hostId}/sudo`);
  return data;
}

/** `password` is the Mac user's, for sudo. It is sent once and kept nowhere. */
export async function postAction(
  api: Api,
  hostId: number,
  action: PowerAction,
  password?: string,
): Promise<{ ok: boolean; disconnected?: number | null }> {
  const { data } = await api.post<{
    ok: boolean;
    disconnected?: number | null;
  }>(`/hosts/${hostId}/${action}`, password ? { password } : {});
  return data;
}

/** `ids` in groups the routes take (MAX_HOST_IDS each). */
function batches(ids: number[]): number[][] {
  const groups: number[][] = [];
  for (let at = 0; at < ids.length; at += MAX_HOST_IDS) {
    groups.push(ids.slice(at, at + MAX_HOST_IDS));
  }
  return groups;
}

/** Asks each of `hostIds` which system it runs. */
export async function scan(api: Api, hostIds: number[]): Promise<ScanRow[]> {
  const rows: ScanRow[] = [];
  for (const batch of batches(hostIds)) {
    const { data } = await api.post<{ rows: ScanRow[] }>("/scan", {
      hostIds: batch,
    });
    if (Array.isArray(data?.rows)) rows.push(...data.rows);
  }
  return rows;
}

/**
 * Turns Mac management on or off: the hosts it changed, and the error that
 * stopped it, if any. Batches saved before a failure stay saved and are in
 * `changed`; the failed batch and the ones after it aren't.
 */
export async function setEnabled(
  api: Api,
  hostIds: number[],
  enabled: boolean,
): Promise<{ changed: number[]; error?: unknown }> {
  const changed: number[] = [];
  for (const batch of batches(hostIds)) {
    try {
      const { data } = await api.post<{ hostIds: number[] }>("/enable", {
        hostIds: batch,
        enabled,
      });
      if (Array.isArray(data?.hostIds)) changed.push(...data.hostIds);
    } catch (error) {
      return { changed, error };
    }
  }
  return { changed };
}
