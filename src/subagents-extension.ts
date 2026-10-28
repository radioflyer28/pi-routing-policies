import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { defineTool, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createRouter, parsePolicy, RoutingError } from "./core/index.ts";
import type { Assignment, Policy } from "./core/index.ts";
import { loadConfig } from "./extension.ts";
import { nativeEntries, piInventory } from "./pi-adapter.ts";
import { createSelector } from "./selectors.ts";
import { object, subagentRpc, SubagentRpcError } from "./subagent-rpc.ts";

import { EXECUTION_GUIDANCE_TYPE, executionGuidance, executionGuidanceText } from "./execution-guidance.ts";

export const SUBAGENT_LAUNCH_ENTRY = "virtual-models.subagent-launch";
/** Optional integration; deliberately not registered by the default package extension. */
export function registerRoutingSubagent(pi: ExtensionAPI, readPolicy: () => unknown): void {
  let enabled = false;
  let guidanceNamespace: string | undefined;
  let generation = 0;
  const active = new Set<AbortController>();
  const dispatchedControllers = new Set<AbortController>();
  const expose = () => {
    pi.registerTool({ ...tool, exposure: enabled ? "direct" : "hidden" });
    if (!enabled) pi.setActiveTools(pi.getActiveTools().filter(name => name !== "routing_subagent"));
  };
  const reset = () => {
    enabled = false; guidanceNamespace = undefined; generation++;
    for (const controller of active) controller.abort();
    active.clear(); dispatchedControllers.clear(); expose();
  };
  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);
  const scope = (policy: Policy, model: { api: string; provider: string; id: string } | undefined) => {
    if (guidanceNamespace) {
      if (!Object.keys(policy.config.models).some(role => role.startsWith(`${guidanceNamespace}/`))) throw new RoutingError("INVALID_CONFIG", "Selected guidance namespace no longer exists");
      return guidanceNamespace;
    }
    const selected = model?.api === "pi-virtual" ? nativeEntries(policy.config).find(e => e.provider === model.provider && e.id === model.id)?.selection : undefined;
    if (!selected) return undefined;
    const identity = selected.split(":")[0]!;
    return Object.hasOwn(policy.automatic, identity) ? policy.automatic[identity]!.namespace : identity.split("/")[0];
  };
  pi.registerCommand("routing-subagents", {
    description: "Enable/disable routed-child availability: on [namespace], off, status. Session-local; starts off. Does not authorize delegation or stop launched children.",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const action = parts[0] ?? "status";
      if (!["on", "off", "status"].includes(action) || parts.length > (action === "on" ? 2 : 1)) throw new RoutingError("INVALID_SELECTION", "Use /routing-subagents on [namespace], off, or status");
      let policy: Policy | undefined;
      if (action === "on") {
        policy = parsePolicy(readPolicy());
        const namespace = parts[1];
        if (namespace && !Object.keys(policy.config.models).some(role => role.startsWith(`${namespace}/`))) throw new RoutingError("INVALID_SELECTION", "Unknown guidance namespace");
        guidanceNamespace = namespace;
      }
      if (action !== "status") {
        enabled = action === "on"; generation++;
        if (!enabled) guidanceNamespace = undefined;
        // Revocation stops only work that has not dispatched. Detached children are launcher-owned.
        for (const controller of active) if (!dispatchedControllers.has(controller)) controller.abort();
        expose();
      }
      if (enabled) policy ??= parsePolicy(readPolicy());
      const namespace = policy ? scope(policy, ctx.model) : undefined;
      const report = { enabled, guidanceScope: enabled ? namespace ?? "root" : null,
        scopeMode: guidanceNamespace ? "explicit" : "current-virtual-or-root",
        ...(policy ? { criteria: executionGuidance(policy, namespace) } : {}),
        note: "Session-local; restart/reload/session change resets to off. Availability is not delegation authorization. Ordinary subagent calls and native routing are unchanged; already-launched children are not stopped." };
      pi.appendEntry("virtual-models.subagent-control", report);
      if (ctx.hasUI) ctx.ui.notify(JSON.stringify(report, null, 2), "info");
    },
  });
  pi.on("context", (event, ctx) => {
    const messages = event.messages.filter(m => m.role !== "custom" || m.customType !== EXECUTION_GUIDANCE_TYPE);
    if (enabled) {
      const policy = parsePolicy(readPolicy());
      messages.push({ role: "custom", customType: EXECUTION_GUIDANCE_TYPE, content: executionGuidanceText(policy, scope(policy, ctx.model)), display: false, timestamp: Date.now() });
    }
    return enabled || messages.length !== event.messages.length ? { messages } : undefined;
  });
  const tool = defineTool({
    name: "routing_subagent",
    label: "Policy-routed subagent",
    exposure: "hidden",
    description: "Explicitly delegate one task through pi-subagents using a routing policy. Use only when the user or applicable instructions authorize delegation; complexity alone is not authorization. Does not change the parent model. Selects and revalidates a physical assignment, then requests one async native Pi child. Use a native Pi agent, not an external CLI agent. Launcher permissions, isolation and limits still apply. On launch uncertainty inspect the returned statusTarget with subagent status; never blindly retry. Cancellation after dispatch does not stop the detached child. Completion arrives through pi-subagents.",
    executionMode: "sequential",
    parameters: Type.Object({
      selection: Type.String({ minLength: 1, maxLength: 128 }),
      agent: Type.String({ minLength: 1, maxLength: 128 }),
      task: Type.String({ minLength: 1, maxLength: 6000 }),
      allowedChoices: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 192 })),
      worktree: Type.Optional(Type.Boolean()),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 1800000 })),
      capacity: Type.Optional(Type.Object({
        mode: Type.Union([Type.Literal("require-estimated-fit"), Type.Literal("allow-compaction")]),
        inputTokens: Type.Union([Type.Integer({ minimum: 0, maximum: 1000000000 }), Type.Null()]),
        outputReserveTokens: Type.Integer({ minimum: 0, maximum: 1000000000 }),
        estimateSource: Type.Literal("caller"),
      }, { additionalProperties: false })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _update, ctx) {
      const invocationGeneration = generation;
      const controller = new AbortController();
      active.add(controller);
      const cancel = () => controller.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      const session = ctx.sessionManager.getSessionId();
      const anchor = ctx.sessionManager.getLeafId();
      const current = () => session === ctx.sessionManager.getSessionId() && (!anchor || ctx.sessionManager.getBranch().some(e => e.id === anchor));
      const check = () => {
        if (!enabled || generation !== invocationGeneration) throw new RoutingError("INVALID_STATE", "Routed-child availability is off or changed; user must enable it with /routing-subagents on");
        if (controller.signal.aborted) throw new RoutingError("ABORTED", "Launch cancelled");
        if (!current()) throw new RoutingError("STALE_DECISION", "Session or branch changed before launch");
      };
      const requestId = randomUUID();
      const statusTarget = `rpc-spawn-${requestId}`;
      let phase = "availability";
      let dispatched = false;
      let assignment: Assignment | undefined;
      let usage: Usage | undefined;
      const record = (status: string, extra: Record<string, unknown> = {}) => {
        if (current()) pi.appendEntry(SUBAGENT_LAUNCH_ENTRY, {
          version: 1, requestId, statusTarget, status, phase,
          ...(assignment ? { decisionId: assignment.decisionId, policyRevision: assignment.policyRevision,
            selection: assignment.selection, choice: assignment.choice, target: assignment.target } : {}), ...extra,
        });
      };
      try {
        check();
        if (!args.task.trim() || !args.agent.trim()) throw new RoutingError("INVALID_STATE", "Task and agent must not be blank");
        const ping = object(await subagentRpc(pi.events, "ping", {}, controller.signal));
        check();
        if (ping?.version !== 1 || object(ping.capabilities)?.asyncSpawn !== true || object(ping.session)?.sessionId !== session) {
          throw new SubagentRpcError("unavailable_context");
        }
        phase = "routing";
        const capture = (receipt: unknown) => { if (current()) pi.appendEntry("virtual-models.subagent-routing", { requestId, receipt }); };
        const router = createRouter(readPolicy(), piInventory(ctx), { onReceipt: capture });
        const selector = createSelector(ctx.modelRegistry, router.policy.automatic[args.selection.split(":")[0]!]?.selector, metadata => {
          if (metadata.usage) usage = metadata.usage as Usage;
        });
        const limits = { allowedChoices: args.allowedChoices, requiredInputs: ["text" as const], capacity: args.capacity };
        const selected = await router.select(args.selection, { task: args.task }, selector, limits, controller.signal);
        assignment = selected.assignment;
        check();
        phase = "revalidation";
        // Reread disk policy, then recheck inventory and constraints. Never launch a stale selection.
        assignment = await createRouter(readPolicy(), piInventory(ctx), { onReceipt: capture }).revalidate(assignment, limits, controller.signal);
        check();
        const task = [
          "Policy routing supplies soft role guidance, not tool permissions or authorization for additional work.",
          `Routing decision: ${assignment.decisionId}; policy: ${assignment.policyRevision}; choice: ${assignment.choice}.`,
          ...(assignment.instructions ? ["Role guidance:", assignment.instructions] : []),
          "Assigned task:", args.task,
        ].join("\n\n");
        phase = "launch";
        // Persist the correlation BEFORE sending. No raw task, guidance or provider errors in this receipt.
        record("dispatching");
        check();
        dispatched = true;
        dispatchedControllers.add(controller);
        const data = object(await subagentRpc(pi.events, "spawn", {
          agent: args.agent, task, model: `${assignment.target.provider}/${assignment.target.model}:${assignment.target.thinking}`,
          cwd: ctx.cwd, async: true, options: { context: "fresh", ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }) },
          ...(args.worktree === undefined ? {} : { worktree: args.worktree }),
        }, controller.signal, requestId, 30_000));
        const runId = object(data?.details)?.asyncId;
        if (data?.isError === true || typeof runId !== "string" || !runId || runId.length > 128) throw new SubagentRpcError("invalid_launch_reply");
        record("accepted", { runId });
        const details = { status: "accepted", requestId, statusTarget, runId, assignment,
          note: "Launch accepted, not child completion. Model/thinking are requested settings; inspect pi-subagents runtime evidence for effective settings. Manage this run with subagent status/stop. Do not relaunch." };
        return { content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details, ...(usage ? { usage } : {}) };
      } catch (error) {
        const code = error instanceof RoutingError || error instanceof SubagentRpcError ? error.code : "INTEGRATION_ERROR";
        // Even an executor error may follow a side effect. Conservatively reconcile every dispatched failure.
        const status = dispatched ? "launch_uncertain" : "not_launched";
        record(status, { code });
        const details = { status, phase, code, requestId, ...(dispatched ? { statusTarget } : {}),
          ...(assignment ? { decisionId: assignment.decisionId } : {}),
          note: dispatched ? "A child may be running. Use subagent status with statusTarget; missing evidence does not prove no launch. No automatic retry or stop was performed." : "No spawn request was sent. Check routing or pi-subagents availability before trying again." };
        return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details, ...(usage ? { usage } : {}) };
      } finally {
        signal?.removeEventListener("abort", cancel);
        active.delete(controller);
        dispatchedControllers.delete(controller);
      }
    },
  });
  pi.registerTool(tool);
}
export default function routingSubagents(pi: ExtensionAPI): void {
  const file = process.env.PI_VIRTUAL_MODELS_CONFIG ? resolve(process.env.PI_VIRTUAL_MODELS_CONFIG) : join(getAgentDir(), "virtual-models.json");
  registerRoutingSubagent(pi, () => loadConfig(file));
}
