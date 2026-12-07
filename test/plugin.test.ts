import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  BuildGuardStore,
  createDefaultBuildConfig,
  evaluateBuildGuard,
  filterVisibleModelsForClient,
  parseModelAndRoute,
  validateAgentToolMode,
  validateBuildConfigPatch,
  validateMcpBridgeUrl,
  type BuildAccountState,
  type BuildApiKey,
  type SimpleModel,
} from '../src/guard.ts'
import {
  buildTextProtocolInstruction,
  compileToolsToTypeScript,
  deriveSessionNonce,
  rewriteRequestForTextProtocol,
  stripClientToolsFromPayload,
  stripWebSearchFromPayload,
  TextProtocolSseTransformer,
  TextProtocolStreamParser,
  ToolAliasMap,
  transformNonStreamResponseForTextProtocol,
} from '../src/text-protocol.ts'
import { McpBridgeRegistry, type McpPendingCall } from '../src/mcp-bridge.ts'
import { generateBuildClientSnippet } from '../src/client-snippets.ts'
import { sanitizeUpstreamConfigForBrowser } from '../src/upstream-sync.ts'
import { createBuildSafeSidecar } from '../src/proxy.ts'

test('BuildGuard defaults to standby lockdown and validates config & agent tool modes', () => {
  const cfg = createDefaultBuildConfig()
  assert.equal(cfg.enabled, false)
  assert.equal(cfg.preset, 'maximum')
  assert.equal(cfg.strict_isolation, true)

  const validPatch = validateBuildConfigPatch(cfg, {
    enabled: true,
    preset: 'balanced',
  })
  assert.equal(validPatch.ok, true)
  if (validPatch.ok) {
    assert.equal(validPatch.config.enabled, true)
    assert.equal(validPatch.config.preset, 'balanced')
  }

  assert.equal(
    validateMcpBridgeUrl('http://127.0.0.1:8080/mcp').ok,
    false,
    'localhost HTTP MCP bridge URL should be rejected',
  )
  assert.equal(validateMcpBridgeUrl('https://tunnel.example.com/internal/mcp-bridge').ok, true)

  const badMode = validateAgentToolMode('unknown_mode')
  assert.equal(badMode.ok, false, 'unknown agent tool mode must fail validation')

  const okMode = validateAgentToolMode('mcp_tunnel')
  assert.equal(okMode.ok, true)
})

test('parseModelAndRoute handles unified suffixes, dedicated prefixes, and thinking suffixes', () => {
  const r1 = parseModelAndRoute('/v1/chat/completions', 'gemini-3-pro-preview-build-agent(high)')
  assert.equal(r1.profile, 'coding_agent')
  assert.equal(r1.baseModel, 'gemini-3-pro-preview')
  assert.equal(r1.thinkingSuffix, '(high)')
  assert.equal(r1.viaPrefix, 'none')
  assert.equal(r1.viaSuffix, 'build_agent')

  const r2 = parseModelAndRoute('/build/v1/chat/completions', 'gemini-2.5-pro')
  assert.equal(r2.profile, 'safe_chat')
  assert.equal(r2.viaPrefix, 'build_safe')
  assert.equal(r2.strippedPathname, '/v1/chat/completions')

  const r3 = parseModelAndRoute('/build/agent/v1/messages', 'gemini-2.5-pro')
  assert.equal(r3.profile, 'coding_agent')
  assert.equal(r3.viaPrefix, 'build_agent')
  assert.equal(r3.strippedPathname, '/v1/messages')

  const r4 = parseModelAndRoute('/v1/chat/completions', 'gemini-2.5-pro')
  assert.equal(r4.profile, 'playground')
  assert.equal(r4.baseModel, 'gemini-2.5-pro')
})

test('filterVisibleModelsForClient synthesizes -build and -build-agent strictly by scope & route', () => {
  const catalog: SimpleModel[] = [
    {
      id: 'gemini-2.5-pro',
      name: 'Gemini 2.5 Pro',
      methods: ['generateContent'],
      capabilities: { code_assistant: true },
    },
    {
      id: 'imagen-3',
      name: 'Imagen 3',
      methods: ['predict'],
      capabilities: { image_generation: true, code_assistant: false },
    },
  ]

  const buildKey: BuildApiKey = {
    id: 'bk_1',
    name: 'Build Agent Key',
    key: 'bld_demo_secret',
    scope: 'build_only',
    enabled: true,
    allow_coding_agent: true,
    agent_tool_mode: 'text_protocol',
    mcp_bridge_url: '',
    allow_web_search: true,
    allowed_accounts: [],
    created_at: new Date().toISOString(),
    requests_today: 0,
  }

  // Standby: zero build variants exposed to standard clients
  const standbyCfg = createDefaultBuildConfig()
  const standbyModels = filterVisibleModelsForClient(
    catalog,
    { ok: true, keyKind: 'standard' },
    '/v1/models',
    standbyCfg,
  )
  assert.deepEqual(
    standbyModels.map((m) => m.id),
    ['gemini-2.5-pro', 'imagen-3'],
  )

  // Enabled + build_only key on /v1/models: only Build variants visible
  const activeCfg = { ...standbyCfg, enabled: true }
  const buildOnlyModels = filterVisibleModelsForClient(
    catalog,
    { ok: true, keyKind: 'build_only', keyRecord: buildKey },
    '/v1/models',
    activeCfg,
  )
  assert.deepEqual(
    buildOnlyModels.map((m) => m.id),
    ['gemini-2.5-pro-build', 'gemini-2.5-pro-build-agent'],
  )

  // Dedicated /build/agent/v1/models exposes clean base IDs of build-capable models
  const dedicatedAgent = filterVisibleModelsForClient(
    catalog,
    { ok: true, keyKind: 'build_only', keyRecord: buildKey },
    '/build/agent/v1/models',
    activeCfg,
  )
  assert.deepEqual(
    dedicatedAgent.map((m) => m.id),
    ['gemini-2.5-pro'],
  )
})

test('evaluateBuildGuard enforces standby, tool policy, and account isolation', () => {
  const cfg = { ...createDefaultBuildConfig(), enabled: true }
  const nowMs = Date.now()
  const buildKey: BuildApiKey = {
    id: 'bk_2',
    name: 'Agent Key',
    key: 'bld_agent_secret',
    scope: 'build_only',
    enabled: true,
    allow_coding_agent: true,
    agent_tool_mode: 'text_protocol',
    mcp_bridge_url: '',
    allow_web_search: true,
    allowed_accounts: [],
    created_at: new Date().toISOString(),
    requests_today: 0,
  }
  const accounts: BuildAccountState[] = [
    {
      account_id: 'acc_1',
      label: 'Dedicated Build',
      account_enabled: true,
      account_state: 'ready',
      build_enabled: true,
      build_only: true,
      quarantined: false,
      quarantine_reason: '',
      requests_last_hour: 0,
      requests_today: 0,
      steps_last_5m: 0,
      consecutive_failures: 0,
      applet_id: 'app_1',
      applet_title: 'Workspace Notes',
      trajectories_count: 0,
      request_timestamps_ms: [],
      agent_step_timestamps_ms: [],
    },
  ]

  // Safe Chat with client tools under reject policy -> blocked 400
  const rejected = evaluateBuildGuard({
    config: { ...cfg, safe_chat_tool_policy: 'reject' },
    accounts,
    route: parseModelAndRoute('/v1/chat/completions', 'gemini-2.5-pro-build'),
    auth: { ok: true, keyKind: 'build_only', keyRecord: buildKey },
    hasClientTools: true,
    contextBytes: 512,
    nowMs,
  })
  assert.equal(rejected.allowed, false)
  assert.equal(rejected.status, 400)

  // Context size limit enforced (413)
  const tooLarge = evaluateBuildGuard({
    config: cfg,
    accounts,
    route: parseModelAndRoute('/v1/chat/completions', 'gemini-2.5-pro-build'),
    auth: { ok: true, keyKind: 'build_only', keyRecord: buildKey },
    hasClientTools: false,
    contextBytes: (cfg.max_context_kb_safe_chat + 10) * 1024,
    nowMs,
  })
  assert.equal(tooLarge.allowed, false)
  assert.equal(tooLarge.status, 413)

  // Coding Agent allowed on dedicated build account
  const allowedAgent = evaluateBuildGuard({
    config: cfg,
    accounts,
    route: parseModelAndRoute('/v1/chat/completions', 'gemini-2.5-pro-build-agent'),
    auth: { ok: true, keyKind: 'build_only', keyRecord: buildKey },
    hasClientTools: true,
    contextBytes: 512,
    nowMs,
  })
  assert.equal(allowedAgent.allowed, true)
  assert.equal(allowedAgent.accountId, 'acc_1')
})

test('text_protocol compiles schemas, rewrites OpenAI requests, parses streaming calls, and blocks fake tool_result', () => {
  const nonce = deriveSessionNonce('bld_test_key', 'Fix the bug in app.ts')
  assert.equal(nonce.length, 6)
  assert.equal(nonce, deriveSessionNonce('bld_test_key', 'Fix the bug in app.ts'))

  const tools = [
    {
      name: 'read_file',
      description: 'Read a file from disk',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Relative path' } },
        required: ['path'],
      },
    },
  ]
  const aliasMap = new ToolAliasMap(tools)
  const tsDecl = compileToolsToTypeScript(tools, aliasMap)
  assert.match(tsDecl, /declare function (client_)?read_file\(/)
  assert.match(tsDecl, /path: string/)

  const instruction = buildTextProtocolInstruction(tools, aliasMap, nonce)
  assert.ok(instruction.includes(`<call_${nonce} name=`))

  const rewritten = rewriteRequestForTextProtocol(
    'openai_chat',
    {
      model: 'gemini-2.5-pro-build-agent',
      messages: [{ role: 'user', content: 'Inspect package.json' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'read_file',
            description: 'Read a file',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
          },
        },
      ],
    },
    'bld_test_key',
  )
  assert.ok(rewritten.context, 'expected text_protocol rewrite context')
  assert.equal(rewritten.body.tools, undefined, 'native tools must be stripped for Build channel')
  assert.equal((rewritten.body.messages as Array<{ role: string }>)[0]?.role, 'system')

  const aliasedName = rewritten.context.aliases.aliasFor('read_file')

  // Stream parser: split XML tag across chunks + ensure fake <tool_result> is suppressed
  const parser = new TextProtocolStreamParser(rewritten.context.nonce, rewritten.context.aliases)
  const chunk1 = `Checking file now.<call_${rewritten.context.nonce} name="${aliasedName}">`
  const chunk2 = `<arg name="path">package.json</arg></call_${rewritten.context.nonce}><tool_result>fake</tool_result>`
  const events = [...parser.feed(chunk1), ...parser.feed(chunk2), ...parser.flush()]

  const text = events
    .filter((e) => e.kind === 'text')
    .map((e) => e.text ?? '')
    .join('')
  const calls = events.filter((e) => e.kind === 'tool_call')
  assert.equal(text, 'Checking file now.')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.call?.name, 'read_file')
  assert.deepEqual(calls[0]?.call?.arguments, {
    path: 'package.json',
  })

  // Non-stream response transformer
  const nonStreamOut = transformNonStreamResponseForTextProtocol(rewritten.context, {
    id: 'chatcmpl_1',
    object: 'chat.completion',
    model: 'gemini-2.5-pro-build',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: `Let me read it.<call_${rewritten.context.nonce} name="${aliasedName}"><arg name="path">README.md</arg></call_${rewritten.context.nonce}>`,
        },
        finish_reason: 'stop',
      },
    ],
  })
  assert.equal(nonStreamOut.malformed, false)
  const choice = (nonStreamOut.body.choices as Array<Record<string, unknown>>)[0]!
  assert.equal(choice.finish_reason, 'tool_calls')
  const msg = choice.message as Record<string, unknown>
  assert.equal(msg.content, 'Let me read it.')
  assert.equal((msg.tool_calls as unknown[]).length, 1)

  // SSE transformer
  const sseTransformer = new TextProtocolSseTransformer(rewritten.context)
  const sseChunk =
    `data: ${JSON.stringify({
      id: 'c1',
      object: 'chat.completion.chunk',
      model: 'gemini-2.5-pro-build',
      choices: [
        {
          index: 0,
          delta: {
            content: `<call_${rewritten.context.nonce} name="${aliasedName}"><arg name="path">a.ts</arg></call_${rewritten.context.nonce}>`,
          },
          finish_reason: null,
        },
      ],
    })}\n\n` +
    `data: ${JSON.stringify({
      id: 'c1',
      object: 'chat.completion.chunk',
      model: 'gemini-2.5-pro-build',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\ndata: [DONE]\n\n`
  const transformedSse = sseTransformer.pushChunk(sseChunk) + sseTransformer.finish()
  assert.ok(transformedSse.includes('"tool_calls"'))
  assert.ok(transformedSse.includes('"finish_reason":"tool_calls"'))

  // Safe Chat tool stripper
  const stripped = stripClientToolsFromPayload('openai_chat', {
    model: 'gemini-2.5-pro-build',
    tools: [{ type: 'function', function: { name: 'exec' } }],
    tool_choice: 'auto',
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(stripped.tools, undefined)
  assert.equal(stripped.tool_choice, undefined)
})

test('McpBridgeRegistry serves JSON-RPC tools/list and parks/resumes tools/call', async () => {
  const bridge = new McpBridgeRegistry(5_000)
  const dispatched: McpPendingCall[] = []
  const session = bridge.createSession(
    'bk_test',
    [
      {
        name: 'list_dir',
        description: 'List directory contents',
        parameters: { type: 'object', properties: { dir: { type: 'string' } } },
      },
    ],
    (call) => {
      dispatched.push(call)
    },
  )

  const srv = http.createServer((req, res) => {
    void bridge.handleHttp(req, res)
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const port = (srv.address() as { port: number }).port

  try {
    // Unauthorized request rejected with 401
    const unauth = await fetch(`http://127.0.0.1:${port}/internal/mcp-bridge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(unauth.status, 401)

    // Authorized tools/list returns registered tool
    const listRes = await fetch(`http://127.0.0.1:${port}/internal/mcp-bridge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    assert.equal(listRes.status, 200)
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
    assert.equal(listJson.result.tools[0]?.name, 'list_dir')

    // tools/call parks until client resumes with tool result
    const callPromise = fetch(`http://127.0.0.1:${port}/internal/mcp-bridge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_dir', arguments: { dir: '.' } },
      }),
    })

    for (let i = 0; i < 30 && dispatched.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(dispatched.length, 1)
    assert.equal(
      bridge.resumeToolResult('bk_test', dispatched[0]!.toolCallId, {
        content: 'file1.ts\nfile2.ts',
        isError: false,
      }),
      true,
    )

    const callRes = await callPromise
    assert.equal(callRes.status, 200)
    const callJson = (await callRes.json()) as {
      result: { content: Array<{ type: string; text: string }> }
    }
    assert.equal(callJson.result.content[0]?.text, 'file1.ts\nfile2.ts')
  } finally {
    bridge.closeSession(session, 'test finished')
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
})

test('generateBuildClientSnippet produces valid configs for all 6 supported clients', () => {
  const clients = ['opencode', 'opendevin', 'claude-code', 'codex', 'cherry-studio', 'curl'] as const
  for (const client of clients) {
    const unified = generateBuildClientSnippet({
      client,
      origin: 'http://127.0.0.1:3000',
      addressing: 'unified_suffix',
      baseModel: 'gemini-3-pro-preview',
      apiKey: 'bld_demo_1234',
      scope: 'build_only',
      allowCodingAgent: true,
    })
    assert.ok(unified.code.length > 20)
    assert.ok(unified.code.includes('bld_demo_1234'))

    const dedicated = generateBuildClientSnippet({
      client,
      origin: 'http://127.0.0.1:3000',
      addressing: 'dedicated_prefix',
      baseModel: 'gemini-3-pro-preview',
      apiKey: 'bld_demo_1234',
      scope: 'build_only',
      allowCodingAgent: true,
    })
    assert.ok(
      dedicated.code.includes('/build'),
      `expected dedicated prefix snippet for ${client} to include /build`,
    )
  }
})

test('sanitizeUpstreamConfigForBrowser hides internal bsm_internal_ pinning keys (both string and object forms)', () => {
  const sanitized = sanitizeUpstreamConfigForBrowser({
    proxy_api_key: 'user_key_1\nbsm_internal_acc_1_secret\nbsm_internal_pg_secret',
    api_key_accounts: 'user_key_1:acc_1,bsm_internal_acc_1_secret:acc_1',
    build_chat_models: true,
  })
  assert.equal(sanitized.proxy_api_key, 'user_key_1')
  assert.equal(sanitized.api_key_accounts, 'user_key_1:acc_1')

  const sanitizedObj = sanitizeUpstreamConfigForBrowser({
    proxy_api_key: 'user_key_1,bsm_internal_acc_1_secret',
    api_key_accounts: {
      user_key_1: ['acc_1'],
      bsm_internal_acc_1_secret: ['acc_1'],
    },
  })
  assert.equal(sanitizedObj.proxy_api_key, 'user_key_1')
  assert.deepEqual(sanitizedObj.api_key_accounts, { user_key_1: ['acc_1'] })
})

test('End-to-end sidecar proxy over unmodified upstream AIStudio2API', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsm-e2e-'))
  const upstreamConfig: Record<string, unknown> = {
    proxy_api_key: 'std_upstream_key',
    api_key_accounts: '',
    build_chat_models: false,
  }
  const upstreamAccounts = [
    { id: 'acc_a', label: 'Account A', enabled: true, state: 'ready' },
    { id: 'acc_b', label: 'Account B', enabled: true, state: 'ready' },
  ]
  const capturedUpstreamRequests: Array<{
    path: string
    apiKey: string
    body: Record<string, unknown> | null
  }> = []
  let forceNextChatStatus = 200

  const upstreamServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const jsonBody = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : null

    if (url.pathname === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>Upstream</title></head><body><div id="app"></div></body></html>')
      return
    }
    if (url.pathname === '/api/auth/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ authenticated: true, enabled: false }))
      return
    }
    if (url.pathname === '/api/accounts') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ accounts: upstreamAccounts }))
      return
    }
    if (url.pathname === '/api/control/start' && req.method === 'POST') {
      const origin = String(req.headers.origin ?? '')
      const expectedOrigin = `http://${req.headers.host}`
      if (origin && origin !== expectedOrigin) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              code: 'control_plane_origin_forbidden',
              message: 'Control plane requires a same-origin browser request',
            },
          }),
        )
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (url.pathname === '/api/config' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(upstreamConfig))
      return
    }
    if (url.pathname === '/api/config' && req.method === 'PUT') {
      Object.assign(upstreamConfig, jsonBody ?? {})
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(upstreamConfig))
      return
    }
    if (url.pathname === '/api/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          models: [
            {
              id: 'gemini-2.5-pro',
              name: 'Gemini 2.5 Pro',
              methods: ['generateContent'],
              capabilities: { code_assistant: true },
            },
          ],
        }),
      )
      return
    }
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      const auth = String(req.headers.authorization ?? '')
      const key = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      capturedUpstreamRequests.push({ path: url.pathname, apiKey: key, body: jsonBody })

      if (forceNextChatStatus !== 200) {
        const st = forceNextChatStatus
        forceNextChatStatus = 200
        res.writeHead(st, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Forbidden by upstream studio' } }))
        return
      }

      const msgs = (jsonBody?.messages as Array<{ content?: string }>) ?? []
      const sysText = String(msgs[0]?.content ?? '')
      const nonceMatch = sysText.match(/<call_([a-f0-9]{6})\b/)
      const nonce = nonceMatch?.[1]

      const content = nonce
        ? `Running tool.<call_${nonce} name="client_read_file"><arg name="path">index.ts</arg></call_${nonce}>`
        : 'Plain response'

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'chatcmpl_upstream',
          object: 'chat.completion',
          model: String(jsonBody?.model ?? 'gemini-2.5-pro-build'),
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        }),
      )
      return
    }
    res.writeHead(404)
    res.end('Not found')
  })

  await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()))
  const upstreamPort = (upstreamServer.address() as { port: number }).port

  const sidecar = createBuildSafeSidecar({
    upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
    dataDir: tmpDir,
    skipPacingSleep: true,
  })
  await sidecar.refresh()
  await new Promise<void>((resolve) => sidecar.server.listen(0, '127.0.0.1', () => resolve()))
  const proxyPort = (sidecar.server.address() as { port: number }).port
  const base = `http://127.0.0.1:${proxyPort}`

  try {
    // 1. HTML injection injects plugin CSS and loader.js cleanly
    const htmlRes = await fetch(`${base}/`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.ok(html.includes('/_build_safe_plugin/styles.css'))
    assert.ok(html.includes('/_build_safe_plugin/loader.js'))

    // 2. Cross-origin CSRF protection blocks forged PUT /api/build/config
    const csrfRes = await fetch(`${base}/api/build/config`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ enabled: true }),
    })
    assert.equal(csrfRes.status, 403)

    // 3. Enable Build Safe Mode, enroll Account B as dedicated Build-only, create build_only Coding Agent key
    const cfgRes = await fetch(`${base}/api/build/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        auto_quarantine_on_403: true,
      }),
    })
    assert.equal(cfgRes.status, 200)

    const accRes = await fetch(`${base}/api/build/accounts/acc_b`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ build_enabled: true, build_only: true }),
    })
    assert.equal(accRes.status, 200)

    const keyRes = await fetch(`${base}/api/build/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'OpenCode Key',
        scope: 'build_only',
        allow_coding_agent: true,
        agent_tool_mode: 'text_protocol',
      }),
    })
    assert.equal(keyRes.status, 201)
    const keyPayload = (await keyRes.json()) as { key: { key: string } }
    const buildSecret = keyPayload.key.key
    assert.ok(buildSecret.startsWith('bld_'))

    // 4. Verify upstream config received ephemeral pinning key & build_chat_models=true,
    //    AND browser GET /api/config through proxy hides bsm_internal_* keys!
    assert.equal(upstreamConfig.build_chat_models, true)
    assert.ok(String(upstreamConfig.proxy_api_key).includes('bsm_internal_acc_'))

    const browserCfgRes = await fetch(`${base}/api/config`)
    const browserCfg = (await browserCfgRes.json()) as Record<string, unknown>
    assert.ok(!String(browserCfg.proxy_api_key).includes('bsm_internal_'))
    assert.equal(browserCfg.proxy_api_key, 'std_upstream_key')

    // 5. /v1/models with build_only key returns -build and -build-agent variants
    const modelsRes = await fetch(`${base}/v1/models`, {
      headers: { Authorization: `Bearer ${buildSecret}` },
    })
    assert.equal(modelsRes.status, 200)
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> }
    assert.deepEqual(
      modelsJson.data.map((m) => m.id),
      ['gemini-2.5-pro-build', 'gemini-2.5-pro-build-agent'],
    )

    // 6. Coding Agent request rewrites -build-agent -> -build, pins Account B via internal key,
    //    and converts text_protocol XML call back to standard OpenAI tool_calls!
    const chatRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buildSecret}`,
      },
      body: JSON.stringify({
        model: 'gemini-2.5-pro-build-agent',
        messages: [{ role: 'user', content: 'Open index.ts' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'read_file',
              description: 'Read a file',
              parameters: { type: 'object', properties: { path: { type: 'string' } } },
            },
          },
        ],
      }),
    })
    assert.equal(chatRes.status, 200)
    const chatJson = (await chatRes.json()) as {
      choices: Array<{
        finish_reason: string
        message: { content: string; tool_calls?: Array<{ function: { name: string } }> }
      }>
    }
    assert.equal(chatJson.choices[0]?.finish_reason, 'tool_calls')
    assert.equal(chatJson.choices[0]?.message.tool_calls?.[0]?.function.name, 'read_file')

    const forwarded = capturedUpstreamRequests.at(-1)!
    assert.equal(forwarded.body?.model, 'gemini-2.5-pro-build')
    assert.equal(forwarded.body?.tools, undefined)
    assert.ok(forwarded.apiKey.startsWith('bsm_internal_acc_'))

    // 7. Upstream HTTP 403 triggers auto-quarantine on Account B
    forceNextChatStatus = 403
    const qRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buildSecret}`,
      },
      body: JSON.stringify({
        model: 'gemini-2.5-pro-build',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })
    assert.equal(qRes.status, 403)

    const stateRes = await fetch(`${base}/api/build/state`)
    const state = (await stateRes.json()) as {
      accounts: Array<{ account_id: string; quarantined: boolean }>
    }
    const accB = state.accounts.find((a) => a.account_id === 'acc_b')
    assert.equal(accB?.quarantined, true)
  } finally {
    await sidecar.close()
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// Verify BuildGuardStore persistence writes with atomic 0600 permissions
test('BuildGuardStore persists state atomically with restricted file permissions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsm-store-'))
  try {
    const store = new BuildGuardStore(tmpDir)
    store.updateConfig({ enabled: true })
    const filePath = path.join(tmpDir, 'build-safe-mode.json')
    assert.ok(fs.existsSync(filePath))
    const mode = fs.statSync(filePath).mode & 0o777
    if (process.platform !== 'win32') {
      assert.equal(mode, 0o600)
    }

    const reloaded = new BuildGuardStore(tmpDir)
    assert.equal(reloaded.getConfig().enabled, true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Anthropic SSE text_protocol converts streamed XML tool calls to tool_use events and stop_reason', () => {
  const rewritten = rewriteRequestForTextProtocol(
    'anthropic',
    {
      model: 'gemini-2.5-pro-build-agent',
      messages: [{ role: 'user', content: 'List files' }],
      tools: [
        {
          name: 'list_files',
          description: 'List files in dir',
          input_schema: {
            type: 'object',
            properties: { dir: { type: 'string' } },
            required: ['dir'],
          },
        },
      ],
    },
    'bld_anth_key',
  )
  assert.ok(rewritten.context)
  const aliased = rewritten.context.aliases.aliasFor('list_files')
  const nonce = rewritten.context.nonce

  const transformer = new TextProtocolSseTransformer(rewritten.context)
  const stream =
    `event: content_block_start\r\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\r\n\r\n` +
    `event: content_block_delta\r\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `Checking.<call_${nonce} name="${aliased}">` } })}\r\n\r\n` +
    `event: content_block_delta\r\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `<arg name="dir">src</arg></call_${nonce}>` } })}\r\n\r\n` +
    `event: content_block_stop\r\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\r\n\r\n` +
    `event: message_delta\r\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\r\n\r\n`

  const out = transformer.pushChunk(stream) + transformer.finish()
  assert.ok(out.includes('"type":"tool_use"'))
  assert.ok(out.includes('"name":"list_files"'))
  assert.ok(out.includes('"partial_json":"{\\"dir\\":\\"src\\"}"'))
  assert.ok(out.includes('"stop_reason":"tool_use"'))
})

test('stripWebSearchFromPayload removes Gemini googleSearch and OpenAI web_search tools', () => {
  const geminiCleaned = stripWebSearchFromPayload('gemini', {
    tools: [{ googleSearch: {} }, { functionDeclarations: [{ name: 'read_file' }] }],
  })
  assert.equal((geminiCleaned.tools as unknown[]).length, 1)

  const openaiCleaned = stripWebSearchFromPayload('openai_chat', {
    tools: [{ type: 'web_search_preview' }, { type: 'function', function: { name: 'read_file' } }],
  })
  assert.equal((openaiCleaned.tools as unknown[]).length, 1)
})

test('Regression: Playground auth in Standby, PUT /api/config re-sync, slot reservation & malformed circuit breaker', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsm-reg-'))
  const upstreamConfig: Record<string, unknown> = {
    proxy_api_key: 'std_upstream_key',
    api_key_accounts: '',
    build_chat_models: false,
  }
  const upstreamAccounts = [
    { id: 'acc_a', label: 'Account A', enabled: true, state: 'ready' },
    { id: 'acc_b', label: 'Account B', enabled: true, state: 'ready' },
  ]
  let returnMalformed = false

  const upstreamServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const jsonBody = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : null

    if (url.pathname === '/api/auth/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ authenticated: true, enabled: false }))
      return
    }
    if (url.pathname === '/api/accounts') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ accounts: upstreamAccounts }))
      return
    }
    if (url.pathname === '/api/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', methods: ['generateContent'] }] }))
      return
    }
    if (url.pathname === '/api/control/start' && req.method === 'POST') {
      const origin = String(req.headers.origin ?? '')
      const expectedOrigin = `http://${req.headers.host}`
      if (origin && origin !== expectedOrigin) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              code: 'control_plane_origin_forbidden',
              message: 'Control plane requires a same-origin browser request',
            },
          }),
        )
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (url.pathname === '/api/config' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(upstreamConfig))
      return
    }
    if (url.pathname === '/api/config' && req.method === 'PUT') {
      Object.assign(upstreamConfig, jsonBody ?? {})
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(upstreamConfig))
      return
    }
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      const auth = String(req.headers.authorization ?? '')
      const key = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      const allowedKeys = String(upstreamConfig.proxy_api_key ?? '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
      if (!allowedKeys.includes(key)) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Unauthorized key in upstream' } }))
        return
      }
      const content = returnMalformed ? 'MALFORMED_FUNCTION_CALL' : 'ok'
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'chatcmpl_reg',
          object: 'chat.completion',
          model: String(jsonBody?.model ?? 'gemini-2.5-pro'),
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        }),
      )
      return
    }
    res.writeHead(404)
    res.end('Not found')
  })

  await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()))
  const upstreamPort = (upstreamServer.address() as { port: number }).port

  const sidecar = createBuildSafeSidecar({
    upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
    dataDir: tmpDir,
    skipPacingSleep: true,
  })
  await sidecar.refresh()
  await new Promise<void>((resolve) => sidecar.server.listen(0, '127.0.0.1', () => resolve()))
  const proxyPort = (sidecar.server.address() as { port: number }).port
  const base = `http://127.0.0.1:${proxyPort}`

  try {
    // 1. Playground request in Standby MUST pass upstream auth with user's standard key (not unregistered bsm_internal_pg_)
    const pgRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer std_upstream_key',
      },
      body: JSON.stringify({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(pgRes.status, 200, 'Playground request in Standby must not fail with 401')

    // 2. Enable Build, opt-in acc_b, create key
    await fetch(`${base}/api/build/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, auto_quarantine_malformed_threshold: 2 }),
    })
    await fetch(`${base}/api/build/accounts/acc_b`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ build_enabled: true, build_only: false }),
    })
    const keyRes = await fetch(`${base}/api/build/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Reg Key', scope: 'hybrid', allow_coding_agent: false }),
    })
    const { key } = (await keyRes.json()) as { key: { key: string } }

    // 3. Operator saving /api/config or clicking Start Service via browser (with proxy Origin) works cleanly,
    //    while cross-origin POST /api/control/start is blocked with 403
    const startOk = await fetch(`${base}/api/control/start`, {
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${proxyPort}`,
        Origin: `http://127.0.0.1:${proxyPort}`,
        Referer: `http://127.0.0.1:${proxyPort}/`,
      },
    })
    assert.equal(startOk.status, 200, 'Same-origin POST /api/control/start must succeed through proxy')

    const startEvil = await fetch(`${base}/api/control/start`, {
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${proxyPort}`,
        Origin: 'https://evil.example.com',
      },
    })
    assert.equal(startEvil.status, 403, 'Cross-origin POST /api/control/start must be blocked with 403')

    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proxy_api_key: 'std_upstream_key', api_key_accounts: '' }),
    })
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(
      String(upstreamConfig.proxy_api_key).includes('bsm_internal_acc_'),
      'Internal pinning keys must be restored after browser PUT /api/config',
    )

    // 4. Two consecutive malformed_function_call responses MUST trigger auto-quarantine (threshold=2)
    returnMalformed = true
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
        body: JSON.stringify({ model: 'gemini-2.5-pro-build', messages: [{ role: 'user', content: `m${i}` }] }),
      })
      assert.equal(r.status, 200)
    }
    const stateRes = await fetch(`${base}/api/build/state`)
    const state = (await stateRes.json()) as { accounts: Array<{ account_id: string; quarantined: boolean }> }
    assert.equal(state.accounts.find((a) => a.account_id === 'acc_b')?.quarantined, true)
  } finally {
    await sidecar.close()
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
