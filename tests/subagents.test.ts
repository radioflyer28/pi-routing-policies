import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { registerRoutingSubagent, SUBAGENT_LAUNCH_ENTRY } from "../src/subagents-extension.ts";
import { SUBAGENT_RPC_REQUEST, subagentRpc } from "../src/subagent-rpc.ts";
import { config } from "./fixtures.ts";
import { fixture } from "./sdk-fixture.ts";

function reply(pi: ExtensionAPI, request: any, data: unknown) {
  pi.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, { version: 1, requestId: request.requestId, success: true, data });
}
async function setup(t: Parameters<typeof fixture>[0], options: { changePolicy?: boolean; reject?: boolean; onSpawn?: () => void; cancelAfterRead?: AbortController; revoke?: boolean; noBridge?: boolean; wrongSession?: boolean; malformedLaunch?: boolean; onRevalidate?: () => void } = {}) {
  const base = config();
  const policy = { ...base, models: { ...base.models, "wiki/edit": { ...base.models["wiki/edit"]!, instructions: "Explain only. Do not modify files." } } };
  let reads = 0;
  const requests: any[] = [];
  const f = await fixture(t, { policy, extraTools: ["routing_subagent"], configure(pi) {
    registerRoutingSubagent(pi, () => {
      reads++;
      if (reads === 2) options.onRevalidate?.();
      if (reads === 2 && options.changePolicy) return { ...policy, models: { ...policy.models, "wiki/edit": { ...policy.models["wiki/edit"], instructions: "Changed policy" } } };
      if (reads === 2 && options.cancelAfterRead) options.cancelAfterRead.abort();
      if (reads === 2 && options.revoke) t.mock.method(f.ctx.modelRegistry, "hasConfiguredAuth", () => false);
      return policy;
    });
    if (!options.noBridge) pi.events.on(SUBAGENT_RPC_REQUEST, raw => {
      const request = raw as any;
      requests.push(request);
      if (request.method === "ping") reply(pi, request, { version: 1, capabilities: { asyncSpawn: true }, session: { sessionId: options.wrongSession ? "wrong-session" : f.manager.getSessionId() } });
      else {
        options.onSpawn?.();
        if (options.reject) pi.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, { version: 1, requestId: request.requestId, success: false, error: { code: "execution_failed", message: "sensitive provider payload" } });
        else reply(pi, request, { text: "Async launch", details: options.malformedLaunch ? {} : { asyncId: "child-123" } });
      }
    });
  } });
  await f.session.prompt("/routing-subagents on");
  reads = 0;
  const tool = f.session.getToolDefinition("routing_subagent")!;
  assert(tool, "optional tool registered and activated");
  const ctx = { ...f.ctx, tools: [], executeTool: async () => { throw new Error("No nested tools"); } } as ExtensionToolContext;
  const call = (args: object = {}, signal?: AbortSignal) => tool.execute("launch-test", { selection: "wiki/edit:high", agent: "delegate", task: "Explain the supplied expression", ...args }, signal, undefined, ctx);
  return { ...f, requests, call, reads: () => reads };
}

test("optional launcher is absent from default extension", async t => {
  const f = await fixture(t);
  assert.equal(f.session.getToolDefinition("routing_subagent"), undefined);
});
test("explicit launch revalidates and transfers physical settings and guidance without changing parent", async t => {
  const f = await setup(t);
  const parent = f.session.model;
  const result = await f.call({ worktree: true, timeoutMs: 60000 });
  assert.equal(result.isError, undefined);
  assert.equal((result.details as any).runId, "child-123");
  assert.equal(f.reads(), 2);
  assert.equal(f.classified.length, 0);
  const spawn = f.requests.find(r => r.method === "spawn");
  assert.equal(spawn.params.model, "fixture/large:medium");
  assert.equal(spawn.params.cwd, f.dir);
  assert.equal(spawn.params.worktree, true);
  assert.equal(spawn.params.async, true);
  assert.deepEqual(spawn.params.options, { context: "fresh", timeoutMs: 60000 });
  assert.match(spawn.params.task, /Explain only\. Do not modify files\./);
  assert.match(spawn.params.task, /Explain the supplied expression/);
  assert.equal(f.session.model, parent);
  assert.equal(f.calls.length, 0);
  const receipts = f.manager.getBranch().filter(e => e.type === "custom" && e.customType === SUBAGENT_LAUNCH_ENTRY).map(e => (e as any).data);
  assert.deepEqual(receipts.map(r => r.status), ["dispatching", "accepted"]);
  assert.equal(receipts[1].runId, "child-123");
  assert.equal(receipts[1].requestId, spawn.requestId);
  assert(!JSON.stringify(receipts).includes("Explain only"));
});
test("automatic launch filters selector choices and reports selector usage", async t => {
  const f = await setup(t);
  const result = await f.call({ selection: "virt/auto", allowedChoices: ["wiki/edit:high"] });
  assert.equal(result.isError, undefined);
  assert.equal(f.classified.length, 1);
  assert.deepEqual(Object.keys((f.classified[0] as any).questions.route.criteria), ["wiki/edit:high", "__abstain__"]);
  assert.deepEqual((f.classified[0] as any).state, { task: "Explain the supplied expression" });
  assert.equal(result.usage?.cost.total, 0.002);
  assert.equal(f.requests.filter(r => r.method === "spawn").length, 1);
});
for (const scenario of ["policy", "revocation", "cancel"] as const) test(`pre-dispatch ${scenario} change prevents spawning`, async t => {
  const abort = new AbortController();
  const f = await setup(t, { changePolicy: scenario === "policy", revoke: scenario === "revocation", cancelAfterRead: scenario === "cancel" ? abort : undefined });
  const result = await f.call({}, abort.signal);
  assert.equal(result.isError, true);
  assert.equal((result.details as any).status, "not_launched");
  assert.equal((result.details as any).phase, "revalidation");
  assert.equal(f.requests.filter(r => r.method === "spawn").length, 0);
});
test("no candidates fails closed without spawn or selector inference", async t => {
  const f = await setup(t);
  const result = await f.call({ selection: "virt/auto", allowedChoices: [] });
  assert.equal((result.details as any).code, "NO_CANDIDATES");
  assert.equal(f.classified.length, 0);
  assert.equal(f.requests.filter(r => r.method === "spawn").length, 0);
});
test("launcher rejection remains correlated, sanitized and never retried", async t => {
  const f = await setup(t, { reject: true });
  const result = await f.call();
  assert.equal(result.isError, true);
  const details = result.details as any;
  assert.equal(details.status, "launch_uncertain");
  assert.equal(details.code, "execution_failed");
  assert.equal(details.statusTarget, `rpc-spawn-${f.requests[1].requestId}`);
  assert.equal(f.requests.filter(r => r.method === "spawn").length, 1);
  assert(!JSON.stringify(result).includes("sensitive provider"));
});
test("cancellation after dispatch reports uncertainty, not a stopped child", async t => {
  const abort = new AbortController();
  const f = await setup(t, { onSpawn: () => abort.abort() });
  const result = await f.call({}, abort.signal);
  assert.equal((result.details as any).status, "launch_uncertain");
  assert.equal(f.requests.filter(r => r.method === "spawn").length, 1);
});
test("already cancelled invocation does no RPC or policy reads", async t => {
  const f = await setup(t);
  const result = await f.call({}, AbortSignal.abort());
  assert.equal((result.details as any).status, "not_launched");
  assert.equal(f.requests.length, 0);
  assert.equal(f.reads(), 0);
});

test("wrong launcher session fails before policy reads or inference", async t => {
  const f = await setup(t, { wrongSession: true });
  const result = await f.call({ selection: "virt/auto" });
  assert.equal((result.details as any).status, "not_launched");
  assert.equal((result.details as any).code, "unavailable_context");
  assert.equal(f.reads(), 0);
  assert.equal(f.classified.length, 0);
  assert.equal(f.requests.length, 1);
});
test("absent bridge cancellation prevents inference and dispatch", async t => {
  const f = await setup(t, { noBridge: true });
  const abort = new AbortController();
  const pending = f.call({ selection: "virt/auto" }, abort.signal);
  abort.abort();
  assert.equal(((await pending).details as any).status, "not_launched");
  assert.equal(f.reads(), 0);
  assert.equal(f.classified.length, 0);
});
test("malformed launch acknowledgement remains uncertain with a recovery alias", async t => {
  const f = await setup(t, { malformedLaunch: true });
  const result = await f.call();
  assert.equal((result.details as any).status, "launch_uncertain");
  assert.equal((result.details as any).code, "invalid_launch_reply");
  assert.match((result.details as any).statusTarget, /^rpc-spawn-/);
  assert.equal(f.requests.filter(r => r.method === "spawn").length, 1);
});
test("session change during revalidation does not spawn or append into the new session", async t => {
  const f = await setup(t, { onRevalidate: () => { t.mock.method(f.manager, "getSessionId", () => "new-session"); } });
  const result = await f.call();
  assert.equal((result.details as any).code, "STALE_DECISION");
  assert.equal(f.requests.filter(r => r.method === "spawn").length, 0);
  assert.equal(f.manager.getBranch().filter(e => e.type === "custom" && e.customType === SUBAGENT_LAUNCH_ENTRY).length, 0);
});
test("impossible child capacity fails before dispatch", async t => {
  const f = await setup(t);
  const result = await f.call({ capacity: { mode: "require-estimated-fit", inputTokens: 200000, outputReserveTokens: 100, estimateSource: "caller" } });
  assert.equal((result.details as any).code, "INELIGIBLE");
  assert.equal(f.requests.filter(r => r.method === "spawn").length, 0);
});

function bus() {
  const listeners = new Map<string, (data: unknown) => void>();
  const sent: unknown[] = [];
  const events = { on: (name: string, fn: (data: unknown) => void) => { listeners.set(name, fn); return () => { listeners.delete(name); }; }, emit: (_name: string, data: unknown) => { sent.push(data); } } as ExtensionAPI["events"];
  return { events, listeners, sent };
}
test("RPC timeout releases listener and sends only once", async () => {
  const b = bus();
  await assert.rejects(subagentRpc(b.events, "spawn", {}, undefined, "req", 5), /reply_timeout/);
  assert.equal(b.sent.length, 1);
  assert.equal(b.listeners.size, 0);
});
test("RPC ignores unrelated identity and rejects malformed correlated replies", async () => {
  const b = bus();
  const pending = subagentRpc(b.events, "ping", {}, undefined, "req");
  b.listeners.get("subagents:rpc:v1:reply:req")!({ version: 1, requestId: "other", success: true });
  assert.equal(b.listeners.size, 1);
  b.listeners.get("subagents:rpc:v1:reply:req")!({ version: 2, requestId: "req", success: true });
  await assert.rejects(pending, /invalid_reply/);
  assert.equal(b.listeners.size, 0);
});
