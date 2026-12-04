/** Helpers for the agents / MCP integration tests (on top of `startApiHarness`). */
import type { ApiHarness } from "../http/testing.js"
import { DEFAULT_POLICY, type Policy, type PolicyRules } from "./policy.js"

export interface TestAgent {
  readonly id: string
  readonly key: string
  readonly workspaceId: string
}

export const policy = (approval: Policy["approval"], rules: Partial<PolicyRules> = {}): Policy => ({
  approval,
  rules: { ...DEFAULT_POLICY.rules, maxPerHour: null, ...rules }
})

export const createAgent = async (h: ApiHarness, cookie: string, p?: Policy, name = "Support concierge"): Promise<TestAgent> => {
  const res = await h.postJson("/v1/agents", { name, ...(p ? { policy: p } : {}) }, { cookie })
  if (res.status !== 201) throw new Error(`create agent failed: ${res.status} ${await res.text()}`)
  return (await res.json()) as TestAgent
}

export interface RpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: string | number | null
  readonly result?: Record<string, unknown>
  readonly error?: { readonly code: number; readonly message: string }
}

export interface ToolResult {
  readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>
  readonly structuredContent?: Record<string, unknown>
  readonly isError?: boolean
}

let rpcId = 0

/** One JSON-RPC message to /mcp (raw response). */
export const mcpPost = (h: ApiHarness, key: string | null, message: unknown, headers: Record<string, string> = {}) =>
  h.fetch("/mcp", {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      ...(key === null ? {} : { Authorization: `Bearer ${key}` }),
      ...headers
    },
    body: typeof message === "string" ? message : JSON.stringify(message)
  })

export const rpc = async (h: ApiHarness, key: string, method: string, params?: unknown): Promise<RpcResponse> => {
  const res = await mcpPost(h, key, { jsonrpc: "2.0", id: ++rpcId, method, ...(params === undefined ? {} : { params }) }, {
    "MCP-Protocol-Version": "2025-11-25"
  })
  if (res.status !== 200) throw new Error(`${method}: HTTP ${res.status} ${await res.text()}`)
  return (await res.json()) as RpcResponse
}

export const callTool = async (h: ApiHarness, key: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
  const res = await rpc(h, key, "tools/call", { name, arguments: args })
  if (res.error) throw new Error(`tools/call ${name}: ${res.error.message}`)
  return res.result as unknown as ToolResult
}
