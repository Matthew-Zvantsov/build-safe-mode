import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BuildGuardStore,
  evaluateBuildGuard,
  filterVisibleModelsForClient,
  isDiscoveryPlaceholderKey,
  normalizeAgentToolMode,
  parseModelAndRoute,
  resolveApiKeyAuth,
  type AgentToolMode,
  type BuildGuardConfig,
  type BuildKeyScope,
  type BuildStateSnapshot,
  type SimpleModel,
} from './guard.ts'
import {
  detectWireProtocol,
  rewriteRequestForTextProtocol,
  stripClientToolsFromPayload,
  stripWebSearchFromPayload,
  TextProtocolSseTransformer,
  transformNonStreamResponseForTextProtocol,
  type TextProtocolRewriteContext,
} from './text-protocol.ts'
import { McpBridgeRegistry } from './mcp-bridge.ts'
import { sanitizeUpstreamConfigForBrowser, UpstreamCoordinator } from './upstream-sync.ts'
import {
  generateBuildClientSnippet,
  type BuildAddressingMode,
  type BuildClientId,
} from './client-snippets.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public')

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

export interface SidecarPluginOptions {
  upstreamUrl: string
  dataDir?: string
  runtimeDir?: string
  adminUsername?: string
  adminPassword?: string
  fallbackStandardKeys?: string
  /** Trust X-Forwarded-Host header for same-origin CSRF checks (only behind a reverse proxy) */
  trustProxy?: boolean
  /** Optional hook to disable real sleep in pacing during fast automated tests */
  skipPacingSleep?: boolean
}

export interface SidecarPluginInstance {
  server: http.Server
  store: BuildGuardStore
  coordinator: UpstreamCoordinator
  mcpBridge: McpBridgeRegistry
  refresh: () => Promise<void>
  close: () => Promise<void>
}

function sendJSON(res: ServerResponse, status: number, data: unknown): void {
  const payload = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function checkSameOrigin(req: IncomingMessage, trustProxy = false): boolean {
  const secFetch = req.headers['sec-fetch-site']
  if (secFetch === 'cross-site') return false
  const originHeader = req.headers.origin
  if (!originHeader || typeof originHeader !== 'string') return true
  try {
    const parsed = new URL(originHeader)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const rawHost = trustProxy
      ? String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '')
      : String(req.headers.host ?? '')
    const expectedHost = rawHost.split(',')[0]!.trim().toLowerCase()
    return parsed.host.toLowerCase() === expectedHost
  } catch {
    return false
  }
}

async function readBody(req: IncomingMessage, maxBytes = 16 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    total += buf.length
    if (total > maxBytes) {
      throw new Error('Request payload exceeds limit')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function extractApiKeyCandidates(req: IncomingMessage, url: URL): string[] {
  const authHeader = String(req.headers.authorization ?? '').trim()
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : ''
  const rawAuth = !bearer && authHeader && !authHeader.includes(' ') ? authHeader : ''
  return [
    String(req.headers['x-goog-api-key'] ?? '').trim(),
    String(req.headers['x-api-key'] ?? '').trim(),
    String(req.headers['api-key'] ?? '').trim(),
    bearer,
    rawAuth,
    (url.searchParams.get('key') ?? '').trim(),
  ].filter(Boolean)
}

function hasClientToolsInBody(body: Record<string, unknown>): boolean {
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    // Check if Gemini tools array has any functionDeclarations
    const hasGeminiFuncs = body.tools.some(
      (t) =>
        t &&
        typeof t === 'object' &&
        Array.isArray((t as Record<string, unknown>).functionDeclarations) &&
        ((t as Record<string, unknown>).functionDeclarations as unknown[]).length > 0,
    )
    const hasNonGemini = body.tools.some(
      (t) =>
        t &&
        typeof t === 'object' &&
        ('function' in (t as object) || 'input_schema' in (t as object) || 'name' in (t as object)),
    )
    if (hasGeminiFuncs || hasNonGemini) return true
  }
  if (Array.isArray(body.functions) && body.functions.length > 0) return true
  return false
}

function extractModelFromRequest(pathname: string, body: Record<string, unknown> | null): string {
  const geminiMatch = pathname.match(/\/models\/([^/:]+)(?::[a-zA-Z]+)?$/)
  if (geminiMatch?.[1]) return decodeURIComponent(geminiMatch[1])
  if (body && typeof body.model === 'string') return body.model
  return ''
}

function rewriteModelForUpstream(
  requestedModel: string,
  profile: 'playground' | 'safe_chat' | 'coding_agent',
  baseModel: string,
  thinkingSuffix: string,
): string {
  if (profile === 'playground') return requestedModel
  // Unmodified upstream AIStudio2API understands `<baseModel>-build` (plus optional thinking suffix),
  // never `-build-agent`.
  const hadPrefix = requestedModel.startsWith('models/')
  const target = `${baseModel}-build${thinkingSuffix}`
  return hadPrefix ? `models/${target}` : target
}

function sleepAbortable(ms: number, req: IncomingMessage): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve(true)
    }, ms)
    const onClose = () => {
      clearTimeout(timer)
      cleanup()
      resolve(false)
    }
    const cleanup = () => {
      req.off('close', onClose)
    }
    req.once('close', onClose)
  })
}

function isDataPlanePath(pathname: string): boolean {
  return (
    pathname.startsWith('/v1/') ||
    pathname === '/v1' ||
    pathname.startsWith('/v1beta/') ||
    pathname === '/v1beta' ||
    pathname.startsWith('/build/v1/') ||
    pathname === '/build/v1' ||
    pathname.startsWith('/build/v1beta/') ||
    pathname === '/build/v1beta' ||
    pathname.startsWith('/build/agent/v1/') ||
    pathname === '/build/agent/v1' ||
    pathname.startsWith('/build/agent/v1beta/') ||
    pathname === '/build/agent/v1beta'
  )
}

function isModelsCatalogPath(strippedPathname: string): boolean {
  return strippedPathname === '/v1/models' || strippedPathname === '/v1beta/models'
}

function injectPluginIntoHtml(html: string): string {
  const cssTag = '<link rel="stylesheet" href="/_build_safe_plugin/styles.css" />'
  const scriptTag = '<script type="module" src="/_build_safe_plugin/loader.js"></script>'
  let out = html
  if (!out.includes('/_build_safe_plugin/styles.css')) {
    if (out.includes('</head>')) {
      out = out.replace('</head>', `  ${cssTag}\n</head>`)
    } else {
      out = `${cssTag}\n${out}`
    }
  }
  if (!out.includes('/_build_safe_plugin/loader.js')) {
    if (out.includes('</body>')) {
      out = out.replace('</body>', `  ${scriptTag}\n</body>`)
    } else {
      out = `${out}\n${scriptTag}`
    }
  }
  return out
}

function filterResponseHeaders(
  headers: Headers,
  dropContentLength = false,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {}
  const wasEncoded = headers.has('content-encoding')
  headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (
      lower === 'transfer-encoding' ||
      lower === 'connection' ||
      lower === 'keep-alive' ||
      lower === 'content-encoding' ||
      lower === 'set-cookie'
    ) {
      return
    }
    if ((dropContentLength || wasEncoded) && lower === 'content-length') return
    out[key] = value
  })
  const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
  if (setCookies.length > 0) {
    out['set-cookie'] = setCookies
  }
  return out
}

function buildForwardHeaders(
  req: IncomingMessage,
  opts?: {
    overrideApiKey?: string
    forceIdentityEncoding?: boolean
    rewriteOriginTo?: string
  },
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'content-length' ||
      lower === 'transfer-encoding'
    ) {
      continue
    }
    if (opts?.forceIdentityEncoding && lower === 'accept-encoding') {
      continue
    }
    out[key] = Array.isArray(value) ? value.join(', ') : value
  }
  if (opts?.rewriteOriginTo) {
    try {
      const targetOrigin = new URL(opts.rewriteOriginTo).origin
      if (out.origin) out.origin = targetOrigin
      if (out.referer) {
        const refUrl = new URL(out.referer)
        out.referer = `${targetOrigin}${refUrl.pathname}${refUrl.search}`
      }
    } catch {
      // ignore invalid URL
    }
  }
  if (opts?.forceIdentityEncoding) {
    out['accept-encoding'] = 'identity'
  }
  if (opts?.overrideApiKey) {
    delete out['x-goog-api-key']
    delete out['x-api-key']
    delete out['api-key']
    out['authorization'] = `Bearer ${opts.overrideApiKey}`
  }
  return out
}

function detectFailureKind(
  status: number,
  bodySample: string,
): 'http_403' | 'verification_required' | 'malformed_function_call' | 'waa_error' | null {
  const lower = bodySample.toLowerCase()
  if (
    lower.includes('verification') &&
    (lower.includes('google') || lower.includes('verify your identity') || lower.includes('captcha'))
  ) {
    return 'verification_required'
  }
  if (status === 403) return 'http_403'
  if (lower.includes('malformed_function_call') || lower.includes('malformed function call')) {
    return 'malformed_function_call'
  }
  if (lower.includes('waa') && (status >= 500 || lower.includes('error'))) {
    return 'waa_error'
  }
  return null
}

export function createBuildSafeSidecar(options: SidecarPluginOptions): SidecarPluginInstance {
  const store = new BuildGuardStore(options.dataDir ?? '')
  const coordinator = new UpstreamCoordinator({
    upstreamUrl: options.upstreamUrl,
    adminUsername: options.adminUsername,
    adminPassword: options.adminPassword,
    runtimeDir: options.runtimeDir,
    fallbackStandardKeys: options.fallbackStandardKeys,
  })
  const mcpBridge = new McpBridgeRegistry()
  const sseClients = new Set<ServerResponse>()

  const getSnapshot = (): BuildStateSnapshot =>
    store.snapshot(coordinator.getAccounts(), {
      mode: 'sidecar',
      upstream_connected: coordinator.isConnected,
      upstream_url: coordinator.baseUrl,
      account_pinning_active: coordinator.isPinningActive,
      runtime_applet_reset_available: coordinator.hasRuntimeAppletReset,
    })

  const broadcastBuildState = (): void => {
    const payload = `data: ${JSON.stringify({ type: 'build', data: getSnapshot() })}\n\n`
    for (const res of sseClients) {
      try {
        res.write(payload)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  const syncUpstream = async (force = false): Promise<void> => {
    await coordinator.refreshFromUpstream()
    const cfg = store.getConfig()
    const states = store.getAccountStates(coordinator.getAccounts())
    await coordinator.syncRoutingPolicies(cfg.enabled, states, force)
  }

  store.subscribe(() => {
    broadcastBuildState()
  })

  // Periodic background sync with upstream accounts/config
  const syncTimer = setInterval(() => {
    void syncUpstream()
  }, 15_000)
  syncTimer.unref()

  // Initial sync on boot
  void syncUpstream()

  async function serveStaticPluginAsset(
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    if (!pathname.startsWith('/_build_safe_plugin')) return false
    let decodedRel: string
    try {
      decodedRel = decodeURIComponent(pathname.slice('/_build_safe_plugin'.length) || '/')
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Invalid plugin asset path')
      return true
    }
    if (decodedRel.includes('\0') || decodedRel.includes('..')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden plugin asset path')
      return true
    }
    const targetRel = decodedRel === '/' ? 'standalone.html' : decodedRel.replace(/^\/+/, '')
    const resolved = path.resolve(PUBLIC_DIR, targetRel)
    if (
      !resolved.startsWith(PUBLIC_DIR + path.sep) ||
      !fs.existsSync(resolved) ||
      !fs.statSync(resolved).isFile()
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Plugin asset not found')
      return true
    }
    const ext = path.extname(resolved).toLowerCase()
    const content = fs.readFileSync(resolved)
    res.writeHead(200, {
      'Content-Type': STATIC_MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    })
    res.end(content)
    return true
  }

  async function handleControlPlaneBuild(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const pathname = url.pathname
    if (!pathname.startsWith('/api/build')) return false
    const method = req.method ?? 'GET'

    // Verify browser admin session via upstream
    const authed = await coordinator.verifyBrowserAdminSession(req.headers)
    if (!authed) {
      sendJSON(res, 401, {
        error: { code: 'admin_auth_required', message: 'Admin authentication required.' },
      })
      return true
    }

    if (method !== 'GET' && !checkSameOrigin(req, Boolean(options.trustProxy))) {
      sendJSON(res, 403, {
        error: {
          code: 'control_plane_origin_forbidden',
          message: 'Control plane requires a same-origin browser request.',
        },
      })
      return true
    }

    if (pathname === '/api/build/state' && method === 'GET') {
      await syncUpstream()
      sendJSON(res, 200, getSnapshot())
      return true
    }

    if (pathname === '/api/build/config' && method === 'PUT') {
      const raw = await readBody(req)
      const patch = (raw.length ? JSON.parse(raw.toString('utf8')) : {}) as Partial<BuildGuardConfig>
      const result = store.updateConfig(patch)
      if (!result.ok) {
        sendJSON(res, 400, { error: { code: 'invalid_build_config', message: result.message } })
        return true
      }
      await syncUpstream()
      sendJSON(res, 200, getSnapshot())
      return true
    }

    const accMatch = pathname.match(/^\/api\/build\/accounts\/([^/]+)$/)
    if (accMatch && method === 'PUT') {
      await coordinator.refreshFromUpstream()
      const id = decodeURIComponent(accMatch[1]!)
      const acc = coordinator.getAccounts().find((a) => a.id === id)
      if (!acc) {
        sendJSON(res, 404, { error: { code: 'not_found', message: 'Account not found.' } })
        return true
      }
      const raw = await readBody(req)
      const body = (raw.length ? JSON.parse(raw.toString('utf8')) : {}) as {
        build_enabled?: boolean
        build_only?: boolean
      }
      store.updateAccountPolicy(acc, body)
      await syncUpstream()
      sendJSON(res, 200, getSnapshot())
      return true
    }

    const rotateMatch = pathname.match(/^\/api\/build\/accounts\/([^/]+)\/rotate-applet$/)
    if (rotateMatch && method === 'POST') {
      await coordinator.refreshFromUpstream()
      const id = decodeURIComponent(rotateMatch[1]!)
      const acc = coordinator.getAccounts().find((a) => a.id === id)
      if (!acc) {
        sendJSON(res, 404, { error: { code: 'not_found', message: 'Account not found.' } })
        return true
      }
      const runtimeCleared = coordinator.tryClearUpstreamAppletCache(id)
      const rotated = store.rotateApplet(acc, { runtimeCleared })
      if (!rotated.ok) {
        sendJSON(res, rotated.status, {
          error: { code: rotated.code, message: rotated.message },
        })
        return true
      }
      sendJSON(res, 200, getSnapshot())
      return true
    }

    const clearQMatch = pathname.match(/^\/api\/build\/accounts\/([^/]+)\/clear-quarantine$/)
    if (clearQMatch && method === 'POST') {
      await coordinator.refreshFromUpstream()
      const id = decodeURIComponent(clearQMatch[1]!)
      const acc = coordinator.getAccounts().find((a) => a.id === id)
      if (!acc) {
        sendJSON(res, 404, { error: { code: 'not_found', message: 'Account not found.' } })
        return true
      }
      store.clearQuarantine(acc)
      await syncUpstream()
      sendJSON(res, 200, getSnapshot())
      return true
    }

    if (pathname === '/api/build/keys' && method === 'POST') {
      await coordinator.refreshFromUpstream()
      const raw = await readBody(req)
      const body = (raw.length ? JSON.parse(raw.toString('utf8')) : {}) as {
        name?: string
        scope?: BuildKeyScope
        allow_coding_agent?: boolean
        agent_tool_mode?: AgentToolMode
        mcp_bridge_url?: string
        allow_web_search?: boolean
        allowed_accounts?: string[]
      }
      const validIds = new Set(coordinator.getAccounts().map((a) => a.id))
      const created = store.createKey(body, validIds)
      if (!created.ok) {
        sendJSON(res, 400, { error: { code: 'invalid_build_key', message: created.message } })
        return true
      }
      sendJSON(res, 201, { key: created.key, state: getSnapshot() })
      return true
    }

    const keyMatch = pathname.match(/^\/api\/build\/keys\/([^/]+)$/)
    if (keyMatch) {
      const id = decodeURIComponent(keyMatch[1]!)
      if (method === 'PUT') {
        await coordinator.refreshFromUpstream()
        const raw = await readBody(req)
        const body = (raw.length ? JSON.parse(raw.toString('utf8')) : {}) as {
          name?: string
          scope?: BuildKeyScope
          allow_coding_agent?: boolean
          agent_tool_mode?: AgentToolMode
          mcp_bridge_url?: string
          allow_web_search?: boolean
          enabled?: boolean
          allowed_accounts?: string[]
        }
        const validIds = new Set(coordinator.getAccounts().map((a) => a.id))
        const updated = store.updateKey(id, body, validIds)
        if (!updated.ok) {
          sendJSON(res, updated.status, {
            error: { code: updated.code, message: updated.message },
          })
          return true
        }
        sendJSON(res, 200, { key: updated.key, state: getSnapshot() })
        return true
      }
      if (method === 'DELETE') {
        if (!store.deleteKey(id)) {
          sendJSON(res, 404, {
            error: { code: 'build_key_not_found', message: 'Build API key not found.' },
          })
          return true
        }
        sendJSON(res, 200, getSnapshot())
        return true
      }
    }

    if (pathname === '/api/build/events' && method === 'DELETE') {
      store.clearEvents()
      sendJSON(res, 200, getSnapshot())
      return true
    }

    if (pathname === '/api/build/snippet' && method === 'POST') {
      const raw = await readBody(req)
      const body = (raw.length ? JSON.parse(raw.toString('utf8')) : {}) as {
        client?: BuildClientId
        addressing?: BuildAddressingMode
        origin?: string
        key_id?: string
        base_model?: string
      }
      const key = body.key_id ? store.getKeyById(body.key_id) : undefined
      const snippet = generateBuildClientSnippet({
        client: body.client ?? 'opencode',
        addressing: body.addressing ?? 'unified_suffix',
        origin: body.origin || `http://${req.headers.host ?? '127.0.0.1:2080'}`,
        apiKey: key?.key ?? '',
        baseModel: body.base_model ?? 'gemini-2.5-pro',
        scope: key?.scope ?? 'hybrid',
        allowCodingAgent: key?.allow_coding_agent ?? false,
        agentToolMode: key?.agent_tool_mode ?? 'text_protocol',
      })
      sendJSON(res, 200, snippet)
      return true
    }

    if (pathname === '/api/build/test-route' && method === 'POST') {
      await coordinator.refreshFromUpstream()
      const raw = await readBody(req)
      const body = (raw.length ? JSON.parse(raw.toString('utf8')) : {}) as {
        key_id?: string
        pathname?: string
        model?: string
        has_client_tools?: boolean
      }
      const cfg = store.getConfig()
      const keys = store.getKeys()
      const targetKey = body.key_id ? store.getKeyById(body.key_id) : undefined
      const targetPath = String(body.pathname ?? '/v1/models')
      const targetModel = String(body.model ?? 'gemini-2.5-pro-build')
      const stdKeys = coordinator.getUserStandardApiKeys()
      const auth = targetKey
        ? resolveApiKeyAuth([targetKey.key], stdKeys, keys, cfg.enabled)
        : resolveApiKeyAuth([], stdKeys, keys, cfg.enabled)
      const visible = filterVisibleModelsForClient(coordinator.getModels(), auth, targetPath, cfg)
      const route = parseModelAndRoute(targetPath, targetModel)
      const accountStates = store.getAccountStates(coordinator.getAccounts())
      const decision = evaluateBuildGuard({
        route,
        auth,
        config: cfg,
        accounts: accountStates,
        hasClientTools: Boolean(body.has_client_tools),
        contextBytes: 4096,
        nowMs: Date.now(),
      })
      store.appendEvent(
        decision.allowed ? 'info' : 'warn',
        decision.eventKind ?? 'profile',
        decision.allowed
          ? `Route test passed: ${targetModel} -> ${route.profile} via ${decision.accountLabel ?? 'Playground'}.`
          : `Route test blocked (${decision.code}): ${decision.message}`,
        {
          account_id: decision.accountId,
          account_label: decision.accountLabel,
          key_name: targetKey?.name,
          profile: route.profile,
        },
      )
      broadcastBuildState()
      sendJSON(res, 200, {
        route,
        auth_scope: auth.ok ? (auth.keyKind ?? 'open') : 'unauthorized',
        visible_models: visible.map((m) => m.id),
        decision,
      })
      return true
    }

    sendJSON(res, 404, { error: { code: 'not_found', message: 'Unknown Build Safe Mode endpoint.' } })
    return true
  }

  async function handleSseMultiplex(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const abortCtrl = new AbortController()
    req.on('close', () => {
      sseClients.delete(res)
      abortCtrl.abort()
    })

    const upstreamRes = await fetch(`${coordinator.baseUrl}/api/events`, {
      headers: buildForwardHeaders(req, { forceIdentityEncoding: true }),
      signal: abortCtrl.signal,
    }).catch(() => null)

    if (!upstreamRes || !upstreamRes.ok || !upstreamRes.body) {
      res.writeHead(upstreamRes?.status ?? 502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'upstream_unavailable', message: 'Upstream SSE unavailable.' } }))
      return
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    sseClients.add(res)

    // Immediately emit current Build Safe Mode snapshot
    await syncUpstream()
    res.write(`data: ${JSON.stringify({ type: 'build', data: getSnapshot() })}\n\n`)

    const reader = upstreamRes.body.getReader()
    const decoder = new TextDecoder()
    let lineBuf = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const text = decoder.decode(value, { stream: true })
        res.write(text)
        // Sniff upstream account/model updates to keep sidecar cache fresh
        lineBuf += text
        let idx: number
        while ((idx = lineBuf.indexOf('\n\n')) >= 0) {
          const frame = lineBuf.slice(0, idx)
          lineBuf = lineBuf.slice(idx + 2)
          if (frame.includes('"type":"accounts"') || frame.includes('"type":"models"')) {
            void syncUpstream().then(broadcastBuildState)
          }
        }
      }
    } catch {
      // client closed or upstream restarted
    } finally {
      sseClients.delete(res)
      try {
        res.end()
      } catch {
        // already ended
      }
    }
  }

  async function handleDataPlane(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = req.method ?? 'GET'
    const rawPathname = url.pathname
    const initialRoute = parseModelAndRoute(rawPathname, '')
    const cfg = store.getConfig()
    const keys = store.getKeys()
    const stdKeys = coordinator.getUserStandardApiKeys()
    const candidates = extractApiKeyCandidates(req, url)

    // Handle /models catalog requests directly with Build scope filtering
    if (method === 'GET' && isModelsCatalogPath(initialRoute.strippedPathname)) {
      await coordinator.refreshFromUpstream()
      const hasOnlyPlaceholder =
        candidates.length > 0 && candidates.every((c) => isDiscoveryPlaceholderKey(c))
      const isPublicDiscovery =
        coordinator.getPublicModelsList() && (candidates.length === 0 || hasOnlyPlaceholder)

      let auth = resolveApiKeyAuth(candidates, stdKeys, keys, cfg.enabled)
      if (!auth.ok && isPublicDiscovery) {
        auth = { ok: true, keyKind: 'open' }
      }
      if (!auth.ok) {
        sendJSON(res, auth.status ?? 401, {
          error: { code: auth.code ?? 'invalid_api_key', message: auth.message },
        })
        return
      }

      const visible: SimpleModel[] = isPublicDiscovery && initialRoute.viaPrefix === 'none'
        ? coordinator
            .getModels()
            .filter((m) => !m.id.endsWith('-build') && !m.id.endsWith('-build-agent'))
        : filterVisibleModelsForClient(coordinator.getModels(), auth, rawPathname, cfg)

      if (initialRoute.strippedPathname === '/v1beta/models') {
        sendJSON(res, 200, {
          models: visible.map((m) => ({
            name: `models/${m.id}`,
            displayName: m.name,
            description: m.description ?? '',
            supportedGenerationMethods: m.methods ?? ['generateContent'],
          })),
        })
        return
      }

      sendJSON(res, 200, {
        object: 'list',
        data: visible.map((m) => ({
          id: m.id,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'google-ai-studio',
          display_name: m.name,
        })),
      })
      return
    }

    // All other Data Plane calls (chat/completions, responses, messages, generateContent, countTokens)
    const auth = resolveApiKeyAuth(candidates, stdKeys, keys, cfg.enabled)
    if (!auth.ok) {
      store.appendEvent('warn', 'auth', `Rejected request to ${rawPathname}: ${auth.message ?? auth.code}`)
      sendJSON(res, auth.status ?? 401, {
        error: { code: auth.code ?? 'invalid_api_key', message: auth.message },
      })
      return
    }

    const rawBodyBuf = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readBody(req)
    let jsonBody: Record<string, unknown> | null = null
    if (rawBodyBuf.length > 0 && String(req.headers['content-type'] ?? '').includes('json')) {
      try {
        jsonBody = JSON.parse(rawBodyBuf.toString('utf8')) as Record<string, unknown>
      } catch {
        jsonBody = null
      }
    }

    const requestedModel = extractModelFromRequest(initialRoute.strippedPathname, jsonBody)
    const route = parseModelAndRoute(rawPathname, requestedModel)
    const isBuildRoute = route.profile === 'safe_chat' || route.profile === 'coding_agent'

    await syncUpstream()

    if (!isBuildRoute && coordinator.isAllAccountsBuildOnly) {
      store.appendEvent(
        'warn',
        'quota',
        `Rejected Playground request to ${rawPathname}: all upstream accounts are marked Build-only.`,
        { key_name: auth.keyRecord?.name, profile: route.profile },
      )
      sendJSON(res, 503, {
        error: {
          code: 'all_accounts_build_only',
          message:
            'All upstream accounts are marked Build-only. Uncheck "Build Only" on at least one account to allow Playground traffic.',
        },
      })
      return
    }

    const accountStates = store.getAccountStates(coordinator.getAccounts())
    const hasTools = jsonBody ? hasClientToolsInBody(jsonBody) : false
    const nowMs = Date.now()

    const decision = evaluateBuildGuard({
      route,
      auth,
      config: cfg,
      accounts: accountStates,
      hasClientTools: hasTools,
      contextBytes: rawBodyBuf.length,
      nowMs,
    })

    if (!decision.allowed) {
      store.appendEvent(
        decision.eventSeverity ?? 'warn',
        decision.eventKind ?? 'profile',
        decision.message ?? `Blocked ${rawPathname} (${decision.code})`,
        {
          account_id: decision.accountId,
          account_label: decision.accountLabel,
          key_name: auth.keyRecord?.name,
          profile: route.profile,
        },
      )
      sendJSON(res, decision.status ?? 403, {
        error: { code: decision.code ?? 'build_guard_blocked', message: decision.message },
      })
      return
    }

    // Reserve account slot synchronously BEFORE pacing sleep to prevent parallel burst race conditions
    let rollbackSlot: (() => void) | null = null
    if (isBuildRoute && decision.accountId) {
      const effectiveWait = options.skipPacingSleep ? 0 : (decision.waitMs ?? 0)
      rollbackSlot = store.recordBuildRequest(
        decision.accountId,
        route.profile,
        auth.keyRecord?.id,
        nowMs,
        effectiveWait,
      )
      if (decision.shouldRotateApplet) {
        const acc = coordinator.getAccounts().find((a) => a.id === decision.accountId)
        if (acc) {
          const runtimeCleared = coordinator.tryClearUpstreamAppletCache(acc.id)
          store.rotateApplet(acc, { runtimeCleared })
        }
      }
    }

    // Wait for human-like pacing delay if needed
    if (isBuildRoute && decision.waitMs && decision.waitMs > 0 && !options.skipPacingSleep) {
      store.appendEvent(
        'info',
        'pacing',
        `Pacing Build request on ${decision.accountLabel} for ${Math.ceil(decision.waitMs / 1000)}s.`,
        {
          account_id: decision.accountId,
          account_label: decision.accountLabel,
          key_name: auth.keyRecord?.name,
          profile: route.profile,
        },
      )
      const ok = await sleepAbortable(decision.waitMs, req)
      if (!ok) {
        rollbackSlot?.()
        return
      }
    }

    // Prepare upstream path, model rewrite, tool stripping, web search filter, or text_protocol translation
    let upstreamPath = route.strippedPathname
    let outboundBodyBuf = rawBodyBuf
    let textProtoCtx: TextProtocolRewriteContext | null = null
    const wireFormat = detectWireProtocol(route.strippedPathname)

    if (isBuildRoute) {
      const upstreamModel = rewriteModelForUpstream(
        requestedModel,
        route.profile,
        route.baseModel,
        route.thinkingSuffix,
      )
      if (upstreamPath.includes('/models/') && requestedModel) {
        upstreamPath = upstreamPath.replace(
          `/models/${requestedModel.replace(/^models\//, '')}`,
          `/models/${upstreamModel.replace(/^models\//, '')}`,
        )
      }
      if (jsonBody) {
        let nextBody = structuredClone(jsonBody)
        if (typeof nextBody.model === 'string') {
          nextBody.model = upstreamModel
        }
        if (auth.keyRecord?.allow_web_search === false) {
          nextBody = stripWebSearchFromPayload(wireFormat, nextBody)
        }
        if (decision.stripClientTools) {
          nextBody = stripClientToolsFromPayload(wireFormat, nextBody)
          store.appendEvent(
            'info',
            'profile',
            `Stripped client tools on Safe Chat request (${requestedModel}).`,
            {
              account_id: decision.accountId,
              account_label: decision.accountLabel,
              key_name: auth.keyRecord?.name,
              profile: route.profile,
            },
          )
        } else if (route.profile === 'coding_agent' && hasTools && wireFormat) {
          const configuredMode = normalizeAgentToolMode(auth.keyRecord?.agent_tool_mode)
          // In pure sidecar mode, text_protocol works 100% natively without upstream ask_question.
          // If key is set to mcp_tunnel without upstream bridge hook, safely fall back to text_protocol.
          if (configuredMode === 'text_protocol' || configuredMode === 'mcp_tunnel') {
            const rewritten = rewriteRequestForTextProtocol(
              wireFormat,
              nextBody,
              auth.keyRecord?.key ?? candidates[0] ?? '',
            )
            nextBody = rewritten.body
            textProtoCtx = rewritten.context
            if (configuredMode === 'mcp_tunnel') {
              store.appendEvent(
                'info',
                'profile',
                `Sidecar auto-translated mcp_tunnel request via text_protocol on unmodified upstream (${decision.accountLabel}).`,
                {
                  account_id: decision.accountId,
                  account_label: decision.accountLabel,
                  key_name: auth.keyRecord?.name,
                  profile: route.profile,
                },
              )
            }
          }
        }
        outboundBodyBuf = Buffer.from(JSON.stringify(nextBody), 'utf8')
      }
    } else if (jsonBody && auth.keyRecord?.allow_web_search === false) {
      outboundBodyBuf = Buffer.from(
        JSON.stringify(stripWebSearchFromPayload(wireFormat, jsonBody)),
        'utf8',
      )
    }

    // Choose pinned internal upstream key so unmodified upstream routes strictly to our selected account
    let overrideApiKey: string | undefined
    if (isBuildRoute && decision.accountId) {
      overrideApiKey = coordinator.getInternalKeyForAccount(decision.accountId)
    } else if (!isBuildRoute) {
      // Playground request: only route via playground slot key when build_only isolation is active
      overrideApiKey = coordinator.getInternalPlaygroundKey()
      if (auth.keyRecord?.id) {
        store.recordKeyUsage(auth.keyRecord.id)
      }
    }
    if (!overrideApiKey && auth.keyRecord) {
      // Fallback when upstream has a standard PROXY_API_KEY configured
      const firstStd = stdKeys.split(',').map((k) => k.trim()).find(Boolean)
      if (firstStd) overrideApiKey = firstStd
    }

    const upstreamUrl = new URL(`${upstreamPath}${url.search}`, coordinator.baseUrl)
    if (overrideApiKey) {
      upstreamUrl.searchParams.delete('key')
    }

    const forwardHeaders = buildForwardHeaders(req, {
      overrideApiKey,
      forceIdentityEncoding: Boolean(textProtoCtx || isBuildRoute),
    })

    const upstreamAbort = new AbortController()
    const onClientAbort = () => {
      if (!res.writableEnded) upstreamAbort.abort()
    }
    res.once('close', onClientAbort)

    const upstreamRes = await fetch(upstreamUrl, {
      method,
      headers: forwardHeaders,
      body: method === 'GET' || method === 'HEAD' ? undefined : outboundBodyBuf,
      signal: upstreamAbort.signal,
    }).catch((err) => {
      if (upstreamAbort.signal.aborted) return null
      sendJSON(res, 502, {
        error: {
          code: 'upstream_unreachable',
          message: `Could not reach upstream AIStudio2API: ${err instanceof Error ? err.message : String(err)}`,
        },
      })
      return null
    })
    if (!upstreamRes) {
      res.off('close', onClientAbort)
      return
    }

    const contentType = upstreamRes.headers.get('content-type') ?? ''
    const isSse = contentType.includes('text/event-stream')

    // Non-streaming JSON or error response
    if (!isSse) {
      try {
        const respText = await upstreamRes.text()
        let hadFailure = false
        if (isBuildRoute && decision.accountId) {
          const failKind = detectFailureKind(upstreamRes.status, respText)
          if (failKind) {
            hadFailure = true
            store.recordUpstreamFailure(decision.accountId, failKind)
          }
        }
        if (textProtoCtx && upstreamRes.ok && contentType.includes('json')) {
          try {
            const parsed = JSON.parse(respText) as Record<string, unknown>
            const transformed = transformNonStreamResponseForTextProtocol(textProtoCtx, parsed)
            if (transformed.malformed && decision.accountId) {
              hadFailure = true
              store.recordUpstreamFailure(decision.accountId, 'malformed_function_call')
            } else if (!hadFailure && isBuildRoute && decision.accountId) {
              store.recordUpstreamSuccess(decision.accountId)
            }
            const outStr = JSON.stringify(transformed.body)
            const headers = filterResponseHeaders(upstreamRes.headers, true)
            headers['content-type'] = 'application/json; charset=utf-8'
            res.writeHead(upstreamRes.status, headers)
            res.end(outStr)
            return
          } catch {
            // fall through to verbatim response
          }
        }
        if (!hadFailure && upstreamRes.ok && isBuildRoute && decision.accountId) {
          store.recordUpstreamSuccess(decision.accountId)
        }
        const headers = filterResponseHeaders(upstreamRes.headers, true)
        res.writeHead(upstreamRes.status, headers)
        res.end(respText)
        return
      } finally {
        res.off('close', onClientAbort)
      }
    }

    // Streaming SSE response
    const headers = filterResponseHeaders(upstreamRes.headers, true)
    res.writeHead(upstreamRes.status, headers)
    if (!upstreamRes.body) {
      res.off('close', onClientAbort)
      res.end()
      return
    }

    const transformer = textProtoCtx ? new TextProtocolSseTransformer(textProtoCtx) : null
    const reader = upstreamRes.body.getReader()
    const decoder = new TextDecoder()
    let errorSample = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = decoder.decode(value, { stream: true })
        if (errorSample.length < 4096) errorSample += chunk
        if (transformer) {
          const out = transformer.pushChunk(chunk)
          if (out) res.write(out)
        } else {
          res.write(chunk)
        }
      }
      let hadFailure = false
      if (transformer) {
        const tail = transformer.finish()
        if (tail) res.write(tail)
        if (transformer.malformed && decision.accountId) {
          hadFailure = true
          store.recordUpstreamFailure(decision.accountId, 'malformed_function_call')
        }
      }
      if (isBuildRoute && decision.accountId) {
        const failKind = detectFailureKind(upstreamRes.status, errorSample)
        if (failKind) {
          hadFailure = true
          store.recordUpstreamFailure(decision.accountId, failKind)
        } else if (!hadFailure && upstreamRes.ok) {
          store.recordUpstreamSuccess(decision.accountId)
        }
      }
    } catch {
      // client aborted or upstream stream interrupted
    } finally {
      res.off('close', onClientAbort)
      res.end()
    }
  }

  async function proxyTransparent(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = req.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD' && !checkSameOrigin(req, Boolean(options.trustProxy))) {
      sendJSON(res, 403, {
        error: {
          code: 'control_plane_origin_forbidden',
          message: 'Control plane requires a same-origin browser request.',
        },
      })
      return
    }
    const isHtmlCandidate =
      method === 'GET' &&
      !url.pathname.startsWith('/api/') &&
      !url.pathname.startsWith('/assets/') &&
      !url.pathname.includes('.')

    const bodyBuf = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readBody(req)
    const upstreamUrl = new URL(`${url.pathname}${url.search}`, coordinator.baseUrl)
    const isConfigRoute = url.pathname === '/api/config'

    const upstreamRes = await fetch(upstreamUrl, {
      method,
      headers: buildForwardHeaders(req, {
        forceIdentityEncoding: isHtmlCandidate || isConfigRoute,
        rewriteOriginTo: coordinator.baseUrl,
      }),
      body: method === 'GET' || method === 'HEAD' ? undefined : bodyBuf,
      redirect: 'manual',
    }).catch((err) => {
      sendJSON(res, 502, {
        error: {
          code: 'upstream_unreachable',
          message: `Upstream AIStudio2API unreachable: ${err instanceof Error ? err.message : String(err)}`,
        },
      })
      return null
    })
    if (!upstreamRes) return

    const contentType = upstreamRes.headers.get('content-type') ?? ''

    // Sanitize /api/config so internal pinning keys stay hidden from browser Settings
    if (isConfigRoute && upstreamRes.ok && contentType.includes('json')) {
      const rawText = await upstreamRes.text()
      try {
        const parsed = JSON.parse(rawText) as Record<string, unknown>
        if (method === 'PUT') {
          // Force re-applying internal routing bindings after operator saves settings
          void syncUpstream(true)
        }
        const sanitized = sanitizeUpstreamConfigForBrowser(parsed)
        const headers = filterResponseHeaders(upstreamRes.headers, true)
        res.writeHead(upstreamRes.status, headers)
        res.end(JSON.stringify(sanitized))
        return
      } catch {
        const headers = filterResponseHeaders(upstreamRes.headers, true)
        res.writeHead(upstreamRes.status, headers)
        res.end(rawText)
        return
      }
    }

    // Inject Build Safe Mode UI loader into upstream Web Console HTML
    if (isHtmlCandidate && upstreamRes.ok && contentType.includes('text/html')) {
      const html = await upstreamRes.text()
      const injected = injectPluginIntoHtml(html)
      const headers = filterResponseHeaders(upstreamRes.headers, true)
      res.writeHead(upstreamRes.status, headers)
      res.end(injected)
      return
    }

    const headers = filterResponseHeaders(upstreamRes.headers, false)
    res.writeHead(upstreamRes.status, headers)
    if (!upstreamRes.body) {
      res.end()
      return
    }
    const reader = upstreamRes.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(Buffer.from(value))
      }
    } finally {
      res.end()
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      const pathname = url.pathname

      if (pathname === '/_build_safe_plugin/health') {
        sendJSON(res, 200, {
          status: 'ok',
          plugin: 'build-safe-mode',
          upstream_connected: coordinator.isConnected,
        })
        return
      }

      if (await serveStaticPluginAsset(res, pathname)) return

      if (pathname === '/internal/mcp-bridge') {
        await mcpBridge.handleHttp(req, res)
        return
      }

      if (await handleControlPlaneBuild(req, res, url)) return

      if (pathname === '/api/events' && (req.method ?? 'GET') === 'GET') {
        await handleSseMultiplex(req, res)
        return
      }

      if (isDataPlanePath(pathname)) {
        await handleDataPlane(req, res, url)
        return
      }

      await proxyTransparent(req, res, url)
    } catch (err) {
      if (!res.headersSent) {
        sendJSON(res, 500, {
          error: {
            code: 'plugin_internal_error',
            message: err instanceof Error ? err.message : 'Unexpected sidecar proxy error.',
          },
        })
      } else {
        res.end()
      }
    }
  })

  return {
    server,
    store,
    coordinator,
    mcpBridge,
    refresh: syncUpstream,
    close: async () => {
      clearInterval(syncTimer)
      for (const client of sseClients) {
        try {
          client.end()
        } catch {
          // ignore
        }
      }
      sseClients.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
