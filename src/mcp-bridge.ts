import crypto from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { constantTimeEqual } from './guard.ts'
import type { NormalizedToolDef } from './text-protocol.ts'

const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024
const MAX_SESSIONS_PER_KEY = 8
const DEFAULT_WAIT_TIMEOUT_MS = 45_000

export interface McpToolResult {
  content: string
  isError: boolean
}

export interface McpPendingCall {
  toolCallId: string
  name: string
  arguments: Record<string, unknown>
  resolve: (result: McpToolResult) => void
  reject: (err: Error) => void
}

export interface McpBridgeSession {
  id: string
  token: string
  keyId: string
  tools: NormalizedToolDef[]
  createdAt: number
  parkedCall: McpPendingCall | null
  onCallDispatched?: (call: McpPendingCall) => void
}

export class McpBridgeRegistry {
  private readonly byToken = new Map<string, McpBridgeSession>()
  private readonly byCallId = new Map<string, McpBridgeSession>()
  private readonly byKey = new Map<string, McpBridgeSession[]>()
  private readonly waitTimeoutMs: number

  constructor(waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS) {
    this.waitTimeoutMs = waitTimeoutMs > 0 ? waitTimeoutMs : DEFAULT_WAIT_TIMEOUT_MS
  }

  createSession(
    keyId: string,
    tools: NormalizedToolDef[],
    onCallDispatched?: (call: McpPendingCall) => void,
  ): McpBridgeSession {
    const token = crypto.randomBytes(32).toString('hex')
    const id = `mcps_${crypto.randomBytes(8).toString('hex')}`
    const session: McpBridgeSession = {
      id,
      token,
      keyId,
      tools,
      createdAt: Date.now(),
      parkedCall: null,
      onCallDispatched,
    }
    const list = this.byKey.get(keyId) ?? []
    while (list.length >= MAX_SESSIONS_PER_KEY) {
      const oldest = list.shift()
      if (oldest) this.closeSession(oldest, 'evicted due to per-key session limit')
    }
    list.push(session)
    this.byKey.set(keyId, list)
    this.byToken.set(token, session)
    return session
  }

  closeSession(session: McpBridgeSession, reason: string): void {
    this.byToken.delete(session.token)
    if (session.parkedCall) {
      this.byCallId.delete(session.parkedCall.toolCallId)
      session.parkedCall.reject(new Error(reason))
      session.parkedCall = null
    }
    const list = this.byKey.get(session.keyId)
    if (list) {
      const kept = list.filter((s) => s !== session)
      if (kept.length === 0) this.byKey.delete(session.keyId)
      else this.byKey.set(session.keyId, kept)
    }
  }

  private matchSessionByToken(bearer: string): McpBridgeSession | null {
    const trimmed = bearer.trim()
    if (!trimmed) return null
    let matched: McpBridgeSession | null = null
    for (const [tok, sess] of this.byToken.entries()) {
      if (constantTimeEqual(trimmed, tok)) {
        matched = sess
      }
    }
    return matched
  }

  resumeToolResult(keyId: string, toolCallId: string, result: McpToolResult): boolean {
    const session = this.byCallId.get(toolCallId)
    if (!session) return false
    if (keyId && session.keyId !== keyId) return false
    if (!session.parkedCall || session.parkedCall.toolCallId !== toolCallId) return false
    const call = session.parkedCall
    session.parkedCall = null
    this.byCallId.delete(toolCallId)
    call.resolve(result)
    return true
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const writeRpc = (status: number, payload: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(payload))
    }

    if (req.method !== 'POST') {
      writeRpc(405, { jsonrpc: '2.0', error: { code: -32600, message: 'method not allowed' } })
      return
    }

    const authHeader = String(req.headers.authorization ?? '').trim()
    if (!authHeader.startsWith('Bearer ')) {
      writeRpc(401, { jsonrpc: '2.0', error: { code: -32001, message: 'missing bearer token' } })
      return
    }
    const session = this.matchSessionByToken(authHeader.slice(7))
    if (!session) {
      writeRpc(401, {
        jsonrpc: '2.0',
        error: { code: -32001, message: 'invalid or expired bridge session token' },
      })
      return
    }

    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
      total += buf.length
      if (total > MAX_MCP_BODY_BYTES) {
        writeRpc(413, { jsonrpc: '2.0', error: { code: -32700, message: 'payload too large' } })
        return
      }
      chunks.push(buf)
    }

    let rpc: { id?: unknown; method?: string; params?: Record<string, unknown> }
    try {
      rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof rpc
    } catch {
      writeRpc(400, { jsonrpc: '2.0', error: { code: -32700, message: 'invalid JSON-RPC payload' } })
      return
    }

    if (rpc.method === 'tools/list') {
      writeRpc(200, {
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: {
          tools: session.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.parameters ?? { type: 'object', properties: {} },
          })),
        },
      })
      return
    }

    if (rpc.method === 'tools/call') {
      const name = String(rpc.params?.name ?? '').trim()
      if (!name || !session.tools.some((t) => t.name === name)) {
        writeRpc(400, {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32602, message: `unknown client tool "${name}"` },
        })
        return
      }
      const args =
        rpc.params?.arguments && typeof rpc.params.arguments === 'object'
          ? (rpc.params.arguments as Record<string, unknown>)
          : {}
      try {
        const result = await this.parkCall(session, name, args)
        writeRpc(200, {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          result: {
            content: [{ type: 'text', text: result.content }],
            isError: result.isError,
          },
        })
      } catch (err) {
        writeRpc(504, {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32002, message: err instanceof Error ? err.message : String(err) },
        })
      }
      return
    }

    writeRpc(400, {
      jsonrpc: '2.0',
      id: rpc.id ?? null,
      error: { code: -32601, message: 'unsupported JSON-RPC method' },
    })
  }

  private parkCall(
    session: McpBridgeSession,
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolResult> {
    return new Promise((resolve, reject) => {
      const toolCallId = `mcpc_${crypto.randomBytes(8).toString('hex')}`
      const timer = setTimeout(() => {
        if (session.parkedCall?.toolCallId === toolCallId) {
          this.closeSession(session, 'timed out waiting for client IDE/CLI tool result')
        }
      }, this.waitTimeoutMs)

      const pending: McpPendingCall = {
        toolCallId,
        name,
        arguments: args,
        resolve: (res) => {
          clearTimeout(timer)
          resolve(res)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      }
      session.parkedCall = pending
      this.byCallId.set(toolCallId, session)
      session.onCallDispatched?.(pending)
    })
  }
}
