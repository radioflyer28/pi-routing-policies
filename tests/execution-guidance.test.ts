import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionCommandContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createRouter, parsePolicy } from "../src/core/index.ts";
import { executionGuidance, EXECUTION_GUIDANCE_TYPE } from "../src/execution-guidance.ts";
import { registerRoutingSubagent } from "../src/subagents-extension.ts";
import { SUBAGENT_RPC_REQUEST } from "../src/subagent-rpc.ts";
import { available, config } from "./fixtures.ts";
import { fixture } from "./sdk-fixture.ts";

const policy = () => ({ ...config(), executionGuidance: { continueCurrent: "ROOT_STAY", askForClarification: "ROOT_CLARIFY" }, namespaces: { wiki: { executionGuidance: { askForClarification: "WIKI_CLARIFY" } } } });
type F = Awaited<ReturnType<typeof fixture>>;
const command = (f: F, args: string) => f.loader.getExtensions().extensions.flatMap(e => [...e.commands.entries()]).find(([name]) => name === "routing-subagents")![1].handler(args, { ...f.ctx, waitForIdle: async () => {} } as ExtensionCommandContext);
const report = (f: F): any => { const e = f.manager.getBranch().findLast(e => e.type === "custom" && e.customType === "virtual-models.subagent-control"); assert(e?.type === "custom"); return e.data; };
const contexts = (f: F) => JSON.stringify(f.executionContexts.at(-1));
async function setup(t: Parameters<typeof fixture>[0], selection = "wiki/auto/high") {
  return fixture(t, { policy: policy(), selection, extraTools: ["routing_subagent"], configure: pi => registerRoutingSubagent(pi, policy) });
}

test("execution guidance merges per outcome without affecting selector input", async () => {
  const p = parsePolicy(policy());
  assert.equal(executionGuidance(p).continueCurrent, "ROOT_STAY");
  assert.equal(executionGuidance(p).askForClarification, "ROOT_CLARIFY");
  assert.equal(executionGuidance(p, "wiki").askForClarification, "WIKI_CLARIFY");
  assert.equal(executionGuidance(p, "wiki").continueCurrent, "ROOT_STAY");
  assert(executionGuidance(p, "wiki").delegateThroughPolicy.includes("authorized"));
  const decision = await createRouter(p.config, available).prepare("wiki/auto", { task: "explain" });
  assert(!JSON.stringify(decision).includes("ROOT_STAY"));
  assert.notEqual(p.revision, parsePolicy({ ...policy(), executionGuidance: { continueCurrent: "different" } }).revision);
});
for (const key of ["stay", "routeInPlace", "spawnRoutedChild", "clarify"]) test(`reject replaced unreleased outcome ${key}`, () => {
  assert.throws(() => parsePolicy({ ...config(), executionGuidance: { [key]: "Old criterion" } }));
  assert.throws(() => parsePolicy({ ...config(), namespaces: { wiki: { executionGuidance: { [key]: "Old criterion" } } } }));
});
for (const bad of [{ launch: "yes" }, { continueCurrent: "" }, { askForClarification: true }, { routeMainSession: "x".repeat(2049) }, { delegateThroughPolicy: "\u001b[31m" }, null]) test(`reject malformed guidance ${JSON.stringify(bad).slice(0, 50)}`, () => {
  assert.throws(() => parsePolicy({ ...config(), executionGuidance: bad }));
  assert.throws(() => parsePolicy({ ...config(), namespaces: { wiki: { executionGuidance: bad } } }));
});

test("optional tool starts hidden; user commands expose and hide only that tool", async t => {
  const f = await setup(t);
  const initial = f.session.getActiveToolNames();
  assert(!initial.includes("routing_subagent"));
  assert.equal(f.api.getAllTools().find(t => t.name === "routing_subagent")?.exposure, "hidden");
  await command(f, "status");
  assert.equal(report(f).enabled, false);
  await command(f, "on");
  assert(f.session.getActiveToolNames().includes("routing_subagent"));
  assert.equal(report(f).guidanceScope, "wiki");
  assert.equal(report(f).criteria.askForClarification, "WIKI_CLARIFY");
  const tool = f.session.getToolDefinition("routing_subagent")!;
  await command(f, "off");
  assert.deepEqual(f.session.getActiveToolNames(), initial);
  assert.equal(f.api.getAllTools().find(t => t.name === "routing_subagent")?.exposure, "hidden");
  let rpcCalls = 0;
  f.api.events.on(SUBAGENT_RPC_REQUEST, () => { rpcCalls++; });
  const result = await tool.execute("stale", { selection: "wiki/edit:high", agent: "delegate", task: "test" }, undefined, undefined, { ...f.ctx, tools: [], executeTool: async () => { throw new Error("no"); } } as ExtensionToolContext);
  assert.equal(result.isError, true);
  assert.equal((result.details as any).status, "not_launched");
  assert.equal((result.details as any).code, "INVALID_STATE");
  assert.equal(rpcCalls, 0);
  assert.equal(f.classified.length + f.calls.length, 0);
});
test("enabled guidance is request-local, namespace-scoped and absent from selector/history", async t => {
  const f = await setup(t);
  await f.session.prompt("Off task");
  assert(!contexts(f).includes("ROOT_STAY"));
  await command(f, "on");
  await f.session.prompt("First task");
  await f.session.prompt("Second task");
  assert.equal(contexts(f).match(/ROOT_STAY/g)?.length, 1);
  assert(contexts(f).includes("WIKI_CLARIFY"));
  assert(contexts(f).includes("Do not switch the parent mid-turn"));
  assert(!JSON.stringify(f.classified).includes("ROOT_STAY"));
  assert(!JSON.stringify(f.session.messages).includes(EXECUTION_GUIDANCE_TYPE));
  assert.equal(f.classified.length, 3, "one native selection per user turn; no execution-outcome selector");
  await command(f, "off");
  await f.session.prompt("Off again");
  assert(!contexts(f).includes("ROOT_STAY"));
});
test("physical parents use root guidance or an explicit scope without changing their model", async t => {
  const f = await setup(t, "fixture/large");
  const parent = f.session.model;
  await command(f, "on");
  await f.session.prompt("Root task");
  assert(contexts(f).includes("ROOT_CLARIFY"));
  assert(!contexts(f).includes("WIKI_CLARIFY"));
  await command(f, "on wiki");
  await f.session.prompt("Scoped task");
  assert(contexts(f).includes("WIKI_CLARIFY"));
  assert.equal(f.session.model, parent);
  assert.equal(f.classified.length, 0);
  await assert.rejects(command(f, "on missing"), /Unknown guidance namespace/);
  await assert.rejects(command(f, "off wiki"), /Use \/routing-subagents/);
});
test("off during availability check cancels before routing and does not dispatch", async t => {
  const f = await setup(t);
  await command(f, "on");
  const tool = f.session.getToolDefinition("routing_subagent")!;
  const methods: string[] = [];
  f.api.events.on(SUBAGENT_RPC_REQUEST, raw => { methods.push((raw as any).method); void command(f, "off"); });
  const result = await tool.execute("cancel", { selection: "wiki/auto", agent: "delegate", task: "test" }, undefined, undefined, { ...f.ctx, tools: [], executeTool: async () => { throw new Error("no"); } } as ExtensionToolContext);
  assert.equal((result.details as any).status, "not_launched");
  assert.deepEqual(methods, ["ping"]);
  assert.equal(f.classified.length, 0);
});


test("reload resets availability and removes guidance", async t => {
  const f = await setup(t);
  await command(f, "on wiki");
  await f.session.reload();
  assert(!f.session.getActiveToolNames().includes("routing_subagent"));
  // Use the refreshed host command path, not f.ctx captured before reload.
  await f.session.prompt("/routing-subagents status");
  assert.equal(report(f).enabled, false);
  await f.session.prompt("After reload");
  assert(!contexts(f).includes("ROOT_STAY"));
});
test("automatic guidance scope follows virtual model changes without changing routing", async t => {
  const f = await setup(t);
  await command(f, "on");
  await f.session.prompt("Wiki task");
  assert(contexts(f).includes("WIKI_CLARIFY"));
  await f.session.prompt("/vmodel code/review:high");
  await f.session.prompt("Code task");
  assert(!contexts(f).includes("WIKI_CLARIFY"));
  assert(contexts(f).includes("ROOT_CLARIFY"));
  assert.equal(f.classified.length, 1, "explicit role still bypasses selector");
});
test("off after spawn dispatch preserves acknowledgement and never issues stop", async t => {
  const f = await setup(t);
  await command(f, "on");
  const tool = f.session.getToolDefinition("routing_subagent")!;
  const methods: string[] = [];
  f.api.events.on(SUBAGENT_RPC_REQUEST, async raw => {
    const request = raw as any;
    methods.push(request.method);
    if (request.method === "spawn") await command(f, "off");
    f.api.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, { version: 1, requestId: request.requestId, success: true,
      data: request.method === "ping" ? { version: 1, capabilities: { asyncSpawn: true }, session: { sessionId: f.manager.getSessionId() } } : { details: { asyncId: "already-dispatched" } } });
  });
  const result = await tool.execute("dispatch", { selection: "wiki/edit:high", agent: "delegate", task: "test" }, undefined, undefined, { ...f.ctx, tools: [], executeTool: async () => { throw new Error("no"); } } as ExtensionToolContext);
  assert.equal((result.details as any).status, "accepted");
  assert.equal((result.details as any).runId, "already-dispatched");
  assert.deepEqual(methods, ["ping", "spawn"]);
  assert(!f.session.getActiveToolNames().includes("routing_subagent"));
});
test("off then on during revalidation cannot revive an old launch attempt", async t => {
  let reads = 0;
  const f = await fixture(t, { policy: policy(), extraTools: ["routing_subagent"], configure(pi) {
    registerRoutingSubagent(pi, () => {
      if (++reads === 3) { void command(f, "off"); void command(f, "on"); }
      return policy();
    });
  } });
  await command(f, "on"); // First policy read; routing and revalidation read again.
  const tool = f.session.getToolDefinition("routing_subagent")!;
  const methods: string[] = [];
  f.api.events.on(SUBAGENT_RPC_REQUEST, raw => {
    const request = raw as any;
    methods.push(request.method);
    f.api.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, { version: 1, requestId: request.requestId, success: true,
      data: { version: 1, capabilities: { asyncSpawn: true }, session: { sessionId: f.manager.getSessionId() } } });
  });
  const result = await tool.execute("revoked", { selection: "wiki/edit:high", agent: "delegate", task: "test" }, undefined, undefined, { ...f.ctx, tools: [], executeTool: async () => { throw new Error("no"); } } as ExtensionToolContext);
  assert.equal((result.details as any).status, "not_launched");
  assert.equal((result.details as any).phase, "revalidation");
  assert.deepEqual(methods, ["ping"]);
  assert(f.session.getActiveToolNames().includes("routing_subagent"), "new calls may run after re-enabling");
});
