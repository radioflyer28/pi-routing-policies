# Opt-in policy-aware subagent launch

Normal native routing still selects a model for the **main session**. It never starts a child. The optional `routing_subagent` tool adds one explicit delegation path through pi-subagents' public async RPC v1, not a new scheduler or executor.

## Enable explicitly

Load pi-subagents normally, then add this separate extension for a session:

```powershell
pi -e ./src/subagents-extension.ts
```

Run that command from this checkout, or use an absolute file path. The package's default extension manifest does **not** load it. No settings or policy migration is needed. No installation/settings changes are performed automatically. The optional library export `pi-routing-policies/subagents` provides `registerRoutingSubagent(pi, readPolicy)` for hosts that supply their own trusted policy reader.

Requires a pi-subagents installation supporting async RPC v1, `ping.capabilities.asyncSpawn`, and direct launch correlation via `rpc-spawn-<requestId>`. The protocol was inspected against pi-subagents `0.78.0-child-profiles.1`; this is not a claim of compatibility with all versions. Missing RPC support fails before selector inference or launch.

## User-controlled availability

Loading the extension now starts with `routing_subagent` **hidden and disabled**:

```text
/routing-subagents on
/routing-subagents on code
/routing-subagents off
/routing-subagents status
```

`on` enables the tool for the current session. Without a namespace argument, guidance follows a currently selected namespaced virtual identity (for example `code/auto` or `code/review:high`); a physical parent or global automatic router uses root guidance. `on code` explicitly selects the guidance scope even for a physical parent. This scope is advisory: it does not constrain the namespace of a later explicit child request. Running `on` without an argument restores automatic scope selection.

`off` hides the tool, rejects stale calls and cancels pending work before dispatch. It does not stop children whose spawn request has already been sent, nor redirect ordinary `subagent` calls. Restart, reload and session replacement reset availability to off; it is not restored from old session entries. Status and control changes are recorded outside model context. Availability is not blanket delegation authorization.

The command lives in the optional extension and does not replace or shadow `/vmodel`. No global settings or policy file is changed by these commands.

## Four parent guidance outcomes

While enabled, one transient context note asks the **parent** to interpret these outcomes. There is no extra selector call or automatic action:

| Outcome | Policy key | Meaning |
|---|---|---|
| Continue with current model | `continueCurrent` | The currently executing model handles this task; no model pin or change to next-turn native routing. |
| Route main session | `routeMainSession` | Use the existing native main-session routing path. With `code/auto`, the current request is already routed. Never switch mid-turn or replay it; a physical-parent session can ask the user to select a virtual identity for subsequent work. |
| Delegate through policy | `delegateThroughPolicy` | Recommend a bounded child when delegation is authorized; the parent explicitly calls the tool with a variant or namespace/auto. |
| Ask for clarification | `askForClarification` | Ask only for missing details that materially affect scope, permission, cost constraints or deliverable. Do not ask merely because two acceptable execution approaches exist. |

Criteria merge per outcome: built-in defaults → root `executionGuidance` → `namespaces.<name>.executionGuidance`. Omitted keys inherit; no guidance field grants permissions or enables the tool. Example policy fragment (merge into an existing policy, not a complete policy file):

```json
{
  "executionGuidance": {
    "continueCurrent": "Prefer direct work for short explanations with sufficient context.",
    "delegateThroughPolicy": "Prefer authorized children for bounded independent deliverables."
  },
  "namespaces": {
    "code": {
      "executionGuidance": {
        "askForClarification": "Clarify an ambiguous modification scope before choosing an execution approach."
      }
    }
  }
}
```

Each criterion is nonempty prose up to 2,048 characters; unknown outcomes, non-string values and terminal controls are rejected. Changes affect the policy revision. Policies without execution guidance need no migration. The earlier unreleased keys (`stay`, `routeInPlace`, `spawnRoutedChild`, `clarify`) have been replaced, not aliased; any trial overrides using them must be renamed to the keys above. Guidance is not sent to the routing selector, appended to conversation history, or automatically copied to a child. The advisor preserves existing root and namespace guidance when replacing role mappings; editing guidance is not added to its proposal interface in this change. Never overwrite an existing namespace's selector when manually adding a guidance override.

## Invoke only for authorized delegation

Example tool arguments (use selections from your policy):

```json
{
  "selection": "code/auto",
  "agent": "delegate",
  "task": "Explain the supplied expression without tools or file changes: [1,2,3].map(n => n * 2).join(',').",
  "allowedChoices": ["code/explain:low", "code/explain:high"],
  "timeoutMs": 120000
}
```

The flow is:

1. Verify that the loaded launcher supports async spawn in the current session.
2. Read the policy from `PI_VIRTUAL_MODELS_CONFIG` or the usual agent `virtual-models.json`.
3. Resolve an explicit selection, or invoke the configured selector with `{ task }` and the requested candidate constraints.
4. Reread the policy and revalidate revision, physical target, eligibility, constraints and optional capacity. A changed policy fails closed rather than silently selecting again.
5. Request exactly one fresh-context, async native Pi child. Transfer the physical model, policy thinking level and soft role guidance. The cwd is the parent's cwd; `worktree: true` requests the launcher's existing managed isolation. No fallback or retry is added.
6. Return the launcher run ID and routing assignment. This acknowledges launch, **not** successful child execution. Normal pi-subagents completion wakes, status, cancellation and retention remain authoritative.

The task is text-only and bounded to 6,000 characters. Optional capacity is a caller estimate for the child, not a measurement of its final prompt. The integration offers no arbitrary launcher-options pass-through, shell commands, workflow scripts, model overrides, tool overrides, or forked context. Launcher defaults (including acceptance reporting) remain in effect.

## Authorization and limits

- The caller must already have delegation authorization. A model-supplied role, task or allowlist is not authorization. Only the user command enables availability; neither policy guidance nor a selected virtual model enables it automatically.
- Configure a **native Pi agent**, not an external CLI agent. Agent definitions, overrides, tools, model scopes, thinking ceilings, concurrency, depth and isolation remain pi-subagents-owned. This bridge does not inspect or certify agent definitions; a trusted operator must ensure the named agent uses the native runner. External CLI model syntax is outside this contract.
- The RPC uses the normal launcher executor, but is not a nested model-issued `subagent` tool call. Permission extensions that guard tool names must also guard **`routing_subagent`**; a hook guarding only `subagent` does not cover this integration. Agent tools are not an OS sandbox.
- Model and thinking in the receipt are **requested**, not proof of the child's effective settings. The launcher/host can impose ceilings or capability clamping; inspect runtime evidence when exact settings matter. Strict preflight digest/effective-model matching is not implemented.
- Role guidance is included in the child task, not installed as system-level permissions. The parent's model, native sticky assignment and native footer are untouched.
- Revalidation happens immediately before RPC dispatch, against the current disk policy and parent inventory. There is no cross-process transaction locking policy, registry or agent configuration until child startup. The launcher still owns its final checks.

## Failure and cancellation

`not_launched` means this integration sent no spawn request. The `phase` distinguishes availability, routing and revalidation failures. `launch_uncertain` means a spawn request was sent but a usable acknowledgement was not obtained, including cancellation, a rejected/malformed reply, or the 30-second reply deadline.

For any dispatched failure, inspect the returned `statusTarget` using the ordinary subagent tool:

```json
{ "action": "status", "id": "rpc-spawn-<requestId>" }
```

The raw request UUID is not the run ID. Missing/expired evidence does not prove that execution never started. Do not blindly redispatch. This bridge neither retries nor stops children automatically. Cancelling the parent operation after dispatch stops waiting, **not** the detached child; use pi-subagents status/stop to manage it. Reload/session shutdown cancels pending waits. If session/branch ownership changes, late receipts are not appended to the new branch.

Session entries `virtual-models.subagent-routing` retain core decision receipts; `virtual-models.subagent-launch` records dispatch/acceptance/failure and correlates the decision ID, revision, requested target, RPC request ID and accepted run ID. Launch receipts omit task text, guidance and raw provider error messages. Tool arguments and the child session still contain the task and guidance; this is not redaction. Selector usage is returned on the tool result, while child usage remains pi-subagents-owned.

## Verification boundaries

Local regression tests exercise the real Pi SDK fixture and fake RPC replies/providers: explicit/automatic selection, constraint filtering, settings and guidance transfer, policy changes, revoked eligibility, cancellation, launch failures and correlation. No test contacts live endpoints.

Separate manual smoke tests demonstrated parent resolution and automatic selection followed by direct pi-subagents launches using VT-ARC/gpt-oss-120b. A subsequent bounded live RPC-bridge trial also completed successfully using VT-ARC/gpt-oss-120b with low thinking; the saved child session and RPC correlation alias matched. That trial predates the command/guidance refinements. A Spark-backed trial timed out; its root cause remains undiagnosed. Before relying on the bridge in production, explicitly load it and authorize a bounded live trial, then compare the returned assignment with child runtime metadata.
