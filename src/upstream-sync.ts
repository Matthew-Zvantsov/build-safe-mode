import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { BuildAccountState, SimpleModel, UpstreamAccountSummary } from './guard.ts'

const INTERNAL_KEY_PREFIX = 'bsm_internal_'

export interface UpstreamSyncOptions {
  upstreamUrl: string
  adminUsername?: string
  adminPassword?: string
  runtimeDir?: string
  fallbackStandardKeys?: string
}

export interface UpstreamConfigSnapshot {
  proxy_api_key: string
  api_key_accounts: string
  build_chat_models: boolean
  public_models_list: boolean
  admin_auth_enabled: boolean
}

/**
 * Coordinates with ANY unmodified upstream AIStudio2API instance using ONLY its
 * standard Admin REST APIs (`/api/accounts`, `/api/models`, `/api/config`, `/api/auth/login`).
 *
 * How zero-patch account pinning works:
 * - For each opted-in Build account, the sidecar synthesizes an internal ephemeral
 *   key (`bsm_internal_acc_<hash>`) and binds it 1:1 in upstream `API_KEY_ACCOUNTS`.
 * - For Playground traffic, the sidecar binds an internal key (`bsm_internal_pg_<hash>`)
 *   exclusively to accounts NOT marked `build_only`.
 * - User-facing keys (`PROXY_API_KEY` and managed `bld_...`) are verified by the sidecar;
 *   internal keys are never leaked to clients, UI, or logs.
 */
export class UpstreamCoordinator {
  private readonly upstreamUrl: string
  private readonly adminUsername: string
  private readonly adminPassword: string
  private readonly runtimeDir: string
  private readonly fallbackStandardKeys: string

  private adminCookie = ''
  private connected = false
  private pinningActive = false
  private cachedAccounts: UpstreamAccountSummary[] = []
  private cachedModels: SimpleModel[] = []
  private cachedUserStandardKeys = ''
  private cachedPublicModelsList = true
  private readonly accountSlotKeys = new Map<string, string>()
  private playgroundSlotKey = ''
  private playgroundSlotActive = false
  private allAccountsBuildOnly = false
  private lastSyncSignature = ''

  constructor(opts: UpstreamSyncOptions) {
    this.upstreamUrl = opts.upstreamUrl.replace(/\/+$/, '')
    this.adminUsername = (opts.adminUsername ?? '').trim()
    this.adminPassword = opts.adminPassword ?? ''
    this.runtimeDir = (opts.runtimeDir ?? '').trim()
    this.fallbackStandardKeys = (opts.fallbackStandardKeys ?? '').trim()
  }

  get baseUrl(): string {
    return this.upstreamUrl
  }

  get isConnected(): boolean {
    return this.connected
  }

  get isPinningActive(): boolean {
    return this.pinningActive
  }

  get hasRuntimeAppletReset(): boolean {
    return this.runtimeDir !== '' && fs.existsSync(this.runtimeDir)
  }

  getAccounts(): UpstreamAccountSummary[] {
    return this.cachedAccounts
  }

  getModels(): SimpleModel[] {
    return this.cachedModels
  }

  getUserStandardApiKeys(): string {
    return this.cachedUserStandardKeys || this.fallbackStandardKeys
  }

  getPublicModelsList(): boolean {
    return this.cachedPublicModelsList
  }

  getInternalKeyForAccount(accountId: string): string | undefined {
    return this.accountSlotKeys.get(accountId)
  }

  getInternalPlaygroundKey(): string | undefined {
    return this.playgroundSlotActive && this.playgroundSlotKey ? this.playgroundSlotKey : undefined
  }

  get isAllAccountsBuildOnly(): boolean {
    return this.allAccountsBuildOnly
  }

  invalidateSyncSignature(): void {
    this.lastSyncSignature = ''
  }

  private async ensureAdminSession(): Promise<void> {
    if (!this.adminUsername || !this.adminPassword || this.adminCookie) return
    try {
      const res = await fetch(`${this.upstreamUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: this.adminUsername, password: this.adminPassword }),
      })
      const setCookie = res.headers.get('set-cookie')
      if (res.ok && setCookie) {
        this.adminCookie = setCookie.split(';')[0] ?? ''
      }
    } catch {
      // ignore login error when upstream is offline or auth disabled
    }
  }

  private async adminFetch(pathname: string, init: RequestInit = {}): Promise<Response> {
    await this.ensureAdminSession()
    const headers = new Headers(init.headers)
    if (this.adminCookie && !headers.has('cookie')) {
      headers.set('cookie', this.adminCookie)
    }
    const res = await fetch(`${this.upstreamUrl}${pathname}`, { ...init, headers })
    if (res.status === 401 && this.adminUsername && this.adminPassword) {
      this.adminCookie = ''
      await this.ensureAdminSession()
      if (this.adminCookie) {
        headers.set('cookie', this.adminCookie)
        return fetch(`${this.upstreamUrl}${pathname}`, { ...init, headers })
      }
    }
    return res
  }

  async verifyBrowserAdminSession(reqHeaders: Record<string, string | string[] | undefined>): Promise<boolean> {
    try {
      const headers: Record<string, string> = {}
      const cookie = reqHeaders.cookie
      if (typeof cookie === 'string' && cookie) headers.cookie = cookie
      const res = await fetch(`${this.upstreamUrl}/api/auth/session`, { headers })
      if (!res.ok) return false
      const data = (await res.json()) as { enabled?: boolean; authenticated?: boolean }
      return !data.enabled || Boolean(data.authenticated)
    } catch {
      return false
    }
  }

  async refreshFromUpstream(): Promise<void> {
    try {
      const [accRes, modRes, cfgRes] = await Promise.all([
        this.adminFetch('/api/accounts'),
        this.adminFetch('/api/models'),
        this.adminFetch('/api/config'),
      ])
      if (accRes.ok) {
        const data = (await accRes.json()) as { accounts?: UpstreamAccountSummary[] }
        if (Array.isArray(data.accounts)) {
          this.cachedAccounts = data.accounts.map((a) => ({
            id: String(a.id),
            label: String(a.label ?? a.id),
            enabled: Boolean(a.enabled),
            state: String(a.state ?? 'ready'),
          }))
        }
      }
      if (modRes.ok) {
        const data = (await modRes.json()) as { models?: SimpleModel[] }
        if (Array.isArray(data.models)) {
          this.cachedModels = data.models
        }
      }
      if (cfgRes.ok) {
        const cfg = (await cfgRes.json()) as Partial<UpstreamConfigSnapshot>
        const rawKeys = String(cfg.proxy_api_key ?? '')
          .split(/[\r\n,]+/)
          .map((k) => k.trim())
          .filter((k) => k && !k.startsWith(INTERNAL_KEY_PREFIX))
        this.cachedUserStandardKeys = rawKeys.join(',')
        if (typeof cfg.public_models_list === 'boolean') {
          this.cachedPublicModelsList = cfg.public_models_list
        }
      }
      this.connected = accRes.ok || modRes.ok || cfgRes.ok
    } catch {
      this.connected = false
    }
  }

  /**
   * Synchronizes internal routing keys into upstream `PROXY_API_KEY` + `API_KEY_ACCOUNTS`
   * and ensures `build_chat_models` is enabled whenever Build Safe Mode is active.
   */
  async syncRoutingPolicies(
    buildEnabled: boolean,
    accountStates: BuildAccountState[],
    force = false,
  ): Promise<void> {
    if (!this.connected) return

    const optIn = accountStates.filter((a) => a.build_enabled && !a.quarantined && a.account_enabled)
    const playgroundAllowed = accountStates.filter((a) => !(a.build_enabled && a.build_only))
    const needPlaygroundSlot =
      buildEnabled && playgroundAllowed.length > 0 && playgroundAllowed.length < accountStates.length
    this.allAccountsBuildOnly =
      buildEnabled && accountStates.length > 0 && playgroundAllowed.length === 0

    // Ensure stable ephemeral slot keys per opted-in account
    for (const acc of optIn) {
      if (!this.accountSlotKeys.has(acc.account_id)) {
        this.accountSlotKeys.set(
          acc.account_id,
          `${INTERNAL_KEY_PREFIX}acc_${crypto.randomBytes(12).toString('hex')}`,
        )
      }
    }
    if (needPlaygroundSlot && !this.playgroundSlotKey) {
      this.playgroundSlotKey = `${INTERNAL_KEY_PREFIX}pg_${crypto.randomBytes(12).toString('hex')}`
    }

    const signature = JSON.stringify({
      buildEnabled,
      optInIds: optIn.map((a) => a.account_id).sort(),
      pgIds: playgroundAllowed.map((a) => a.account_id).sort(),
    })
    if (!force && signature === this.lastSyncSignature) return

    try {
      const cfgRes = await this.adminFetch('/api/config')
      if (!cfgRes.ok) return
      const current = (await cfgRes.json()) as Record<string, unknown>

      const existingKeys = String(current.proxy_api_key ?? '')
        .split(/[\r\n,]+/)
        .map((k) => k.trim())
        .filter((k) => k && !k.startsWith(INTERNAL_KEY_PREFIX))
      this.cachedUserStandardKeys = existingKeys.join(',')

      let existingBindings: string[] = []
      if (typeof current.api_key_accounts === 'string') {
        existingBindings = current.api_key_accounts
          .split(/[\r\n,]+/)
          .map((entry) => entry.trim())
          .filter((entry) => entry && !entry.startsWith(INTERNAL_KEY_PREFIX))
      } else if (
        current.api_key_accounts &&
        typeof current.api_key_accounts === 'object' &&
        !Array.isArray(current.api_key_accounts)
      ) {
        for (const [k, v] of Object.entries(current.api_key_accounts as Record<string, unknown>)) {
          if (k.startsWith(INTERNAL_KEY_PREFIX)) continue
          const vals = Array.isArray(v)
            ? v.map((item) => String(item).trim()).filter(Boolean)
            : typeof v === 'string'
              ? [v.trim()].filter(Boolean)
              : []
          if (vals.length > 0) {
            existingBindings.push(`${k}:${vals.join('|')}`)
          }
        }
      }

      const internalKeys: string[] = []
      const internalBindings: string[] = []

      if (buildEnabled) {
        for (const acc of optIn) {
          const slotKey = this.accountSlotKeys.get(acc.account_id)!
          internalKeys.push(slotKey)
          internalBindings.push(`${slotKey}:${acc.account_id}`)
        }
        if (needPlaygroundSlot) {
          internalKeys.push(this.playgroundSlotKey)
          internalBindings.push(
            `${this.playgroundSlotKey}:${playgroundAllowed.map((a) => a.account_id).join('|')}`,
          )
        }
      }

      const nextProxyApiKey = [...existingKeys, ...internalKeys].join(',')
      const nextApiKeyAccounts = [...existingBindings, ...internalBindings].join(',')

      const putRes = await this.adminFetch('/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proxy_api_key: nextProxyApiKey,
          api_key_accounts: nextApiKeyAccounts,
          ...(buildEnabled ? { build_chat_models: true } : {}),
        }),
      })
      if (putRes.ok) {
        this.pinningActive = buildEnabled && internalBindings.length > 0
        this.playgroundSlotActive = needPlaygroundSlot
        this.lastSyncSignature = signature
      }
    } catch {
      this.pinningActive = false
      this.playgroundSlotActive = false
    }
  }

  /**
   * Optional Volume-Assisted Applet Reset: if `UPSTREAM_RUNTIME_DIR` is mounted, safely
   * clears the cached `assistant` / `assistant_id` for the specified account in upstream
   * runtime-state.json (supports both `auth/<accountId>/runtime-state.json` and flat `runtime-state.json`).
   */
  tryClearUpstreamAppletCache(accountId: string): boolean {
    if (!this.runtimeDir || !fs.existsSync(this.runtimeDir)) return false
    const baseDir = path.resolve(this.runtimeDir)
    const safeId = accountId.replace(/[\\/]/g, '')
    const candidates = [
      path.resolve(baseDir, 'auth', safeId, 'runtime-state.json'),
      path.resolve(baseDir, safeId, 'runtime-state.json'),
      path.resolve(baseDir, 'runtime-state.json'),
    ]

    for (const stateFile of candidates) {
      if (!stateFile.startsWith(baseDir + path.sep) || !fs.existsSync(stateFile)) {
        continue
      }
      try {
        const raw = fs.readFileSync(stateFile, 'utf8')
        const parsed = JSON.parse(raw) as Record<string, unknown>
        let changed = false

        const accounts = parsed.accounts as Record<string, Record<string, unknown>> | undefined
        const entry =
          accounts && accounts[accountId] && typeof accounts[accountId] === 'object'
            ? accounts[accountId]!
            : parsed
        if ('assistant' in entry) {
          delete entry.assistant
          changed = true
        }
        if ('assistant_id' in entry) {
          delete entry.assistant_id
          changed = true
        }
        if (changed) {
          const tmp = `${stateFile}.bsm.tmp`
          fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2), { encoding: 'utf8', mode: 0o600 })
          fs.renameSync(tmp, stateFile)
          return true
        }
      } catch {
        // try next candidate
      }
    }
    return false
  }
}

/**
 * Strips plugin-managed internal routing keys from upstream `/api/config` responses
 * before sending them to the operator's browser so Settings stays visually clean.
 */
export function sanitizeUpstreamConfigForBrowser(cfg: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...cfg }
  if (typeof copy.proxy_api_key === 'string') {
    copy.proxy_api_key = copy.proxy_api_key
      .split(/[\r\n,]+/)
      .map((k) => k.trim())
      .filter((k) => k && !k.startsWith(INTERNAL_KEY_PREFIX))
      .join(',')
  }
  if (typeof copy.api_key_accounts === 'string') {
    copy.api_key_accounts = copy.api_key_accounts
      .split(/[\r\n,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry && !entry.startsWith(INTERNAL_KEY_PREFIX))
      .join(',')
  } else if (copy.api_key_accounts && typeof copy.api_key_accounts === 'object' && !Array.isArray(copy.api_key_accounts)) {
    const cleaned: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(copy.api_key_accounts as Record<string, unknown>)) {
      if (!k.startsWith(INTERNAL_KEY_PREFIX)) {
        cleaned[k] = v
      }
    }
    copy.api_key_accounts = cleaned
  }
  return copy
}
