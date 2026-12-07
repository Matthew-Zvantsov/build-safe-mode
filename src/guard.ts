import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export type BuildPreset = 'maximum' | 'balanced' | 'custom'
export type BuildKeyScope = 'hybrid' | 'build_only'
export type BuildProfile = 'playground' | 'safe_chat' | 'coding_agent'
export type SafeChatToolPolicy = 'reject' | 'strip'
export type AgentToolMode = 'ask_question' | 'text_protocol' | 'mcp_tunnel'
export type BuildEventKind = 'pacing' | 'quota' | 'profile' | 'applet' | 'quarantine' | 'auth' | 'config'
export type BuildEventSeverity = 'info' | 'warn' | 'error'

export interface BuildGuardConfig {
  enabled: boolean
  strict_isolation: boolean
  preset: BuildPreset
  min_delay_sec: number
  jitter_sec: number
  hourly_limit_per_account: number
  daily_limit_per_account: number
  applet_rotate_trajectories: number
  applet_rotate_hours: number
  min_applet_create_interval_minutes: number
  agent_max_steps_per_5m: number
  max_context_kb_safe_chat: number
  max_context_kb_agent: number
  safe_chat_tool_policy: SafeChatToolPolicy
  auto_quarantine_on_403: boolean
  auto_quarantine_malformed_threshold: number
}

export interface UpstreamAccountSummary {
  id: string
  label: string
  enabled: boolean
  state: string
}

export interface BuildAccountState {
  account_id: string
  label: string
  account_enabled: boolean
  account_state: string
  build_enabled: boolean
  build_only: boolean
  quarantined: boolean
  quarantine_reason: string
  quarantined_at?: string
  requests_last_hour: number
  requests_today: number
  steps_last_5m: number
  last_build_request_at?: string
  next_ready_at?: string
  consecutive_failures: number
  applet_id: string
  applet_title: string
  applet_created_at?: string
  trajectories_count: number
  request_timestamps_ms?: number[]
  agent_step_timestamps_ms?: number[]
}

export interface BuildApiKey {
  id: string
  name: string
  key: string
  scope: BuildKeyScope
  allow_coding_agent: boolean
  agent_tool_mode: AgentToolMode
  mcp_bridge_url?: string
  allow_web_search: boolean
  enabled: boolean
  allowed_accounts: string[]
  created_at: string
  last_used_at?: string
  requests_today: number
}

export interface BuildSecurityEvent {
  id: string
  time: string
  severity: BuildEventSeverity
  kind: BuildEventKind
  account_id?: string
  account_label?: string
  key_name?: string
  profile?: BuildProfile
  message: string
}

export interface BuildStateSnapshot {
  config: BuildGuardConfig
  accounts: Omit<BuildAccountState, 'request_timestamps_ms' | 'agent_step_timestamps_ms'>[]
  keys: BuildApiKey[]
  events: BuildSecurityEvent[]
  plugin?: {
    mode: 'sidecar'
    upstream_connected: boolean
    upstream_url: string
    account_pinning_active: boolean
    runtime_applet_reset_available: boolean
  }
  summary: {
    opt_in_accounts: number
    ready_accounts: number
    quarantined_accounts: number
    build_only_accounts: number
    active_keys: number
    hybrid_keys: number
    build_only_keys: number
    requests_today: number
    daily_capacity: number
  }
}

export interface ParsedModelRoute {
  baseModel: string
  requestedModel: string
  profile: BuildProfile
  thinkingSuffix: string
  viaPrefix: 'none' | 'build_safe' | 'build_agent'
  viaSuffix: 'none' | 'build' | 'build_agent'
  strippedPathname: string
}

export interface AuthResolution {
  ok: boolean
  status?: number
  code?: string
  message?: string
  keyKind?: 'open' | 'standard' | 'hybrid' | 'build_only'
  keyRecord?: BuildApiKey
}

export interface GuardDecision {
  allowed: boolean
  status?: number
  code?: string
  message?: string
  accountId?: string
  accountLabel?: string
  waitMs?: number
  stripClientTools?: boolean
  shouldRotateApplet?: boolean
  rotatedAppletTitle?: string
  eventKind?: BuildEventKind
  eventSeverity?: BuildEventSeverity
}

export interface SimpleModel {
  id: string
  name: string
  description?: string
  methods: string[]
  capabilities?: Record<string, boolean>
  channels?: string[]
}

export const NATURAL_APPLET_TITLES: readonly string[] = [
  'Workspace Notes',
  'API Prototype',
  'Layout Sandbox',
  'Data Explorer',
  'UI Draft',
  'Spec Scratchpad',
  'Query Helper',
  'Component Lab',
  'Schema Workbench',
  'Docs Preview',
  'Draft Utility',
  'Style Inspector',
]

export const BUILD_PRESETS: Record<
  Exclude<BuildPreset, 'custom'>,
  Omit<BuildGuardConfig, 'enabled' | 'strict_isolation' | 'preset'>
> = {
  maximum: {
    min_delay_sec: 25,
    jitter_sec: 20,
    hourly_limit_per_account: 12,
    daily_limit_per_account: 45,
    applet_rotate_trajectories: 25,
    applet_rotate_hours: 12,
    min_applet_create_interval_minutes: 60,
    agent_max_steps_per_5m: 6,
    max_context_kb_safe_chat: 120,
    max_context_kb_agent: 240,
    safe_chat_tool_policy: 'strip',
    auto_quarantine_on_403: true,
    auto_quarantine_malformed_threshold: 2,
  },
  balanced: {
    min_delay_sec: 15,
    jitter_sec: 15,
    hourly_limit_per_account: 20,
    daily_limit_per_account: 80,
    applet_rotate_trajectories: 40,
    applet_rotate_hours: 24,
    min_applet_create_interval_minutes: 60,
    agent_max_steps_per_5m: 10,
    max_context_kb_safe_chat: 180,
    max_context_kb_agent: 360,
    safe_chat_tool_policy: 'strip',
    auto_quarantine_on_403: true,
    auto_quarantine_malformed_threshold: 3,
  },
}

const MAX_SECURITY_EVENTS = 200
const THINKING_SUFFIX_RE = /\((minimal|low|medium|high|extra_high|xhigh|none|max)\)$/i
const DISCOVERY_PLACEHOLDER_KEYS = new Set([
  'none',
  'null',
  'empty',
  'ollama',
  'no-key',
  'sk-no-key-required',
  'dummy',
  'test',
  'placeholder',
])

export function createDefaultBuildConfig(): BuildGuardConfig {
  return {
    enabled: false,
    strict_isolation: true,
    preset: 'maximum',
    ...BUILD_PRESETS.maximum,
  }
}

export function generateBuildKeySecret(): string {
  return `bld_${crypto.randomBytes(24).toString('hex')}`
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim()
  if (trimmed.length <= 10) return '••••••••'
  return `${trimmed.slice(0, 8)}••••••••${trimmed.slice(-4)}`
}

export function normalizeAgentToolMode(raw?: string): AgentToolMode {
  if (raw === 'text_protocol' || raw === 'mcp_tunnel') return raw
  return 'ask_question'
}

export function validateAgentToolMode(
  raw?: string,
): { ok: true; mode: AgentToolMode } | { ok: false; message: string } {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return { ok: true, mode: 'ask_question' }
  if (trimmed === 'ask_question' || trimmed === 'text_protocol' || trimmed === 'mcp_tunnel') {
    return { ok: true, mode: trimmed }
  }
  return {
    ok: false,
    message: `Invalid agent_tool_mode "${trimmed}" (expected ask_question, text_protocol, or mcp_tunnel).`,
  }
}

function isPrivateOrLocalIPv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p))) return false
  const nums = parts.map((p) => Number(p))
  if (nums.some((n) => n < 0 || n > 255)) return false
  const [a, b] = nums as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

function isPrivateOrLocalIPv6(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (!clean.includes(':')) return false
  return (
    clean === '::' ||
    clean === '::1' ||
    clean.startsWith('fc') ||
    clean.startsWith('fd') ||
    clean.startsWith('fe8') ||
    clean.startsWith('fe9') ||
    clean.startsWith('fea') ||
    clean.startsWith('feb')
  )
}

export function validateMcpBridgeUrl(
  raw?: string,
): { ok: true; url: string } | { ok: false; message: string } {
  const trimmed = String(raw ?? '')
    .trim()
    .replace(/\/+$/, '')
  if (!trimmed) return { ok: true, url: '' }
  if (trimmed.length > 512) {
    return { ok: false, message: 'mcp_bridge_url must be at most 512 characters.' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, message: 'mcp_bridge_url must be a valid HTTPS URL.' }
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, message: 'mcp_bridge_url must use https://.' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: 'mcp_bridge_url must not contain embedded credentials.' }
  }
  const host = parsed.hostname.toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return { ok: false, message: 'mcp_bridge_url must point to a public tunnel host, not localhost.' }
  }
  if (isPrivateOrLocalIPv4(host) || isPrivateOrLocalIPv6(host)) {
    return { ok: false, message: 'mcp_bridge_url must not target loopback or private IP addresses.' }
  }
  return { ok: true, url: trimmed }
}

export function constantTimeEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a).digest()
  const digestB = crypto.createHash('sha256').update(b).digest()
  return crypto.timingSafeEqual(digestA, digestB) && a.length === b.length
}

export function pickNaturalAppletTitle(previousTitle?: string, seedIndex?: number): string {
  const index =
    typeof seedIndex === 'number'
      ? Math.abs(seedIndex) % NATURAL_APPLET_TITLES.length
      : crypto.randomInt(0, NATURAL_APPLET_TITLES.length)
  const picked = NATURAL_APPLET_TITLES[index] ?? NATURAL_APPLET_TITLES[0]!
  if (picked === previousTitle && NATURAL_APPLET_TITLES.length > 1) {
    return NATURAL_APPLET_TITLES[(index + 1) % NATURAL_APPLET_TITLES.length]!
  }
  return picked
}

export function isDiscoveryPlaceholderKey(value: string): boolean {
  return DISCOVERY_PLACEHOLDER_KEYS.has(value.trim().toLowerCase())
}

export function parseModelAndRoute(pathname: string, rawModelId: string): ParsedModelRoute {
  let viaPrefix: ParsedModelRoute['viaPrefix'] = 'none'
  let strippedPathname = pathname

  if (pathname.startsWith('/build/agent/v1beta/') || pathname === '/build/agent/v1beta') {
    viaPrefix = 'build_agent'
    strippedPathname = pathname.slice('/build/agent'.length)
  } else if (pathname.startsWith('/build/agent/v1/') || pathname === '/build/agent/v1') {
    viaPrefix = 'build_agent'
    strippedPathname = pathname.slice('/build/agent'.length)
  } else if (pathname.startsWith('/build/v1beta/') || pathname === '/build/v1beta') {
    viaPrefix = 'build_safe'
    strippedPathname = pathname.slice('/build'.length)
  } else if (pathname.startsWith('/build/v1/') || pathname === '/build/v1') {
    viaPrefix = 'build_safe'
    strippedPathname = pathname.slice('/build'.length)
  }

  let cleaned = rawModelId.trim().replace(/^models\//, '')
  let thinkingSuffix = ''
  const thinkMatch = cleaned.match(THINKING_SUFFIX_RE)
  if (thinkMatch) {
    thinkingSuffix = thinkMatch[0]
    cleaned = cleaned.slice(0, -thinkingSuffix.length)
  }

  let viaSuffix: ParsedModelRoute['viaSuffix'] = 'none'
  let baseModel = cleaned
  if (cleaned.endsWith('-build-agent')) {
    viaSuffix = 'build_agent'
    baseModel = cleaned.slice(0, -'-build-agent'.length)
  } else if (cleaned.endsWith('-build')) {
    viaSuffix = 'build'
    baseModel = cleaned.slice(0, -'-build'.length)
  }

  let profile: BuildProfile = 'playground'
  if (viaPrefix === 'build_agent' || viaSuffix === 'build_agent') {
    profile = 'coding_agent'
  } else if (viaPrefix === 'build_safe' || viaSuffix === 'build') {
    profile = 'safe_chat'
  }

  return {
    baseModel,
    requestedModel: rawModelId.trim(),
    profile,
    thinkingSuffix,
    viaPrefix,
    viaSuffix,
    strippedPathname,
  }
}

export function resolveApiKeyAuth(
  candidates: string[],
  standardKeysCsv: string,
  managedKeys: BuildApiKey[],
  buildSafeEnabled = true,
): AuthResolution {
  const standardKeys = standardKeysCsv
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  const nonEmptyCandidates = candidates.map((c) => c.trim()).filter(Boolean)

  for (const cand of nonEmptyCandidates) {
    for (const key of managedKeys) {
      if (constantTimeEqual(cand, key.key)) {
        if (!buildSafeEnabled) {
          return {
            ok: false,
            status: 403,
            code: 'build_mode_disabled',
            message:
              'Build Safe Mode is in Standby (disabled). Enable Build Safe Mode before using Build or Hybrid API keys.',
          }
        }
        if (!key.enabled) {
          return {
            ok: false,
            status: 403,
            code: 'build_key_disabled',
            message: `Build API key "${key.name}" is disabled.`,
          }
        }
        return {
          ok: true,
          keyKind: key.scope,
          keyRecord: key,
        }
      }
    }
    for (const stdKey of standardKeys) {
      if (constantTimeEqual(cand, stdKey)) {
        return { ok: true, keyKind: 'standard' }
      }
    }
  }

  if (standardKeys.length === 0 && nonEmptyCandidates.length === 0) {
    return { ok: true, keyKind: 'open' }
  }

  return {
    ok: false,
    status: 401,
    code: 'invalid_api_key',
    message: 'Invalid or missing API key.',
  }
}

export function checkRouteAuthorization(
  route: ParsedModelRoute,
  auth: AuthResolution,
  config: BuildGuardConfig,
): { ok: boolean; status?: number; code?: string; message?: string } {
  if (!auth.ok) {
    return { ok: false, status: auth.status ?? 401, code: auth.code ?? 'invalid_api_key', message: auth.message }
  }

  if (!config.enabled && (auth.keyKind === 'hybrid' || auth.keyKind === 'build_only')) {
    return {
      ok: false,
      status: 403,
      code: 'build_mode_disabled',
      message:
        'Build Safe Mode is in Standby (disabled). Enable Build Safe Mode before using Build or Hybrid API keys.',
    }
  }

  const isBuildRoute = route.profile === 'safe_chat' || route.profile === 'coding_agent'
  const isBuildPrefix = route.viaPrefix !== 'none'

  if (auth.keyKind === 'build_only' && !isBuildRoute && !isBuildPrefix) {
    return {
      ok: false,
      status: 403,
      code: 'build_only_key_scope',
      message:
        'This API key is scoped to Build only. Use a -build model, /build/v1 prefix, or a Hybrid key for Playground.',
    }
  }

  if (!isBuildRoute && !isBuildPrefix) {
    return { ok: true }
  }

  if (!config.enabled) {
    return {
      ok: false,
      status: 403,
      code: 'build_mode_disabled',
      message: 'Build Safe Mode is currently disabled. Enable it in the Build Safe Mode tab first.',
    }
  }

  if (config.strict_isolation && (auth.keyKind === 'standard' || auth.keyKind === 'open')) {
    return {
      ok: false,
      status: 403,
      code: 'build_key_required',
      message: 'Strict Build isolation is enabled. Use a Hybrid or Build-only API key (bld_...) for Build routes.',
    }
  }

  if (route.profile === 'coding_agent' && auth.keyRecord && !auth.keyRecord.allow_coding_agent) {
    return {
      ok: false,
      status: 403,
      code: 'coding_agent_not_allowed',
      message: `API key "${auth.keyRecord.name}" is restricted to Safe Chat. Enable "Coding Agent" on this key or use -build instead of -build-agent.`,
    }
  }

  return { ok: true }
}

export function isBuildCapableModel(model: SimpleModel): boolean {
  if (model.id.endsWith('-build') || model.id.endsWith('-build-agent')) return false
  if (model.capabilities?.code_assistant === true) return true
  return (model.methods ?? []).includes('generateContent') && !model.capabilities?.image_generation
}

export function filterVisibleModelsForClient(
  baseModels: SimpleModel[],
  auth: AuthResolution,
  pathname: string,
  config: BuildGuardConfig,
): SimpleModel[] {
  const route = parseModelAndRoute(pathname, '')
  const regular = baseModels.filter((m) => !m.id.endsWith('-build') && !m.id.endsWith('-build-agent'))
  const upstreamBuildIds = new Set(
    baseModels
      .filter((m) => m.id.endsWith('-build'))
      .map((m) => m.id.slice(0, -'-build'.length)),
  )
  const buildEligible = regular.filter(
    (m) => upstreamBuildIds.has(m.id) || isBuildCapableModel(m),
  )

  if (route.viaPrefix !== 'none') {
    if (!config.enabled) return []
    if (config.strict_isolation && (auth.keyKind === 'standard' || auth.keyKind === 'open')) return []
    if (route.viaPrefix === 'build_agent' && auth.keyRecord && !auth.keyRecord.allow_coding_agent) return []
    return buildEligible.map((m) => ({
      ...m,
      name:
        route.viaPrefix === 'build_agent'
          ? `${m.name} (Build Coding Agent)`
          : `${m.name} (Build Safe Chat)`,
    }))
  }

  if (!config.enabled && (auth.keyKind === 'hybrid' || auth.keyKind === 'build_only')) {
    return []
  }

  const allowBuildListing =
    config.enabled &&
    (auth.keyKind === 'hybrid' || auth.keyKind === 'build_only' || !config.strict_isolation)
  const allowAgentListing =
    allowBuildListing && (auth.keyRecord ? auth.keyRecord.allow_coding_agent : !config.strict_isolation)

  const buildModels: SimpleModel[] = []
  if (allowBuildListing) {
    for (const m of buildEligible) {
      buildModels.push({
        ...m,
        id: `${m.id}-build`,
        name: `${m.name} (Build Safe Chat)`,
        channels: ['assistant'],
      })
      if (allowAgentListing) {
        buildModels.push({
          ...m,
          id: `${m.id}-build-agent`,
          name: `${m.name} (Build Coding Agent)`,
          channels: ['assistant'],
        })
      }
    }
  }

  if (auth.keyKind === 'build_only') {
    return buildModels
  }

  return [...regular, ...buildModels]
}

export function pruneWindow(timestamps: number[], windowMs: number, nowMs: number): number[] {
  const cutoff = nowMs - windowMs
  return timestamps.filter((t) => t > cutoff)
}

export function countAccountWindows(
  account: BuildAccountState,
  nowMs: number,
): { lastHour: number; today: number; last5mSteps: number } {
  const all = account.request_timestamps_ms ?? []
  const steps = account.agent_step_timestamps_ms ?? []
  const hourCount = pruneWindow(all, 60 * 60 * 1000, nowMs).length
  const dayCount = pruneWindow(all, 24 * 60 * 60 * 1000, nowMs).length
  const step5mCount = pruneWindow(steps, 5 * 60 * 1000, nowMs).length
  return {
    lastHour: Math.max(hourCount, account.requests_last_hour),
    today: Math.max(dayCount, account.requests_today),
    last5mSteps: Math.max(step5mCount, account.steps_last_5m),
  }
}

export function shouldRotateAppletForAccount(
  account: BuildAccountState,
  config: BuildGuardConfig,
  nowMs: number,
): { rotate: boolean; blockedByCooldown: boolean; cooldownRemainingMin: number } {
  const createdMs = account.applet_created_at ? Date.parse(account.applet_created_at) : 0
  const minIntervalMs = Math.max(1, config.min_applet_create_interval_minutes) * 60 * 1000
  const elapsedMs = createdMs > 0 ? Math.max(0, nowMs - createdMs) : Number.POSITIVE_INFINITY

  if (createdMs > 0 && elapsedMs < minIntervalMs) {
    const remainingMin = Math.ceil((minIntervalMs - elapsedMs) / 60000)
    return { rotate: false, blockedByCooldown: true, cooldownRemainingMin: remainingMin }
  }

  const byTrajectories = account.trajectories_count >= config.applet_rotate_trajectories
  const byAge =
    createdMs > 0 && nowMs - createdMs >= Math.max(1, config.applet_rotate_hours) * 60 * 60 * 1000

  return {
    rotate: byTrajectories || byAge || !account.applet_id,
    blockedByCooldown: false,
    cooldownRemainingMin: 0,
  }
}

export interface EvaluateGuardInput {
  route: ParsedModelRoute
  auth: AuthResolution
  config: BuildGuardConfig
  accounts: BuildAccountState[]
  hasClientTools: boolean
  contextBytes: number
  nowMs: number
  randomUnit?: () => number
}

export function evaluateBuildGuard(input: EvaluateGuardInput): GuardDecision {
  const { route, auth, config, accounts, hasClientTools, contextBytes, nowMs } = input
  const rand = input.randomUnit ?? Math.random

  const authCheck = checkRouteAuthorization(route, auth, config)
  if (!authCheck.ok) {
    return {
      allowed: false,
      status: authCheck.status,
      code: authCheck.code,
      message: authCheck.message,
      eventKind: 'auth',
      eventSeverity: 'warn',
    }
  }

  if (route.profile === 'playground') {
    return { allowed: true }
  }

  let stripClientTools = false
  if (route.profile === 'safe_chat' && hasClientTools) {
    if (config.safe_chat_tool_policy === 'reject') {
      return {
        allowed: false,
        status: 400,
        code: 'safe_chat_tools_blocked',
        message:
          'Safe Chat (-build) blocks client tool definitions to minimize ban risk. Switch to -build-agent (or /build/agent/v1) for coding agents, or set Safe Chat tool policy to "strip".',
        eventKind: 'profile',
        eventSeverity: 'warn',
      }
    }
    stripClientTools = true
  }

  const maxKb =
    route.profile === 'coding_agent' ? config.max_context_kb_agent : config.max_context_kb_safe_chat
  const contextKb = Math.ceil(contextBytes / 1024)
  if (maxKb > 0 && contextKb > maxKb) {
    return {
      allowed: false,
      status: 413,
      code: 'build_context_limit_exceeded',
      message: `Context size (${contextKb} KB) exceeds Build ${route.profile === 'coding_agent' ? 'Coding Agent' : 'Safe Chat'} limit (${maxKb} KB). Compact your conversation or route large payloads to Playground.`,
      eventKind: 'profile',
      eventSeverity: 'warn',
    }
  }

  const allowedIds = auth.keyRecord?.allowed_accounts ?? []
  const optInAccounts = accounts.filter(
    (a) =>
      a.build_enabled &&
      a.account_enabled &&
      a.account_state === 'ready' &&
      (allowedIds.length === 0 || allowedIds.includes(a.account_id)),
  )

  if (optInAccounts.length === 0) {
    return {
      allowed: false,
      status: 503,
      code: 'no_build_accounts_enabled',
      message:
        'No opt-in Build accounts are currently enabled for this key. Enable "Allow Build" on at least one account in Build Safe Mode -> Accounts & Applets.',
      eventKind: 'quota',
      eventSeverity: 'warn',
    }
  }

  const healthyAccounts = optInAccounts.filter((a) => !a.quarantined)
  if (healthyAccounts.length === 0) {
    return {
      allowed: false,
      status: 503,
      code: 'all_build_accounts_quarantined',
      message:
        'All opt-in Build accounts are currently in quarantine. Review the Build Security Log and clear quarantine manually after checking account health.',
      eventKind: 'quarantine',
      eventSeverity: 'error',
    }
  }

  const sorted = [...healthyAccounts].sort((a, b) => a.requests_today - b.requests_today)
  let quotaReason = ''
  let bestAccount: BuildAccountState | null = null
  let bestWaitMs = Number.POSITIVE_INFINITY

  for (const acc of sorted) {
    const win = countAccountWindows(acc, nowMs)
    if (win.lastHour >= config.hourly_limit_per_account) {
      quotaReason = `Account ${acc.label} reached hourly Build cap (${win.lastHour}/${config.hourly_limit_per_account}).`
      continue
    }
    if (win.today >= config.daily_limit_per_account) {
      quotaReason = `Account ${acc.label} reached daily Build cap (${win.today}/${config.daily_limit_per_account}).`
      continue
    }
    if (route.profile === 'coding_agent' && win.last5mSteps >= config.agent_max_steps_per_5m) {
      quotaReason = `Account ${acc.label} reached Coding Agent 5-minute burst limit (${win.last5mSteps}/${config.agent_max_steps_per_5m} steps).`
      continue
    }

    const lastMs = acc.last_build_request_at ? Date.parse(acc.last_build_request_at) : 0
    const nextReadyMs = acc.next_ready_at ? Date.parse(acc.next_ready_at) : 0
    const requiredDelayMs =
      (config.min_delay_sec + Math.round(Math.max(0, Math.min(1, rand())) * config.jitter_sec)) * 1000
    const earliestByLast = lastMs > 0 ? lastMs + requiredDelayMs : 0
    const earliestMs = Math.max(earliestByLast, nextReadyMs)
    const waitMs = Math.max(0, earliestMs - nowMs)

    if (waitMs < bestWaitMs) {
      bestWaitMs = waitMs
      bestAccount = acc
    }
    if (waitMs === 0) break
  }

  if (!bestAccount) {
    return {
      allowed: false,
      status: 429,
      code: 'build_quota_exceeded',
      message: quotaReason || 'All Build accounts reached their safety quota limits.',
      eventKind: 'quota',
      eventSeverity: 'warn',
    }
  }

  const rotation = shouldRotateAppletForAccount(bestAccount, config, nowMs)
  const rotatedTitle = rotation.rotate ? pickNaturalAppletTitle(bestAccount.applet_title) : undefined

  return {
    allowed: true,
    accountId: bestAccount.account_id,
    accountLabel: bestAccount.label,
    waitMs: bestWaitMs,
    stripClientTools,
    shouldRotateApplet: rotation.rotate,
    rotatedAppletTitle: rotatedTitle,
    eventKind: bestWaitMs > 0 ? 'pacing' : rotation.rotate ? 'applet' : 'profile',
    eventSeverity: 'info',
  }
}

export function evaluateCircuitBreaker(
  account: BuildAccountState,
  config: BuildGuardConfig,
  failureKind: 'http_403' | 'verification_required' | 'malformed_function_call' | 'waa_error',
): { shouldQuarantine: boolean; reason: string; nextFailures: number } {
  const nextFailures = account.consecutive_failures + 1
  if (failureKind === 'verification_required') {
    return {
      shouldQuarantine: true,
      reason: 'Google verification prompt detected on Build channel',
      nextFailures,
    }
  }
  if (failureKind === 'http_403' && config.auto_quarantine_on_403) {
    return {
      shouldQuarantine: true,
      reason: 'Upstream HTTP 403 / permission denied on CodeAssistantOffline',
      nextFailures,
    }
  }
  if (
    (failureKind === 'malformed_function_call' || failureKind === 'waa_error') &&
    nextFailures >= Math.max(1, config.auto_quarantine_malformed_threshold)
  ) {
    return {
      shouldQuarantine: true,
      reason: `Repeated ${failureKind} failures (${nextFailures}/${config.auto_quarantine_malformed_threshold})`,
      nextFailures,
    }
  }
  return { shouldQuarantine: false, reason: '', nextFailures }
}

export function validateBuildConfigPatch(
  current: BuildGuardConfig,
  patch: Partial<BuildGuardConfig>,
): { ok: true; config: BuildGuardConfig } | { ok: false; message: string } {
  const next: BuildGuardConfig = { ...current }

  if (patch.preset !== undefined) {
    if (patch.preset !== 'maximum' && patch.preset !== 'balanced' && patch.preset !== 'custom') {
      return { ok: false, message: 'Invalid Build safety preset.' }
    }
    next.preset = patch.preset
    if (patch.preset === 'maximum' || patch.preset === 'balanced') {
      Object.assign(next, BUILD_PRESETS[patch.preset])
    }
  }

  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (typeof patch.strict_isolation === 'boolean') next.strict_isolation = patch.strict_isolation
  if (typeof patch.auto_quarantine_on_403 === 'boolean') {
    next.auto_quarantine_on_403 = patch.auto_quarantine_on_403
  }
  if (patch.safe_chat_tool_policy !== undefined) {
    if (patch.safe_chat_tool_policy !== 'reject' && patch.safe_chat_tool_policy !== 'strip') {
      return { ok: false, message: 'safe_chat_tool_policy must be "reject" or "strip".' }
    }
    next.safe_chat_tool_policy = patch.safe_chat_tool_policy
  }

  const intFields: {
    key: keyof Pick<
      BuildGuardConfig,
      | 'min_delay_sec'
      | 'jitter_sec'
      | 'hourly_limit_per_account'
      | 'daily_limit_per_account'
      | 'applet_rotate_trajectories'
      | 'applet_rotate_hours'
      | 'min_applet_create_interval_minutes'
      | 'agent_max_steps_per_5m'
      | 'max_context_kb_safe_chat'
      | 'max_context_kb_agent'
      | 'auto_quarantine_malformed_threshold'
    >
    min: number
    max: number
  }[] = [
    { key: 'min_delay_sec', min: 10, max: 300 },
    { key: 'jitter_sec', min: 0, max: 300 },
    { key: 'hourly_limit_per_account', min: 1, max: 200 },
    { key: 'daily_limit_per_account', min: 1, max: 1000 },
    { key: 'applet_rotate_trajectories', min: 1, max: 200 },
    { key: 'applet_rotate_hours', min: 1, max: 720 },
    { key: 'min_applet_create_interval_minutes', min: 60, max: 1440 },
    { key: 'agent_max_steps_per_5m', min: 1, max: 60 },
    { key: 'max_context_kb_safe_chat', min: 16, max: 2048 },
    { key: 'max_context_kb_agent', min: 16, max: 4096 },
    { key: 'auto_quarantine_malformed_threshold', min: 1, max: 20 },
  ]

  for (const field of intFields) {
    const raw = patch[field.key]
    if (raw === undefined) continue
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
      return { ok: false, message: `${field.key} must be an integer.` }
    }
    if (raw < field.min || raw > field.max) {
      return { ok: false, message: `${field.key} must be between ${field.min} and ${field.max}.` }
    }
    next[field.key] = raw
  }

  if (next.daily_limit_per_account < next.hourly_limit_per_account) {
    return {
      ok: false,
      message: 'Daily Build limit per account must be greater than or equal to the hourly limit.',
    }
  }

  return { ok: true, config: next }
}

interface PersistedStateFile {
  config: BuildGuardConfig
  accounts: Record<string, BuildAccountState>
  keys: BuildApiKey[]
  events: BuildSecurityEvent[]
}

export class BuildGuardStore {
  private readonly filePath: string
  private config: BuildGuardConfig
  private readonly accounts: Map<string, BuildAccountState>
  private keys: BuildApiKey[]
  private events: BuildSecurityEvent[]
  private readonly onChangeListeners: Set<() => void>

  constructor(dataDir = '') {
    this.filePath = dataDir.trim() ? path.join(path.resolve(dataDir), 'build-safe-mode.json') : ''
    this.config = createDefaultBuildConfig()
    this.accounts = new Map()
    this.keys = []
    this.events = [
      {
        id: 'bev_init_sidecar',
        time: new Date().toISOString(),
        severity: 'info',
        kind: 'config',
        message:
          'Build Safe Mode plugin initialized in Standby with Maximum Protection preset (opt-in required per account, strict isolation enabled).',
      },
    ]
    this.onChangeListeners = new Set()
    this.loadFromDisk()
  }

  subscribe(listener: () => void): () => void {
    this.onChangeListeners.add(listener)
    return () => {
      this.onChangeListeners.delete(listener)
    }
  }

  private emitChange(): void {
    for (const listener of this.onChangeListeners) {
      try {
        listener()
      } catch {
        // ignore listener failure
      }
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedStateFile>
      if (parsed.config) {
        const checked = validateBuildConfigPatch(createDefaultBuildConfig(), parsed.config)
        if (checked.ok) this.config = checked.config
      }
      if (parsed.accounts && typeof parsed.accounts === 'object') {
        for (const [id, st] of Object.entries(parsed.accounts)) {
          if (st && typeof st === 'object') {
            this.accounts.set(id, {
              ...st,
              account_id: st.account_id || id,
              request_timestamps_ms: Array.isArray(st.request_timestamps_ms)
                ? st.request_timestamps_ms
                : [],
              agent_step_timestamps_ms: Array.isArray(st.agent_step_timestamps_ms)
                ? st.agent_step_timestamps_ms
                : [],
            })
          }
        }
      }
      if (Array.isArray(parsed.keys)) {
        this.keys = parsed.keys.map((k) => ({
          ...k,
          agent_tool_mode: normalizeAgentToolMode(k.agent_tool_mode),
          allowed_accounts: Array.isArray(k.allowed_accounts) ? k.allowed_accounts : [],
        }))
      }
      if (Array.isArray(parsed.events)) {
        this.events = parsed.events.slice(0, MAX_SECURITY_EVENTS)
      }
    } catch {
      // keep safe defaults if persisted file is corrupted
    }
  }

  private saveToDisk(): void {
    if (!this.filePath) return
    try {
      const dir = path.dirname(this.filePath)
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const payload: PersistedStateFile = {
        config: this.config,
        accounts: Object.fromEntries(this.accounts.entries()),
        keys: this.keys,
        events: this.events,
      }
      const tmpPath = `${this.filePath}.tmp`
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(tmpPath, this.filePath)
    } catch (err) {
      console.error(
        `[Build Safe Mode Plugin] Failed to persist state to ${this.filePath}:`,
        err instanceof Error ? err.message : String(err),
      )
    }
  }

  getConfig(): BuildGuardConfig {
    return { ...this.config }
  }

  getKeys(): BuildApiKey[] {
    return this.keys.map((k) => ({
      ...k,
      agent_tool_mode: normalizeAgentToolMode(k.agent_tool_mode),
      allowed_accounts: [...k.allowed_accounts],
    }))
  }

  getKeyById(id: string): BuildApiKey | undefined {
    const found = this.keys.find((k) => k.id === id)
    if (!found) return undefined
    return {
      ...found,
      agent_tool_mode: normalizeAgentToolMode(found.agent_tool_mode),
      allowed_accounts: [...found.allowed_accounts],
    }
  }

  ensureAccount(acc: UpstreamAccountSummary): BuildAccountState {
    let state = this.accounts.get(acc.id)
    if (!state) {
      state = {
        account_id: acc.id,
        label: acc.label,
        account_enabled: acc.enabled,
        account_state: acc.state,
        build_enabled: false,
        build_only: false,
        quarantined: false,
        quarantine_reason: '',
        requests_last_hour: 0,
        requests_today: 0,
        steps_last_5m: 0,
        consecutive_failures: 0,
        applet_id: '',
        applet_title: pickNaturalAppletTitle(),
        trajectories_count: 0,
        request_timestamps_ms: [],
        agent_step_timestamps_ms: [],
      }
      this.accounts.set(acc.id, state)
    } else {
      state.label = acc.label
      state.account_enabled = acc.enabled
      state.account_state = acc.state
    }
    return state
  }

  getAccountStates(upstreamAccounts: UpstreamAccountSummary[]): BuildAccountState[] {
    const nowMs = Date.now()
    return upstreamAccounts.map((acc) => {
      const st = this.ensureAccount(acc)
      const prunedReq = pruneWindow(st.request_timestamps_ms ?? [], 24 * 60 * 60 * 1000, nowMs)
      const prunedSteps = pruneWindow(st.agent_step_timestamps_ms ?? [], 5 * 60 * 1000, nowMs)
      st.request_timestamps_ms = prunedReq
      st.agent_step_timestamps_ms = prunedSteps
      st.requests_last_hour = pruneWindow(prunedReq, 60 * 60 * 1000, nowMs).length
      st.requests_today = prunedReq.length
      st.steps_last_5m = prunedSteps.length
      return st
    })
  }

  appendEvent(
    severity: BuildEventSeverity,
    kind: BuildEventKind,
    message: string,
    extra?: { account_id?: string; account_label?: string; key_name?: string; profile?: BuildProfile },
  ): void {
    const event: BuildSecurityEvent = {
      id: `bev_${crypto.randomBytes(6).toString('hex')}`,
      time: new Date().toISOString(),
      severity,
      kind,
      ...(extra?.account_id ? { account_id: extra.account_id } : {}),
      ...(extra?.account_label ? { account_label: extra.account_label } : {}),
      ...(extra?.key_name ? { key_name: extra.key_name } : {}),
      ...(extra?.profile ? { profile: extra.profile } : {}),
      message,
    }
    this.events = [event, ...this.events].slice(0, MAX_SECURITY_EVENTS)
    this.saveToDisk()
  }

  updateConfig(patch: Partial<BuildGuardConfig>): { ok: true; config: BuildGuardConfig } | { ok: false; message: string } {
    const checked = validateBuildConfigPatch(this.config, patch)
    if (!checked.ok) return checked
    this.config = checked.config
    this.appendEvent(
      'info',
      'config',
      `Updated Build Safe Mode config (enabled=${this.config.enabled}, preset=${this.config.preset}, strict_isolation=${this.config.strict_isolation}).`,
    )
    this.saveToDisk()
    this.emitChange()
    return { ok: true, config: { ...this.config } }
  }

  updateAccountPolicy(
    acc: UpstreamAccountSummary,
    patch: { build_enabled?: boolean; build_only?: boolean },
  ): BuildAccountState {
    const st = this.ensureAccount(acc)
    if (typeof patch.build_enabled === 'boolean') {
      st.build_enabled = patch.build_enabled
      if (!st.build_enabled) st.build_only = false
    }
    if (typeof patch.build_only === 'boolean') {
      st.build_only = st.build_enabled ? patch.build_only : false
    }
    this.appendEvent(
      'info',
      'config',
      `Updated Build opt-in for ${acc.label} (allow_build=${st.build_enabled}, build_only=${st.build_only}).`,
      { account_id: acc.id, account_label: acc.label },
    )
    this.saveToDisk()
    this.emitChange()
    return st
  }

  rotateApplet(
    acc: UpstreamAccountSummary,
    opts?: { force?: boolean; runtimeCleared?: boolean },
  ): { ok: true; account: BuildAccountState } | { ok: false; status: number; code: string; message: string } {
    const st = this.ensureAccount(acc)
    const nowMs = Date.now()
    const check = shouldRotateAppletForAccount(st, this.config, nowMs)
    if (!opts?.force && check.blockedByCooldown) {
      const message = `Applet rotation cooldown active for ${acc.label} (${check.cooldownRemainingMin} min remaining to protect My Apps history).`
      this.appendEvent('warn', 'applet', message, { account_id: acc.id, account_label: acc.label })
      this.emitChange()
      return { ok: false, status: 429, code: 'applet_rotation_cooldown', message }
    }
    const nextTitle = pickNaturalAppletTitle(st.applet_title)
    st.applet_title = nextTitle
    st.applet_id = opts?.runtimeCleared ? '' : `applet_${crypto.randomBytes(4).toString('hex')}`
    st.applet_created_at = new Date(nowMs).toISOString()
    st.trajectories_count = 0
    this.appendEvent(
      'info',
      'applet',
      opts?.runtimeCleared
        ? `Cleared upstream applet cache and scheduled new cycle "${nextTitle}" for ${acc.label}.`
        : `Rotated logical Build applet cycle for ${acc.label} to "${nextTitle}".`,
      { account_id: acc.id, account_label: acc.label },
    )
    this.saveToDisk()
    this.emitChange()
    return { ok: true, account: st }
  }

  clearQuarantine(acc: UpstreamAccountSummary): BuildAccountState {
    const st = this.ensureAccount(acc)
    st.quarantined = false
    st.quarantine_reason = ''
    delete st.quarantined_at
    st.consecutive_failures = 0
    this.appendEvent('info', 'quarantine', `Manually cleared Build quarantine for ${acc.label}.`, {
      account_id: acc.id,
      account_label: acc.label,
    })
    this.saveToDisk()
    this.emitChange()
    return st
  }

  recordBuildRequest(
    accountId: string,
    profile: BuildProfile,
    keyId?: string,
    nowMs = Date.now(),
    waitMs = 0,
  ): () => void {
    const st = this.accounts.get(accountId)
    const dispatchMs = nowMs + Math.max(0, waitMs)
    const prevLast = st?.last_build_request_at
    const prevNext = st?.next_ready_at
    const prevTraj = st?.trajectories_count ?? 0

    if (st) {
      const reqs = pruneWindow(st.request_timestamps_ms ?? [], 24 * 60 * 60 * 1000, nowMs)
      reqs.push(dispatchMs)
      st.request_timestamps_ms = reqs
      st.requests_last_hour = pruneWindow(reqs, 60 * 60 * 1000, nowMs).length
      st.requests_today = reqs.length
      if (profile === 'coding_agent') {
        const steps = pruneWindow(st.agent_step_timestamps_ms ?? [], 5 * 60 * 1000, nowMs)
        steps.push(dispatchMs)
        st.agent_step_timestamps_ms = steps
        st.steps_last_5m = steps.length
      }
      const jitterSec =
        this.config.jitter_sec > 0 ? crypto.randomInt(0, this.config.jitter_sec + 1) : 0
      st.last_build_request_at = new Date(dispatchMs).toISOString()
      st.next_ready_at = new Date(
        dispatchMs + (this.config.min_delay_sec + jitterSec) * 1000,
      ).toISOString()
      st.trajectories_count += 1
    }
    if (keyId) {
      this.recordKeyUsage(keyId, nowMs)
    }
    this.saveToDisk()
    this.emitChange()

    let rolledBack = false
    return () => {
      if (rolledBack) return
      rolledBack = true
      if (st) {
        const reqIdx = (st.request_timestamps_ms ?? []).lastIndexOf(dispatchMs)
        if (reqIdx >= 0) st.request_timestamps_ms!.splice(reqIdx, 1)
        st.requests_last_hour = pruneWindow(
          st.request_timestamps_ms ?? [],
          60 * 60 * 1000,
          Date.now(),
        ).length
        st.requests_today = (st.request_timestamps_ms ?? []).length
        if (profile === 'coding_agent') {
          const stepIdx = (st.agent_step_timestamps_ms ?? []).lastIndexOf(dispatchMs)
          if (stepIdx >= 0) st.agent_step_timestamps_ms!.splice(stepIdx, 1)
          st.steps_last_5m = pruneWindow(
            st.agent_step_timestamps_ms ?? [],
            5 * 60 * 1000,
            Date.now(),
          ).length
        }
        if (prevLast !== undefined) st.last_build_request_at = prevLast
        else delete st.last_build_request_at
        if (prevNext !== undefined) st.next_ready_at = prevNext
        else delete st.next_ready_at
        st.trajectories_count = prevTraj
      }
      if (keyId) {
        const target = this.keys.find((k) => k.id === keyId)
        if (target && target.requests_today > 0) {
          target.requests_today -= 1
        }
      }
      this.saveToDisk()
      this.emitChange()
    }
  }

  recordUpstreamSuccess(accountId: string): void {
    const st = this.accounts.get(accountId)
    if (!st || st.consecutive_failures === 0) return
    st.consecutive_failures = 0
    this.saveToDisk()
    this.emitChange()
  }

  recordKeyUsage(keyId: string, nowMs = Date.now()): void {
    const target = this.keys.find((k) => k.id === keyId)
    if (!target) return
    const today = new Date(nowMs).toISOString().slice(0, 10)
    if (!target.last_used_at || target.last_used_at.slice(0, 10) !== today) {
      target.requests_today = 0
    }
    target.requests_today += 1
    target.last_used_at = new Date(nowMs).toISOString()
    this.saveToDisk()
  }

  recordUpstreamFailure(
    accountId: string,
    failureKind: 'http_403' | 'verification_required' | 'malformed_function_call' | 'waa_error',
  ): boolean {
    const st = this.accounts.get(accountId)
    if (!st) return false
    const result = evaluateCircuitBreaker(st, this.config, failureKind)
    st.consecutive_failures = result.nextFailures
    if (result.shouldQuarantine) {
      st.quarantined = true
      st.quarantine_reason = result.reason
      st.quarantined_at = new Date().toISOString()
      this.appendEvent('error', 'quarantine', `Auto-quarantined ${st.label}: ${result.reason}`, {
        account_id: st.account_id,
        account_label: st.label,
      })
    } else {
      this.appendEvent(
        'warn',
        'quarantine',
        `Recorded Build upstream failure (${failureKind}) on ${st.label} (${st.consecutive_failures}/${this.config.auto_quarantine_malformed_threshold}).`,
        { account_id: st.account_id, account_label: st.label },
      )
    }
    this.saveToDisk()
    this.emitChange()
    return result.shouldQuarantine
  }

  createKey(
    body: {
      name?: string
      scope?: BuildKeyScope
      allow_coding_agent?: boolean
      agent_tool_mode?: AgentToolMode
      mcp_bridge_url?: string
      allow_web_search?: boolean
      allowed_accounts?: string[]
    },
    validAccountIds: Set<string>,
  ): { ok: true; key: BuildApiKey } | { ok: false; message: string } {
    const name = String(body.name ?? '').trim()
    if (!name || name.length > 64) {
      return { ok: false, message: 'Key name must be between 1 and 64 characters.' }
    }
    const allowCodingAgent = Boolean(body.allow_coding_agent)
    const modeCheck = validateAgentToolMode(body.agent_tool_mode)
    if (!modeCheck.ok) return modeCheck
    const urlCheck = validateMcpBridgeUrl(body.mcp_bridge_url)
    if (!urlCheck.ok) return urlCheck
    if (allowCodingAgent && modeCheck.mode === 'mcp_tunnel' && !urlCheck.url) {
      return { ok: false, message: 'mcp_bridge_url is required when agent_tool_mode is mcp_tunnel.' }
    }
    const scope: BuildKeyScope = body.scope === 'build_only' ? 'build_only' : 'hybrid'
    const allowedAccounts = Array.isArray(body.allowed_accounts)
      ? body.allowed_accounts.filter((id) => typeof id === 'string' && validAccountIds.has(id))
      : []
    const created: BuildApiKey = {
      id: `bkey_${crypto.randomBytes(6).toString('hex')}`,
      name,
      key: generateBuildKeySecret(),
      scope,
      allow_coding_agent: allowCodingAgent,
      agent_tool_mode: modeCheck.mode,
      ...(urlCheck.url ? { mcp_bridge_url: urlCheck.url } : {}),
      allow_web_search: body.allow_web_search !== false,
      enabled: true,
      allowed_accounts: allowedAccounts,
      created_at: new Date().toISOString(),
      requests_today: 0,
    }
    this.keys = [created, ...this.keys]
    this.appendEvent(
      'info',
      'auth',
      `Generated ${created.scope} key "${created.name}" (coding_agent=${created.allow_coding_agent}, tool_mode=${created.agent_tool_mode}).`,
      { key_name: created.name },
    )
    this.saveToDisk()
    this.emitChange()
    return { ok: true, key: created }
  }

  updateKey(
    id: string,
    body: {
      name?: string
      scope?: BuildKeyScope
      allow_coding_agent?: boolean
      agent_tool_mode?: AgentToolMode
      mcp_bridge_url?: string
      allow_web_search?: boolean
      enabled?: boolean
      allowed_accounts?: string[]
    },
    validAccountIds: Set<string>,
  ): { ok: true; key: BuildApiKey } | { ok: false; status: number; code: string; message: string } {
    const existing = this.keys.find((k) => k.id === id)
    if (!existing) {
      return { ok: false, status: 404, code: 'build_key_not_found', message: 'Build API key not found.' }
    }
    const nextAllowCodingAgent =
      typeof body.allow_coding_agent === 'boolean'
        ? body.allow_coding_agent
        : existing.allow_coding_agent
    const modeCheck =
      body.agent_tool_mode !== undefined
        ? validateAgentToolMode(body.agent_tool_mode)
        : { ok: true as const, mode: normalizeAgentToolMode(existing.agent_tool_mode) }
    if (!modeCheck.ok) {
      return { ok: false, status: 400, code: 'invalid_build_key', message: modeCheck.message }
    }
    const urlCheck =
      body.mcp_bridge_url !== undefined
        ? validateMcpBridgeUrl(body.mcp_bridge_url)
        : { ok: true as const, url: existing.mcp_bridge_url ?? '' }
    if (!urlCheck.ok) {
      return { ok: false, status: 400, code: 'invalid_build_key', message: urlCheck.message }
    }
    if (nextAllowCodingAgent && modeCheck.mode === 'mcp_tunnel' && !urlCheck.url) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_build_key',
        message: 'mcp_bridge_url is required when agent_tool_mode is mcp_tunnel.',
      }
    }
    if (typeof body.name === 'string') {
      const trimmed = body.name.trim()
      if (!trimmed || trimmed.length > 64) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_build_key',
          message: 'Key name must be between 1 and 64 characters.',
        }
      }
      existing.name = trimmed
    }
    if (body.scope === 'hybrid' || body.scope === 'build_only') {
      existing.scope = body.scope
    }
    existing.allow_coding_agent = nextAllowCodingAgent
    existing.agent_tool_mode = modeCheck.mode
    if (urlCheck.url) {
      existing.mcp_bridge_url = urlCheck.url
    } else {
      delete existing.mcp_bridge_url
    }
    if (typeof body.allow_web_search === 'boolean') {
      existing.allow_web_search = body.allow_web_search
    }
    if (typeof body.enabled === 'boolean') {
      existing.enabled = body.enabled
    }
    if (Array.isArray(body.allowed_accounts)) {
      existing.allowed_accounts = body.allowed_accounts.filter(
        (accId) => typeof accId === 'string' && validAccountIds.has(accId),
      )
    }
    this.appendEvent(
      'info',
      'auth',
      `Updated API key "${existing.name}" (scope=${existing.scope}, coding_agent=${existing.allow_coding_agent}, tool_mode=${existing.agent_tool_mode}, enabled=${existing.enabled}).`,
      { key_name: existing.name },
    )
    this.saveToDisk()
    this.emitChange()
    return { ok: true, key: { ...existing, allowed_accounts: [...existing.allowed_accounts] } }
  }

  deleteKey(id: string): boolean {
    const target = this.keys.find((k) => k.id === id)
    if (!target) return false
    this.keys = this.keys.filter((k) => k.id !== id)
    this.appendEvent('warn', 'auth', `Revoked API key "${target.name}".`, { key_name: target.name })
    this.saveToDisk()
    this.emitChange()
    return true
  }

  clearEvents(): void {
    this.events = []
    this.saveToDisk()
    this.emitChange()
  }

  snapshot(
    upstreamAccounts: UpstreamAccountSummary[],
    pluginMeta?: BuildStateSnapshot['plugin'],
  ): BuildStateSnapshot {
    const accountStates = this.getAccountStates(upstreamAccounts).map((st) => {
      const { request_timestamps_ms: _r, agent_step_timestamps_ms: _s, ...wire } = st
      return wire
    })
    const optIn = accountStates.filter((a) => a.build_enabled)
    const ready = optIn.filter(
      (a) => !a.quarantined && a.account_enabled && a.account_state === 'ready',
    )
    const quarantined = optIn.filter((a) => a.quarantined)
    const buildOnly = optIn.filter((a) => a.build_only)
    const requestsToday = accountStates.reduce((sum, a) => sum + a.requests_today, 0)

    return {
      config: { ...this.config },
      accounts: accountStates,
      keys: this.getKeys(),
      events: [...this.events],
      ...(pluginMeta ? { plugin: pluginMeta } : {}),
      summary: {
        opt_in_accounts: optIn.length,
        ready_accounts: ready.length,
        quarantined_accounts: quarantined.length,
        build_only_accounts: buildOnly.length,
        active_keys: this.keys.filter((k) => k.enabled).length,
        hybrid_keys: this.keys.filter((k) => k.scope === 'hybrid').length,
        build_only_keys: this.keys.filter((k) => k.scope === 'build_only').length,
        requests_today: requestsToday,
        daily_capacity: ready.length * this.config.daily_limit_per_account,
      },
    }
  }
}
