import { EXECUTION_OUTCOMES } from "./core/index.ts";
import type { ExecutionGuidance, Policy } from "./core/index.ts";

export const EXECUTION_GUIDANCE_TYPE = "virtual-models.execution-guidance";
export const DEFAULT_EXECUTION_GUIDANCE = Object.freeze({
  continueCurrent: "Prefer handling clear, bounded work with the currently executing model when a handoff adds little value.",
  routeMainSession: "Prefer the existing native virtual-model routing path when a main-session task should use policy-selected expertise and retain conversation context.",
  delegateThroughPolicy: "Prefer an authorized child for a self-contained deliverable or requested independent review when the benefit justifies handoff overhead.",
  askForClarification: "Ask only when missing scope, permission, cost constraints or deliverable details materially affect how to proceed. Mere uncertainty between acceptable approaches is not enough.",
} satisfies Required<ExecutionGuidance>);
export function executionGuidance(policy: Policy, namespace?: string): Required<ExecutionGuidance> {
  return Object.freeze({ ...DEFAULT_EXECUTION_GUIDANCE, ...policy.config.executionGuidance,
    ...(namespace ? policy.config.namespaces?.[namespace]?.executionGuidance : {}) });
}
export function executionGuidanceText(policy: Policy, namespace?: string): string {
  const criteria = executionGuidance(policy, namespace);
  return [
    `Execution guidance for the parent (scope: ${namespace ?? "root"}; advisory, not a new task). Routed-child availability is ON.`,
    "Interpret these preferences yourself; do not call another selector to choose an execution outcome. User instructions and existing authorization/permissions take precedence. Enabling availability is not blanket delegation authorization.",
    "CONTINUE WITH CURRENT MODEL means the currently executing model handles this task; it does not pin that physical model or suppress native routing on later turns.",
    "ROUTE MAIN SESSION means the existing native main-session routing path, not the root direct/compaction target. A virtual selection such as code/auto has already routed the current request. Do not switch the parent mid-turn or replay the prompt. If a physical-model session needs virtual routing, ask the user to select the appropriate virtual identity for a subsequent request.",
    "DELEGATE THROUGH POLICY means call routing_subagent only for authorized delegation. Choose an explicit policy variant yourself or use namespace/auto for selector choice. A recommendation never starts a child by itself; ordinary subagent calls are not intercepted or redirected.",
    "ASK FOR CLARIFICATION means ask a necessary user question, not automatic abstention or a substitute for doing clear work. When multiple approaches fit, prefer staying unless a child provides a concrete benefit.",
    ...EXECUTION_OUTCOMES.map(key => `${key}: ${criteria[key]}`),
  ].join("\n\n");
}
