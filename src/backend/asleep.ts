import type {
  PluginConnectPolicyDecision,
  PluginConnectPolicyInput,
  PluginContext,
} from "@termix-ssh/plugin-sdk/backend";
import type { AsleepEntry } from "../shared/mac.js";

const KV_KEY = "asleep";

interface Mark {
  since: string;
  by: string;
}

/**
 * Hosts this plugin put to sleep. While a host is on the list, background
 * connections and status checks to it are refused, because any of them
 * would wake the Mac again. A person opening a session gets through and
 * takes the host off the list: that connect wakes the Mac anyway.
 */
export class AsleepHosts {
  private marks = new Map<number, Mark>();

  constructor(private readonly ctx: PluginContext) {}

  async load(): Promise<void> {
    const saved =
      ((await this.ctx.kv.get(KV_KEY)) as Record<string, Mark> | null) ?? {};
    this.marks.clear();
    for (const [id, mark] of Object.entries(saved)) {
      const hostId = Number(id);
      if (Number.isInteger(hostId) && mark && typeof mark.since === "string") {
        this.marks.set(hostId, mark);
      }
    }
  }

  private async save(): Promise<void> {
    const out: Record<string, Mark> = {};
    for (const [hostId, mark] of this.marks) out[String(hostId)] = mark;
    await this.ctx.kv.set(KV_KEY, out);
  }

  has(hostId: number): boolean {
    return this.marks.has(hostId);
  }

  list(): AsleepEntry[] {
    return [...this.marks].map(([hostId, mark]) => ({
      hostId,
      since: mark.since,
    }));
  }

  async mark(hostId: number, by: string): Promise<void> {
    this.marks.set(hostId, { since: new Date().toISOString(), by });
    await this.save();
  }

  async clear(hostId: number): Promise<boolean> {
    if (!this.marks.delete(hostId)) return false;
    await this.save();
    return true;
  }

  check(input: PluginConnectPolicyInput): PluginConnectPolicyDecision {
    if (!this.marks.has(input.hostId)) return { decision: "allow" };
    // Our own connections: Wake, and the command that puts the Mac to sleep.
    if (input.origin === this.ctx.pluginId) return { decision: "allow" };
    if (input.interactive && input.profile !== "probe") {
      void this.clear(input.hostId).catch(() => {});
      return { decision: "allow" };
    }
    return {
      decision: "deny",
      reason:
        "This Mac was put to sleep from Mac Manager. Wake it, or open a terminal to it, first.",
    };
  }
}
