import type { Router } from "express";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { AsleepHosts } from "./asleep.js";
import { registerRoutes, type ScriptRunner } from "./routes.js";

export async function activate(ctx: PluginContext, runner?: ScriptRunner) {
  const asleep = new AsleepHosts(ctx);
  await asleep.load();
  // probes: true keeps status checks away from a sleeping Mac too; a TCP
  // connect to its SSH port is enough to wake it.
  ctx.hosts.connectPolicy.provide({
    check: (input) => asleep.check(input),
    probes: true,
  });
  registerRoutes(ctx.http.router<Router>(), ctx, asleep, runner);
}

export async function deactivate() {
  // Everything registered through ctx is disposed by core.
}
