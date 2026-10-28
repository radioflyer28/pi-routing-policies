import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const SUBAGENT_RPC_REQUEST = "subagents:rpc:v1:request";
const REPLY = "subagents:rpc:v1:reply:";
export class SubagentRpcError extends Error {
  readonly code: string;
  constructor(code: string) { super(`pi-subagents RPC: ${code}`); this.name = "SubagentRpcError"; this.code = code; }
}
export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
/** Public RPC v1 only. Never retries: a lost spawn reply may already own a live child. */
export function subagentRpc(
  events: ExtensionAPI["events"], method: "ping" | "spawn", params: Record<string, unknown>,
  signal?: AbortSignal, requestId: string = randomUUID(), timeoutMs = 10_000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new SubagentRpcError("cancelled")); return; }
    let settled = false;
    let unsubscribe = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error, data?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", cancel);
      if (error) reject(error); else resolve(data);
    };
    const cancel = () => finish(new SubagentRpcError("cancelled"));
    unsubscribe = events.on(`${REPLY}${requestId}`, raw => {
      const reply = object(raw);
      if (reply?.requestId !== requestId) return;
      if (reply.version !== 1 || (reply.method !== undefined && reply.method !== method) || typeof reply.success !== "boolean") {
        finish(new SubagentRpcError("invalid_reply")); return;
      }
      if (!reply.success) {
        const code = object(reply.error)?.code;
        finish(new SubagentRpcError(typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : "rejected"));
      } else finish(undefined, reply.data);
    });
    timer = setTimeout(() => finish(new SubagentRpcError("reply_timeout")), timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) { cancel(); return; }
    try { events.emit(SUBAGENT_RPC_REQUEST, { version: 1, requestId, method, params }); }
    catch { finish(new SubagentRpcError("dispatch_error")); }
  });
}
