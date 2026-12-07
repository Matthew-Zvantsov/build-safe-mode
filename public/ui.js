// Build Safe Mode Plugin — Self-contained 5-section interactive UI module (zero external deps, safe DOM bindings)

const PRESETS = {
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

const CLIENTS = [
  { id: 'opencode', label: 'OpenCode' },
  { id: 'opendevin', label: 'OpenHands / OpenDevin' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex CLI' },
  { id: 'cherry-studio', label: 'Cherry Studio' },
  { id: 'curl', label: 'cURL / SDK' },
]

const EVENT_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'auth', label: 'Auth & Scope' },
  { id: 'profile', label: 'Profile' },
  { id: 'pacing', label: 'Pacing' },
  { id: 'quota', label: 'Quota' },
  { id: 'applet', label: 'Applets' },
  { id: 'quarantine', label: 'Quarantine' },
  { id: 'config', label: 'Config' },
]

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') node.className = String(v)
    else if (k === 'text') node.textContent = String(v)
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v)
    } else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'value') {
      node[k] = v
    } else {
      node.setAttribute(k, String(v))
    }
  }
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child === undefined || child === null || child === false) continue
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

function createShieldSvg(size = 16, color = 'currentColor') {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', color)
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const p = document.createElementNS(ns, 'path')
  p.setAttribute('d', 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z')
  const p2 = document.createElementNS(ns, 'path')
  p2.setAttribute('d', 'm9 12 2 2 4-4')
  svg.appendChild(p)
  svg.appendChild(p2)
  return svg
}

function maskSecret(key) {
  const s = String(key || '').trim()
  if (s.length <= 10) return '••••••••'
  return `${s.slice(0, 8)}••••••••${s.slice(-4)}`
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  })
  const text = await res.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  if (!res.ok) {
    const msg = parsed?.error?.message || `HTTP ${res.status}`
    throw new Error(msg)
  }
  return parsed
}

export function mountBuildSafeApp(container) {
  const state = {
    snapshot: null,
    models: [],
    loading: true,
    error: '',
    section: 'overview',
    busy: false,
    toast: null,
    toastTimer: null,
    // Keys & Clients UI state
    showKeyForm: false,
    editingKeyId: null,
    keyDraft: {
      name: '',
      scope: 'hybrid',
      allow_coding_agent: false,
      agent_tool_mode: 'text_protocol',
      mcp_bridge_url: '',
      allow_web_search: true,
      allowed_accounts: [],
    },
    revealedKeys: new Set(),
    snippetClient: 'opencode',
    snippetAddressing: 'unified_suffix',
    snippetKeyId: '',
    snippetModel: 'gemini-2.5-pro',
    snippetData: null,
    // Route test state
    testKeyId: '',
    testRouteOption: 'safe_suffix',
    testTools: false,
    testResult: null,
    testRunning: false,
    // Guardrails draft
    guardDraft: null,
    guardDirty: false,
    // Events filter
    eventFilter: 'all',
  }

  let sseSource = null

  function showToast(message, tone = 'success') {
    if (state.toastTimer) clearTimeout(state.toastTimer)
    state.toast = { message, tone }
    render()
    state.toastTimer = setTimeout(() => {
      state.toast = null
      render()
    }, 3800)
  }

  function syncDraftsFromSnapshot(snap, fromSse = false) {
    state.snapshot = snap
    if (!snap.config.enabled) {
      state.section = 'overview'
    }
    if (!fromSse || !state.guardDirty || !state.guardDraft) {
      state.guardDraft = { ...snap.config }
      if (!fromSse) state.guardDirty = false
    }
    if (!state.snippetKeyId && snap.keys.length > 0) {
      state.snippetKeyId = snap.keys[0].id
      state.testKeyId = snap.keys[0].id
    } else if (state.snippetKeyId && !snap.keys.some((k) => k.id === state.snippetKeyId)) {
      state.snippetKeyId = snap.keys[0]?.id || ''
    }
    if (state.testKeyId && !snap.keys.some((k) => k.id === state.testKeyId)) {
      state.testKeyId = snap.keys[0]?.id || ''
    }
  }

  async function refreshSnippet() {
    if (!state.snapshot) return
    try {
      state.snippetData = await apiJson('/api/build/snippet', {
        method: 'POST',
        body: JSON.stringify({
          client: state.snippetClient,
          addressing: state.snippetAddressing,
          origin: window.location.origin,
          key_id: state.snippetKeyId,
          base_model: state.snippetModel,
        }),
      })
      render()
    } catch {
      // ignore snippet error
    }
  }

  async function loadAll() {
    state.loading = true
    state.error = ''
    render()
    try {
      const [snap, modResp] = await Promise.all([
        apiJson('/api/build/state'),
        apiJson('/api/models').catch(() => ({ models: [] })),
      ])
      syncDraftsFromSnapshot(snap)
      const rawModels = Array.isArray(modResp?.models) ? modResp.models : []
      state.models = rawModels.filter(
        (m) => !m.id.endsWith('-build') && !m.id.endsWith('-build-agent') && !m.capabilities?.image_generation,
      )
      if (state.models.length > 0 && !state.models.some((m) => m.id === state.snippetModel)) {
        state.snippetModel = state.models[0].id
      }
      state.loading = false
      render()
      void refreshSnippet()
    } catch (err) {
      state.loading = false
      state.error = err instanceof Error ? err.message : String(err)
      render()
    }
  }

  function connectSse() {
    if (sseSource) return
    try {
      sseSource = new EventSource('/api/events')
      sseSource.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data)
          if (parsed?.type === 'build' && parsed.data) {
            syncDraftsFromSnapshot(parsed.data, true)
            // Avoid clobbering active form inputs / focus on background SSE ticks
            const editingForm =
              state.showKeyForm || (state.section === 'guardrails' && state.guardDirty)
            if (!editingForm) {
              render()
            }
          }
        } catch {
          // ignore malformed SSE frame
        }
      }
    } catch {
      // SSE optional
    }
  }

  async function toggleMaster() {
    if (!state.snapshot || state.busy) return
    state.busy = true
    render()
    const nextEnabled = !state.snapshot.config.enabled
    try {
      const snap = await apiJson('/api/build/config', {
        method: 'PUT',
        body: JSON.stringify({ enabled: nextEnabled }),
      })
      syncDraftsFromSnapshot(snap)
      showToast(
        nextEnabled ? 'Build Safe Mode activated.' : 'Build Safe Mode switched to Standby.',
        'success',
      )
      void refreshSnippet()
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      state.busy = false
      render()
    }
  }

  function renderHeader(snap) {
    const enabled = Boolean(snap?.config.enabled)
    const pluginMeta = snap?.plugin
    const navItems = [{ id: 'overview', label: 'Overview & Safety', meta: '' }]
    if (enabled && snap) {
      navItems.push(
        {
          id: 'accounts',
          label: 'Accounts & Applets',
          meta: `${snap.summary.ready_accounts}/${snap.summary.opt_in_accounts}`,
        },
        { id: 'keys', label: 'API Keys & Clients', meta: String(snap.summary.active_keys) },
        { id: 'guardrails', label: 'Safety Guardrails', meta: '' },
        {
          id: 'events',
          label: 'Security Log',
          meta: snap.events.length > 0 ? String(snap.events.length) : '',
        },
      )
    }

    return el('header', { class: 'bsm-header' }, [
      el('div', { class: 'bsm-header-inner' }, [
        el('div', { class: 'bsm-header-top' }, [
          el('div', { class: 'bsm-brand-row' }, [
            el('div', { class: 'bsm-icon-box' }, [
              createShieldSvg(17, enabled ? 'var(--bsm-ok)' : 'var(--bsm-muted)'),
            ]),
            el('div', {}, [
              el('div', { class: 'bsm-title-row' }, [
                el('h1', { class: 'bsm-title', text: 'Build Safe Mode' }),
                snap
                  ? el('span', {
                      class: enabled ? 'bsm-status-active' : 'bsm-status-standby',
                      text: enabled ? 'Active' : 'Standby',
                    })
                  : null,
                snap?.config.strict_isolation
                  ? el('span', { class: 'bsm-meta-sep', text: '· Strict isolation' })
                  : null,
                pluginMeta
                  ? el('span', {
                      class: 'bsm-meta-sep',
                      text: pluginMeta.upstream_connected
                        ? '· Sidecar plugin connected'
                        : '· Upstream offline',
                    })
                  : null,
              ]),
              el('p', {
                class: 'bsm-subtitle',
                text: 'Version-independent sidecar proxy with manual account opt-in, Hybrid / Build-only keys, text_protocol tool calling, and anti-ban guardrails.',
              }),
            ]),
          ]),
          el('div', { class: 'bsm-actions' }, [
            el('button', {
              type: 'button',
              class: 'bsm-btn',
              disabled: state.loading,
              text: state.loading ? 'Refreshing...' : 'Refresh',
              onClick: () => void loadAll(),
            }),
            snap
              ? el('button', {
                  type: 'button',
                  class: enabled ? 'bsm-btn bsm-btn-danger' : 'bsm-btn bsm-btn-primary',
                  disabled: state.busy,
                  text: enabled ? 'Disable Build Safe Mode' : 'Enable Build Safe Mode',
                  onClick: () => void toggleMaster(),
                })
              : null,
          ]),
        ]),
        el(
          'nav',
          { class: 'bsm-subnav', 'aria-label': 'Build Safe Mode sections' },
          navItems.map((item) =>
            el(
              'button',
              {
                type: 'button',
                class: `bsm-tab ${state.section === item.id ? 'is-active' : ''}`,
                onClick: () => {
                  state.section = item.id
                  render()
                  if (item.id === 'keys') void refreshSnippet()
                },
              },
              [
                el('span', { text: item.label }),
                item.meta !== ''
                  ? el('span', { class: 'bsm-tab-count bsm-mono', text: item.meta })
                  : null,
              ],
            ),
          ),
        ),
      ]),
    ])
  }

  function renderOverview(snap) {
    const enabled = snap.config.enabled
    const children = []

    if (!enabled) {
      children.push(
        el('div', { class: 'bsm-banner is-warn' }, [
          el('div', {}, [
            el('strong', { text: 'Build Safe Mode is in Standby' }),
            el('p', {
              class: 'bsm-panel-desc',
              text: 'All -build and -build-agent routes and managed bld_ API keys are blocked until you activate Build Safe Mode. Standard Playground traffic continues normally.',
            }),
          ]),
          el('button', {
            type: 'button',
            class: 'bsm-btn bsm-btn-primary',
            disabled: state.busy,
            text: 'Enable Build Safe Mode',
            onClick: () => void toggleMaster(),
          }),
        ]),
      )
    } else if (snap.summary.opt_in_accounts === 0 || snap.summary.active_keys === 0) {
      children.push(
        el('div', { class: 'bsm-banner is-warn' }, [
          el('div', {}, [
            el('strong', { text: 'Setup checklist before sending Build traffic' }),
            el('p', {
              class: 'bsm-panel-desc',
              text:
                snap.summary.opt_in_accounts === 0
                  ? 'Step 1: Opt in at least one disposable account in Accounts & Applets.'
                  : 'Step 2: Generate a Hybrid or Build-only API key in API Keys & Clients.',
            }),
          ]),
          el('button', {
            type: 'button',
            class: 'bsm-btn bsm-btn-primary',
            text:
              snap.summary.opt_in_accounts === 0
                ? 'Open Accounts & Applets'
                : 'Open API Keys & Clients',
            onClick: () => {
              state.section = snap.summary.opt_in_accounts === 0 ? 'accounts' : 'keys'
              render()
              if (state.section === 'keys') void refreshSnippet()
            },
          }),
        ]),
      )
    }

    // 4 KPI Cards
    children.push(
      el('div', { class: 'bsm-kpi-grid' }, [
        el('div', { class: 'bsm-kpi' }, [
          el('div', { class: 'bsm-kpi-label', text: 'Ready opt-in accounts' }),
          el('div', {
            class: 'bsm-kpi-value bsm-mono',
            text: `${snap.summary.ready_accounts} / ${snap.summary.opt_in_accounts}`,
          }),
          el('div', {
            class: 'bsm-kpi-sub',
            text: `${snap.summary.build_only_accounts} build-only · ${snap.summary.quarantined_accounts} quarantined`,
          }),
        ]),
        el('div', { class: 'bsm-kpi' }, [
          el('div', { class: 'bsm-kpi-label', text: 'Active Build keys' }),
          el('div', { class: 'bsm-kpi-value bsm-mono', text: String(snap.summary.active_keys) }),
          el('div', {
            class: 'bsm-kpi-sub',
            text: `${snap.summary.hybrid_keys} hybrid · ${snap.summary.build_only_keys} build-only`,
          }),
        ]),
        el('div', { class: 'bsm-kpi' }, [
          el('div', { class: 'bsm-kpi-label', text: 'Daily Build budget' }),
          el('div', {
            class: 'bsm-kpi-value bsm-mono',
            text: `${snap.summary.requests_today} / ${snap.summary.daily_capacity}`,
          }),
          el('div', {
            class: 'bsm-kpi-sub',
            text: `Cap ${snap.config.hourly_limit_per_account}/hr · ${snap.config.daily_limit_per_account}/day per account`,
          }),
        ]),
        el('div', { class: 'bsm-kpi' }, [
          el('div', { class: 'bsm-kpi-label', text: 'Protection preset' }),
          el('div', {
            class: 'bsm-kpi-value',
            text:
              snap.config.preset === 'maximum'
                ? 'Maximum'
                : snap.config.preset === 'balanced'
                  ? 'Balanced'
                  : 'Custom',
          }),
          el('div', {
            class: 'bsm-kpi-sub bsm-mono',
            text: `${snap.config.min_delay_sec}s + 0..${snap.config.jitter_sec}s pacing`,
          }),
        ]),
      ]),
    )

    // Routing Cheat Sheet
    children.push(
      el('section', { class: 'bsm-panel' }, [
        el('div', { class: 'bsm-panel-head' }, [
          el('div', {}, [
            el('h2', { class: 'bsm-panel-title', text: 'Hybrid routing & profile selection' }),
            el('p', {
              class: 'bsm-panel-desc',
              text: 'Keep high-volume bash loops on Playground and route targeted reasoning or coding steps through guarded Build profiles.',
            }),
          ]),
        ]),
        el('div', { class: 'bsm-table-wrap' }, [
          el('table', { class: 'bsm-table' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { text: 'Model or URL Prefix' }),
                el('th', { text: 'Profile' }),
                el('th', { text: 'Client Tools' }),
                el('th', { text: 'Recommended Role' }),
              ]),
            ]),
            el('tbody', {}, [
              el('tr', {}, [
                el('td', { class: 'bsm-mono', text: 'gemini-2.5-pro' }),
                el('td', { text: 'Playground' }),
                el('td', { text: 'Native upstream' }),
                el('td', { text: 'Heavy agent workers, test loops, large diffs' }),
              ]),
              el('tr', {}, [
                el('td', { class: 'bsm-mono', text: 'gemini-2.5-pro-build  or  /build/v1' }),
                el('td', { text: 'Safe Chat' }),
                el('td', {
                  text:
                    snap.config.safe_chat_tool_policy === 'strip'
                      ? 'Stripped automatically'
                      : 'Blocked (HTTP 400)',
                }),
                el('td', { text: 'Architecture, planning, code review, bug triage' }),
              ]),
              el('tr', {}, [
                el('td', {
                  class: 'bsm-mono',
                  text: 'gemini-2.5-pro-build-agent  or  /build/agent/v1',
                }),
                el('td', { text: 'Coding Agent' }),
                el('td', {
                  text: `text_protocol XML (recommended) · max ${snap.config.agent_max_steps_per_5m} steps / 5m`,
                }),
                el('td', { text: 'Targeted edits in OpenCode, OpenHands CLI, Claude Code, Codex' }),
              ]),
            ]),
          ]),
        ]),
      ]),
    )

    // Sidecar Plugin Capabilities Card
    const meta = snap.plugin
    if (meta) {
      children.push(
        el('section', { class: 'bsm-panel' }, [
          el('h2', { class: 'bsm-panel-title', text: 'Sidecar plugin compatibility status' }),
          el('p', {
            class: 'bsm-panel-desc',
            text: `Connected to unmodified AIStudio2API at ${meta.upstream_url}. Zero upstream source edits required.`,
          }),
          el('div', { style: 'margin-top:12px;display:flex;flex-wrap:wrap;gap:16px;font-size:12px;' }, [
            el('span', {
              text: `Account Pinning: ${meta.account_pinning_active ? 'Active via API_KEY_ACCOUNTS' : 'Ready (activates when opt-in accounts enabled)'}`,
            }),
            el('span', { class: 'bsm-meta-sep', text: '·' }),
            el('span', { text: 'Coding Agent text_protocol: Native on sidecar (OpenAI / Anthropic / Gemini)' }),
            el('span', { class: 'bsm-meta-sep', text: '·' }),
            el('span', {
              text: `Applet Cache Reset: ${meta.runtime_applet_reset_available ? 'Shared runtime volume mounted' : 'Logical cycle tracking (mount UPSTREAM_RUNTIME_DIR for direct cache reset)'}`,
            }),
          ]),
        ]),
      )
    }

    return el('div', { class: 'bsm-stack' }, children)
  }

  function renderAccounts(snap) {
    if (snap.accounts.length === 0) {
      return el('section', { class: 'bsm-panel' }, [
        el('div', {
          class: 'bsm-empty',
          text: 'No upstream accounts found. Add at least one Google account in the native Accounts tab first.',
        }),
      ])
    }

    const updateAccount = async (accountId, patch) => {
      try {
        const next = await apiJson(`/api/build/accounts/${encodeURIComponent(accountId)}`, {
          method: 'PUT',
          body: JSON.stringify(patch),
        })
        syncDraftsFromSnapshot(next)
        showToast('Updated account Build policy.', 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    const rotateApplet = async (accountId) => {
      try {
        const next = await apiJson(
          `/api/build/accounts/${encodeURIComponent(accountId)}/rotate-applet`,
          { method: 'POST' },
        )
        syncDraftsFromSnapshot(next)
        showToast('Rotated Build applet cycle.', 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    const clearQuarantine = async (accountId) => {
      try {
        const next = await apiJson(
          `/api/build/accounts/${encodeURIComponent(accountId)}/clear-quarantine`,
          { method: 'POST' },
        )
        syncDraftsFromSnapshot(next)
        showToast('Cleared account quarantine.', 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    return el('div', { class: 'bsm-stack' }, [
      el('section', { class: 'bsm-panel' }, [
        el('div', { class: 'bsm-panel-head' }, [
          el('div', {}, [
            el('h2', { class: 'bsm-panel-title', text: 'Account Isolation & Applet Hygiene' }),
            el('p', {
              class: 'bsm-panel-desc',
              text: 'All accounts start opted-out by default. Enable Allow Build only on disposable accounts, and enable Build only to remove them from Playground traffic.',
            }),
          ]),
        ]),
        el('div', { class: 'bsm-table-wrap' }, [
          el('table', { class: 'bsm-table' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { text: 'Account' }),
                el('th', { text: 'Allow Build' }),
                el('th', { text: 'Build Only' }),
                el('th', { text: 'Usage (hr / day / 5m)' }),
                el('th', { text: 'Active Applet' }),
                el('th', { text: 'Health & Actions' }),
              ]),
            ]),
            el(
              'tbody',
              {},
              snap.accounts.map((acc) =>
                el('tr', {}, [
                  el('td', {}, [
                    el('div', { style: 'font-weight:500;', text: acc.label }),
                    el('div', {
                      class: 'bsm-hint bsm-mono',
                      text: `${acc.account_id} · ${acc.account_state}`,
                    }),
                  ]),
                  el('td', {}, [
                    el('label', { class: 'bsm-checkbox-row' }, [
                      el('input', {
                        type: 'checkbox',
                        checked: acc.build_enabled,
                        onChange: (e) =>
                          void updateAccount(acc.account_id, {
                            build_enabled: e.target.checked,
                            build_only: e.target.checked ? acc.build_only : false,
                          }),
                      }),
                      el('span', { text: acc.build_enabled ? 'Allowed' : 'Blocked' }),
                    ]),
                  ]),
                  el('td', {}, [
                    el('label', { class: 'bsm-checkbox-row' }, [
                      el('input', {
                        type: 'checkbox',
                        checked: acc.build_only,
                        disabled: !acc.build_enabled,
                        onChange: (e) =>
                          void updateAccount(acc.account_id, {
                            build_enabled: acc.build_enabled,
                            build_only: e.target.checked,
                          }),
                      }),
                      el('span', { text: acc.build_only ? 'Isolated' : 'Shared' }),
                    ]),
                  ]),
                  el('td', {
                    class: 'bsm-mono',
                    text: `${acc.requests_last_hour} / ${acc.requests_today} / ${acc.steps_last_5m}`,
                  }),
                  el('td', {}, [
                    el('div', { text: acc.applet_title || 'Workspace Notes' }),
                    el('div', {
                      class: 'bsm-hint bsm-mono',
                      text: `${acc.trajectories_count} trajectories`,
                    }),
                  ]),
                  el('td', {}, [
                    el('div', { style: 'display:flex;flex-wrap:wrap;align-items:center;gap:6px;' }, [
                      acc.quarantined
                        ? el('span', {
                            style: 'color:var(--bsm-err);font-weight:500;',
                            text: `Quarantined: ${acc.quarantine_reason || 'Circuit breaker tripped'}`,
                          })
                        : el('span', { style: 'color:var(--bsm-ok);', text: 'Healthy' }),
                      el('button', {
                        type: 'button',
                        class: 'bsm-btn bsm-btn-sm',
                        text: 'Rotate applet',
                        onClick: () => void rotateApplet(acc.account_id),
                      }),
                      acc.quarantined
                        ? el('button', {
                            type: 'button',
                            class: 'bsm-btn bsm-btn-sm bsm-btn-primary',
                            text: 'Clear quarantine',
                            onClick: () => void clearQuarantine(acc.account_id),
                          })
                        : null,
                    ]),
                  ]),
                ]),
              ),
            ),
          ]),
        ]),
      ]),
    ])
  }

  function renderKeysAndClients(snap) {
    const optInAccounts = snap.accounts.filter((a) => a.build_enabled)

    const openNewKeyForm = () => {
      state.editingKeyId = null
      state.keyDraft = {
        name: '',
        scope: 'hybrid',
        allow_coding_agent: false,
        agent_tool_mode: 'text_protocol',
        mcp_bridge_url: '',
        allow_web_search: true,
        allowed_accounts: [],
      }
      state.showKeyForm = true
      render()
    }

    const openEditKeyForm = (key) => {
      state.editingKeyId = key.id
      state.keyDraft = {
        name: key.name,
        scope: key.scope,
        allow_coding_agent: key.allow_coding_agent,
        agent_tool_mode: key.agent_tool_mode || 'text_protocol',
        mcp_bridge_url: key.mcp_bridge_url || '',
        allow_web_search: key.allow_web_search,
        allowed_accounts: [...(key.allowed_accounts || [])],
      }
      state.showKeyForm = true
      render()
    }

    const saveKeyForm = async (e) => {
      e.preventDefault()
      try {
        if (state.editingKeyId) {
          const existing = snap.keys.find((k) => k.id === state.editingKeyId)
          const res = await apiJson(`/api/build/keys/${encodeURIComponent(state.editingKeyId)}`, {
            method: 'PUT',
            body: JSON.stringify({
              ...state.keyDraft,
              enabled: existing ? existing.enabled : true,
            }),
          })
          syncDraftsFromSnapshot(res.state)
          showToast(`Updated key "${res.key.name}".`, 'success')
        } else {
          const res = await apiJson('/api/build/keys', {
            method: 'POST',
            body: JSON.stringify(state.keyDraft),
          })
          syncDraftsFromSnapshot(res.state)
          state.snippetKeyId = res.key.id
          state.testKeyId = res.key.id
          state.revealedKeys.add(res.key.id)
          showToast(`Generated API key "${res.key.name}".`, 'success')
        }
        state.showKeyForm = false
        state.editingKeyId = null
        render()
        void refreshSnippet()
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    const toggleKeyEnabled = async (key) => {
      try {
        const res = await apiJson(`/api/build/keys/${encodeURIComponent(key.id)}`, {
          method: 'PUT',
          body: JSON.stringify({
            name: key.name,
            scope: key.scope,
            allow_coding_agent: key.allow_coding_agent,
            agent_tool_mode: key.agent_tool_mode,
            mcp_bridge_url: key.mcp_bridge_url || '',
            allow_web_search: key.allow_web_search,
            enabled: !key.enabled,
            allowed_accounts: key.allowed_accounts,
          }),
        })
        syncDraftsFromSnapshot(res.state)
        showToast(key.enabled ? `Disabled "${key.name}".` : `Enabled "${key.name}".`, 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    const deleteKey = async (key) => {
      try {
        const next = await apiJson(`/api/build/keys/${encodeURIComponent(key.id)}`, {
          method: 'DELETE',
        })
        syncDraftsFromSnapshot(next)
        showToast(`Revoked key "${key.name}".`, 'success')
        void refreshSnippet()
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    const runRouteTest = async () => {
      state.testRunning = true
      render()
      const base = state.snippetModel || 'gemini-2.5-pro'
      const routeMap = {
        safe_suffix: { pathname: '/v1/chat/completions', model: `${base}-build` },
        agent_suffix: { pathname: '/v1/chat/completions', model: `${base}-build-agent` },
        safe_prefix: { pathname: '/build/v1/chat/completions', model: base },
        agent_prefix: { pathname: '/build/agent/v1/chat/completions', model: base },
        playground: { pathname: '/v1/chat/completions', model: base },
      }
      const picked = routeMap[state.testRouteOption] || routeMap.safe_suffix
      try {
        state.testResult = await apiJson('/api/build/test-route', {
          method: 'POST',
          body: JSON.stringify({
            key_id: state.testKeyId,
            pathname: picked.pathname,
            model: picked.model,
            has_client_tools: state.testTools,
          }),
        })
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      } finally {
        state.testRunning = false
        render()
      }
    }

    const blocks = []

    // 1. Managed API Keys section
    const keySectionChildren = [
      el('div', { class: 'bsm-panel-head' }, [
        el('div', {}, [
          el('h2', { class: 'bsm-panel-title', text: 'Managed Hybrid & Build-Only API Keys' }),
          el('p', {
            class: 'bsm-panel-desc',
            text: 'Hybrid keys access Playground + Build via suffix/prefix; Build-only keys are strictly isolated to Build routes.',
          }),
        ]),
        el('button', {
          type: 'button',
          class: 'bsm-btn bsm-btn-primary',
          text: state.showKeyForm ? 'Close form' : 'New Build / Hybrid key',
          onClick: () => {
            if (state.showKeyForm) {
              state.showKeyForm = false
              render()
            } else {
              openNewKeyForm()
            }
          },
        }),
      ]),
    ]

    if (state.showKeyForm) {
      keySectionChildren.push(
        el('form', {
          onSubmit: saveKeyForm,
          style: 'margin-bottom:18px;padding:14px;border:1px solid var(--bsm-line);border-radius:6px;background:var(--bsm-canvas);',
        }, [
          el('div', { class: 'bsm-form-grid' }, [
            el('div', { class: 'bsm-field' }, [
              el('label', { class: 'bsm-label', text: 'Key name' }),
              el('input', {
                class: 'bsm-input',
                type: 'text',
                placeholder: 'OpenCode Multi-Agent',
                value: state.keyDraft.name,
                onInput: (e) => {
                  state.keyDraft.name = e.target.value
                },
              }),
            ]),
            el('div', { class: 'bsm-field' }, [
              el('label', { class: 'bsm-label', text: 'Key scope' }),
              el(
                'select',
                {
                  class: 'bsm-select',
                  value: state.keyDraft.scope,
                  onChange: (e) => {
                    state.keyDraft.scope = e.target.value
                  },
                },
                [
                  el('option', {
                    value: 'hybrid',
                    selected: state.keyDraft.scope === 'hybrid',
                    text: 'Hybrid (Playground + Build)',
                  }),
                  el('option', {
                    value: 'build_only',
                    selected: state.keyDraft.scope === 'build_only',
                    text: 'Build only (No Playground)',
                  }),
                ],
              ),
            ]),
            el('div', { class: 'bsm-field' }, [
              el('label', { class: 'bsm-label', text: 'Agent tool protocol' }),
              el(
                'select',
                {
                  class: 'bsm-select',
                  value: state.keyDraft.agent_tool_mode,
                  onChange: (e) => {
                    state.keyDraft.agent_tool_mode = e.target.value
                    render()
                  },
                },
                [
                  el('option', {
                    value: 'text_protocol',
                    selected: state.keyDraft.agent_tool_mode === 'text_protocol',
                    text: 'XML + TS Protocol (Recommended — zero ask_question)',
                  }),
                  el('option', {
                    value: 'ask_question',
                    selected: state.keyDraft.agent_tool_mode === 'ask_question',
                    text: 'Upstream ask_question compatibility',
                  }),
                  el('option', {
                    value: 'mcp_tunnel',
                    selected: state.keyDraft.agent_tool_mode === 'mcp_tunnel',
                    text: 'Virtual MCP Tunnel (auto-fallback to text_protocol)',
                  }),
                ],
              ),
            ]),
            state.keyDraft.agent_tool_mode === 'mcp_tunnel'
              ? el('div', { class: 'bsm-field' }, [
                  el('label', { class: 'bsm-label', text: 'Public HTTPS MCP Bridge URL' }),
                  el('input', {
                    class: 'bsm-input bsm-mono',
                    type: 'url',
                    placeholder: 'https://tunnel.example.com',
                    value: state.keyDraft.mcp_bridge_url,
                    onInput: (e) => {
                      state.keyDraft.mcp_bridge_url = e.target.value
                    },
                  }),
                ])
              : null,
          ]),
          el('div', { style: 'display:flex;flex-wrap:wrap;gap:18px;margin-top:14px;' }, [
            el('label', { class: 'bsm-checkbox-row' }, [
              el('input', {
                type: 'checkbox',
                checked: state.keyDraft.allow_coding_agent,
                onChange: (e) => {
                  state.keyDraft.allow_coding_agent = e.target.checked
                },
              }),
              el('span', { text: 'Allow Coding Agent (-build-agent / /build/agent/v1)' }),
            ]),
            el('label', { class: 'bsm-checkbox-row' }, [
              el('input', {
                type: 'checkbox',
                checked: state.keyDraft.allow_web_search,
                onChange: (e) => {
                  state.keyDraft.allow_web_search = e.target.checked
                },
              }),
              el('span', { text: 'Allow web search' }),
            ]),
          ]),
          optInAccounts.length > 0
            ? el('div', { style: 'margin-top:12px;' }, [
                el('div', {
                  class: 'bsm-hint',
                  text: 'Optional: pin key to specific opt-in Build accounts (leave empty for all opt-in accounts)',
                }),
                el(
                  'div',
                  { style: 'display:flex;flex-wrap:wrap;gap:12px;margin-top:6px;' },
                  optInAccounts.map((acc) =>
                    el('label', { class: 'bsm-checkbox-row' }, [
                      el('input', {
                        type: 'checkbox',
                        checked: state.keyDraft.allowed_accounts.includes(acc.account_id),
                        onChange: (e) => {
                          if (e.target.checked) {
                            state.keyDraft.allowed_accounts = [
                              ...new Set([...state.keyDraft.allowed_accounts, acc.account_id]),
                            ]
                          } else {
                            state.keyDraft.allowed_accounts =
                              state.keyDraft.allowed_accounts.filter((id) => id !== acc.account_id)
                          }
                        },
                      }),
                      el('span', { text: acc.label }),
                    ]),
                  ),
                ),
              ])
            : null,
          el('div', { style: 'display:flex;gap:8px;margin-top:14px;' }, [
            el('button', {
              type: 'submit',
              class: 'bsm-btn bsm-btn-primary',
              text: state.editingKeyId ? 'Save key changes' : 'Generate API key',
            }),
            el('button', {
              type: 'button',
              class: 'bsm-btn',
              text: 'Cancel',
              onClick: () => {
                state.showKeyForm = false
                render()
              },
            }),
          ]),
        ]),
      )
    }

    if (snap.keys.length === 0) {
      keySectionChildren.push(
        el('div', {
          class: 'bsm-empty',
          text: 'No managed Build API keys yet. Create a Hybrid or Build-only key to connect OpenCode, OpenHands CLI, Claude Code, or Codex.',
        }),
      )
    } else {
      keySectionChildren.push(
        el('div', { class: 'bsm-table-wrap' }, [
          el('table', { class: 'bsm-table' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { text: 'Name' }),
                el('th', { text: 'Secret' }),
                el('th', { text: 'Scope & Agent' }),
                el('th', { text: 'Today' }),
                el('th', { text: 'Actions' }),
              ]),
            ]),
            el(
              'tbody',
              {},
              snap.keys.map((k) => {
                const revealed = state.revealedKeys.has(k.id)
                return el('tr', {}, [
                  el('td', {}, [
                    el('div', { style: 'font-weight:500;', text: k.name }),
                    el('div', {
                      class: 'bsm-hint',
                      text: k.enabled ? 'Enabled' : 'Disabled',
                    }),
                  ]),
                  el('td', {}, [
                    el('div', { style: 'display:flex;align-items:center;gap:6px;' }, [
                      el('code', {
                        class: 'bsm-mono',
                        text: revealed ? k.key : maskSecret(k.key),
                      }),
                      el('button', {
                        type: 'button',
                        class: 'bsm-btn bsm-btn-sm',
                        text: revealed ? 'Hide' : 'Show',
                        onClick: () => {
                          if (revealed) state.revealedKeys.delete(k.id)
                          else state.revealedKeys.add(k.id)
                          render()
                        },
                      }),
                      el('button', {
                        type: 'button',
                        class: 'bsm-btn bsm-btn-sm',
                        text: 'Copy',
                        onClick: () => {
                          void navigator.clipboard?.writeText(k.key)
                          showToast(`Copied key "${k.name}".`, 'success')
                        },
                      }),
                    ]),
                  ]),
                  el('td', {}, [
                    el('div', {
                      text: `${k.scope === 'hybrid' ? 'Hybrid' : 'Build only'} · ${k.allow_coding_agent ? `Coding Agent (${k.agent_tool_mode})` : 'Safe Chat only'}`,
                    }),
                  ]),
                  el('td', { class: 'bsm-mono', text: String(k.requests_today) }),
                  el('td', {}, [
                    el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [
                      el('button', {
                        type: 'button',
                        class: 'bsm-btn bsm-btn-sm',
                        text: 'Edit',
                        onClick: () => openEditKeyForm(k),
                      }),
                      el('button', {
                        type: 'button',
                        class: 'bsm-btn bsm-btn-sm',
                        text: k.enabled ? 'Disable' : 'Enable',
                        onClick: () => void toggleKeyEnabled(k),
                      }),
                      el('button', {
                        type: 'button',
                        class: 'bsm-btn bsm-btn-sm bsm-btn-danger',
                        text: 'Revoke',
                        onClick: () => void deleteKey(k),
                      }),
                    ]),
                  ]),
                ])
              }),
            ),
          ]),
        ]),
      )
    }
    blocks.push(el('section', { class: 'bsm-panel' }, keySectionChildren))

    // 2. Client configuration generator
    const baseModels =
      state.models.length > 0
        ? state.models
        : [
            { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
            { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
          ]

    blocks.push(
      el('section', { class: 'bsm-panel' }, [
        el('div', { class: 'bsm-panel-head' }, [
          el('div', {}, [
            el('h2', { class: 'bsm-panel-title', text: 'Client Configuration Generator' }),
            el('p', {
              class: 'bsm-panel-desc',
              text: 'Generate turnkey configs pointing directly to this sidecar plugin endpoint.',
            }),
          ]),
          state.snippetData
            ? el('button', {
                type: 'button',
                class: 'bsm-btn bsm-btn-primary',
                text: 'Copy config',
                onClick: () => {
                  void navigator.clipboard?.writeText(state.snippetData.code)
                  showToast(`Copied ${state.snippetData.title} config.`, 'success')
                },
              })
            : null,
        ]),
        el('div', { class: 'bsm-form-grid', style: 'margin-bottom:12px;' }, [
          el('div', { class: 'bsm-field' }, [
            el('label', { class: 'bsm-label', text: 'Managed key' }),
            el(
              'select',
              {
                class: 'bsm-select',
                value: state.snippetKeyId,
                onChange: (e) => {
                  state.snippetKeyId = e.target.value
                  void refreshSnippet()
                },
              },
              [
                el('option', { value: '', text: 'Placeholder key (bld_...)' }),
                ...snap.keys.map((k) =>
                  el('option', {
                    value: k.id,
                    selected: state.snippetKeyId === k.id,
                    text: `${k.name} (${k.scope})`,
                  }),
                ),
              ],
            ),
          ]),
          el('div', { class: 'bsm-field' }, [
            el('label', { class: 'bsm-label', text: 'Base model' }),
            el(
              'select',
              {
                class: 'bsm-select bsm-mono',
                value: state.snippetModel,
                onChange: (e) => {
                  state.snippetModel = e.target.value
                  void refreshSnippet()
                },
              },
              baseModels.map((m) =>
                el('option', {
                  value: m.id,
                  selected: state.snippetModel === m.id,
                  text: m.id,
                }),
              ),
            ),
          ]),
          el('div', { class: 'bsm-field' }, [
            el('label', { class: 'bsm-label', text: 'Addressing mode' }),
            el('div', { class: 'bsm-segmented' }, [
              el('button', {
                type: 'button',
                class: `bsm-seg-btn ${state.snippetAddressing === 'unified_suffix' ? 'is-active' : ''}`,
                text: 'Unified /v1 + suffix',
                onClick: () => {
                  state.snippetAddressing = 'unified_suffix'
                  void refreshSnippet()
                },
              }),
              el('button', {
                type: 'button',
                class: `bsm-seg-btn ${state.snippetAddressing === 'dedicated_prefix' ? 'is-active' : ''}`,
                text: 'Dedicated /build/v1',
                onClick: () => {
                  state.snippetAddressing = 'dedicated_prefix'
                  void refreshSnippet()
                },
              }),
            ]),
          ]),
        ]),
        el(
          'div',
          { class: 'bsm-segmented', style: 'margin-bottom:12px;' },
          CLIENTS.map((c) =>
            el('button', {
              type: 'button',
              class: `bsm-seg-btn ${state.snippetClient === c.id ? 'is-active' : ''}`,
              text: c.label,
              onClick: () => {
                state.snippetClient = c.id
                void refreshSnippet()
              },
            }),
          ),
        ),
        state.snippetData
          ? el('div', { class: 'bsm-stack', style: 'gap:8px;' }, [
              el('div', {
                class: 'bsm-hint bsm-mono',
                text: `${state.snippetData.filename} · ${state.snippetData.note}`,
              }),
              el('pre', { class: 'bsm-code bsm-mono', text: state.snippetData.code }),
            ])
          : el('div', { class: 'bsm-empty', text: 'Generating client snippet...' }),
      ]),
    )

    // 3. Live route & safety guard tester
    blocks.push(
      el('section', { class: 'bsm-panel' }, [
        el('div', { class: 'bsm-panel-head' }, [
          el('div', {}, [
            el('h2', { class: 'bsm-panel-title', text: 'Live Route & Safety Guard Check' }),
            el('p', {
              class: 'bsm-panel-desc',
              text: 'Dry-run a request through the sidecar guard pipeline without consuming account quotas.',
            }),
          ]),
          el('button', {
            type: 'button',
            class: 'bsm-btn bsm-btn-primary',
            disabled: state.testRunning,
            text: state.testRunning ? 'Testing...' : 'Run route test',
            onClick: () => void runRouteTest(),
          }),
        ]),
        el('div', { class: 'bsm-form-grid' }, [
          el('div', { class: 'bsm-field' }, [
            el('label', { class: 'bsm-label', text: 'Key to simulate' }),
            el(
              'select',
              {
                class: 'bsm-select',
                value: state.testKeyId,
                onChange: (e) => {
                  state.testKeyId = e.target.value
                },
              },
              [
                el('option', { value: '', text: 'Standard / Open (no bld_ key)' }),
                ...snap.keys.map((k) =>
                  el('option', {
                    value: k.id,
                    selected: state.testKeyId === k.id,
                    text: `${k.name} (${k.scope})`,
                  }),
                ),
              ],
            ),
          ]),
          el('div', { class: 'bsm-field' }, [
            el('label', { class: 'bsm-label', text: 'Target route' }),
            el(
              'select',
              {
                class: 'bsm-select bsm-mono',
                value: state.testRouteOption,
                onChange: (e) => {
                  state.testRouteOption = e.target.value
                },
              },
              [
                el('option', {
                  value: 'safe_suffix',
                  selected: state.testRouteOption === 'safe_suffix',
                  text: `${state.snippetModel}-build (Safe Chat)`,
                }),
                el('option', {
                  value: 'agent_suffix',
                  selected: state.testRouteOption === 'agent_suffix',
                  text: `${state.snippetModel}-build-agent (Coding Agent)`,
                }),
                el('option', {
                  value: 'safe_prefix',
                  selected: state.testRouteOption === 'safe_prefix',
                  text: `/build/v1 + ${state.snippetModel} (Safe Chat prefix)`,
                }),
                el('option', {
                  value: 'agent_prefix',
                  selected: state.testRouteOption === 'agent_prefix',
                  text: `/build/agent/v1 + ${state.snippetModel} (Agent prefix)`,
                }),
                el('option', {
                  value: 'playground',
                  selected: state.testRouteOption === 'playground',
                  text: `${state.snippetModel} (Playground)`,
                }),
              ],
            ),
          ]),
          el('div', { class: 'bsm-field', style: 'justify-content:flex-end;' }, [
            el('label', { class: 'bsm-checkbox-row' }, [
              el('input', {
                type: 'checkbox',
                checked: state.testTools,
                onChange: (e) => {
                  state.testTools = e.target.checked
                },
              }),
              el('span', { text: 'Simulate client tools' }),
            ]),
          ]),
        ]),
        state.testResult
          ? el(
              'div',
              {
                class: `bsm-banner ${state.testResult.decision.allowed ? 'is-ok' : 'is-error'}`,
                style: 'margin-top:14px;',
              },
              [
                el('div', {}, [
                  el('strong', {
                    text: state.testResult.decision.allowed
                      ? `Allowed (${state.testResult.route.profile}) -> ${state.testResult.decision.accountLabel || 'Playground'}`
                      : `Blocked (${state.testResult.decision.status || 403} ${state.testResult.decision.code})`,
                  }),
                  el('p', {
                    class: 'bsm-panel-desc bsm-mono',
                    text: state.testResult.decision.allowed
                      ? `Auth scope: ${state.testResult.auth_scope} · Visible models: ${state.testResult.visible_models.length}${state.testResult.decision.stripClientTools ? ' · Client tools will be stripped' : ''}`
                      : state.testResult.decision.message,
                  }),
                ]),
              ],
            )
          : null,
      ]),
    )

    return el('div', { class: 'bsm-stack' }, blocks)
  }

  function renderGuardrails(snap) {
    const draft = state.guardDraft || { ...snap.config }

    const applyPreset = (preset) => {
      draft.preset = preset
      if (preset === 'maximum' || preset === 'balanced') {
        Object.assign(draft, PRESETS[preset])
      }
      state.guardDraft = { ...draft }
      state.guardDirty = true
      render()
    }

    const saveGuardrails = async (e) => {
      e.preventDefault()
      try {
        const next = await apiJson('/api/build/config', {
          method: 'PUT',
          body: JSON.stringify(draft),
        })
        state.guardDirty = false
        syncDraftsFromSnapshot(next)
        showToast('Saved Build Safe Mode guardrails.', 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    const numField = (label, key, min, max, hint) =>
      el('div', { class: 'bsm-field' }, [
        el('label', { class: 'bsm-label', text: label }),
        el('input', {
          class: 'bsm-input bsm-mono',
          type: 'number',
          min: String(min),
          max: String(max),
          value: String(draft[key]),
          onInput: (e) => {
            draft.preset = 'custom'
            draft[key] = Number(e.target.value)
            state.guardDirty = true
          },
        }),
        el('span', { class: 'bsm-hint', text: hint }),
      ])

    return el('form', { class: 'bsm-panel bsm-stack', onSubmit: saveGuardrails }, [
      el('div', { class: 'bsm-panel-head', style: 'margin-bottom:0;' }, [
        el('div', {}, [
          el('h2', { class: 'bsm-panel-title', text: 'Anti-Ban Safety Guardrails' }),
          el('p', {
            class: 'bsm-panel-desc',
            text: 'All pacing, quota, context cap, and circuit-breaker limits are enforced at the sidecar edge before contacting AIStudio2API.',
          }),
        ]),
        el('button', {
          type: 'submit',
          class: 'bsm-btn bsm-btn-primary',
          text: 'Save guardrails',
        }),
      ]),
      el('div', { style: 'display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;' }, [
        el('div', { class: 'bsm-segmented' }, [
          el('button', {
            type: 'button',
            class: `bsm-seg-btn ${draft.preset === 'maximum' ? 'is-active' : ''}`,
            text: 'Maximum Protection',
            onClick: () => applyPreset('maximum'),
          }),
          el('button', {
            type: 'button',
            class: `bsm-seg-btn ${draft.preset === 'balanced' ? 'is-active' : ''}`,
            text: 'Balanced',
            onClick: () => applyPreset('balanced'),
          }),
          el('button', {
            type: 'button',
            class: `bsm-seg-btn ${draft.preset === 'custom' ? 'is-active' : ''}`,
            text: 'Custom',
            onClick: () => applyPreset('custom'),
          }),
        ]),
        el('label', { class: 'bsm-checkbox-row' }, [
          el('input', {
            type: 'checkbox',
            checked: draft.strict_isolation,
            onChange: (e) => {
              draft.strict_isolation = e.target.checked
            },
          }),
          el('span', { text: 'Strict Playground / Build key isolation (require bld_ keys for Build)' }),
        ]),
      ]),
      el('div', { class: 'bsm-form-grid' }, [
        numField('Min delay (sec)', 'min_delay_sec', 10, 300, 'Minimum pause per account (10–300s)'),
        numField('Random jitter (sec)', 'jitter_sec', 0, 300, 'Added random spread (0–300s)'),
        numField('Hourly cap / account', 'hourly_limit_per_account', 1, 200, 'Rolling 1h limit'),
        numField('Daily cap / account', 'daily_limit_per_account', 1, 1000, 'Rolling 24h limit'),
        numField('Agent steps / 5 min', 'agent_max_steps_per_5m', 1, 60, 'Coding Agent burst guard'),
        numField('Safe Chat context cap (KB)', 'max_context_kb_safe_chat', 16, 2048, 'Max payload size'),
        numField('Agent context cap (KB)', 'max_context_kb_agent', 16, 4096, 'Max agent payload size'),
        numField('Applet rotate trajectories', 'applet_rotate_trajectories', 1, 200, 'Cycle threshold'),
        numField('Applet rotate hours', 'applet_rotate_hours', 1, 720, 'Max applet age'),
        numField(
          'Applet create cooldown (min)',
          'min_applet_create_interval_minutes',
          60,
          1440,
          'Minimum 60 min',
        ),
        numField(
          'Malformed failure threshold',
          'auto_quarantine_malformed_threshold',
          1,
          20,
          'Consecutive errors before quarantine',
        ),
        el('div', { class: 'bsm-field' }, [
          el('label', { class: 'bsm-label', text: 'Safe Chat tool policy' }),
          el(
            'select',
            {
              class: 'bsm-select',
              value: draft.safe_chat_tool_policy,
              onChange: (e) => {
                draft.preset = 'custom'
                draft.safe_chat_tool_policy = e.target.value
              },
            },
            [
              el('option', {
                value: 'strip',
                selected: draft.safe_chat_tool_policy === 'strip',
                text: 'Strip client tools automatically',
              }),
              el('option', {
                value: 'reject',
                selected: draft.safe_chat_tool_policy === 'reject',
                text: 'Reject with HTTP 400',
              }),
            ],
          ),
          el('span', { class: 'bsm-hint', text: 'Applies on -build and /build/v1 routes' }),
        ]),
      ]),
      el('label', { class: 'bsm-checkbox-row' }, [
        el('input', {
          type: 'checkbox',
          checked: draft.auto_quarantine_on_403,
          onChange: (e) => {
            draft.preset = 'custom'
            draft.auto_quarantine_on_403 = e.target.checked
          },
        }),
        el('span', { text: 'Auto-quarantine account immediately on upstream HTTP 403' }),
      ]),
    ])
  }

  function renderEvents(snap) {
    const filtered =
      state.eventFilter === 'all'
        ? snap.events
        : snap.events.filter((ev) => ev.kind === state.eventFilter)

    const clearLog = async () => {
      try {
        const next = await apiJson('/api/build/events', { method: 'DELETE' })
        syncDraftsFromSnapshot(next)
        showToast('Cleared security log.', 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    return el('section', { class: 'bsm-panel bsm-stack' }, [
      el('div', { class: 'bsm-panel-head', style: 'margin-bottom:0;' }, [
        el('div', {}, [
          el('h2', { class: 'bsm-panel-title', text: 'Build Security Event Log' }),
          el('p', {
            class: 'bsm-panel-desc',
            text: 'Real-time audit trail of authorization checks, pacing delays, quota stops, and quarantine triggers.',
          }),
        ]),
        el('button', {
          type: 'button',
          class: 'bsm-btn bsm-btn-danger',
          disabled: snap.events.length === 0,
          text: 'Clear log',
          onClick: () => void clearLog(),
        }),
      ]),
      el(
        'div',
        { class: 'bsm-segmented' },
        EVENT_FILTERS.map((f) =>
          el('button', {
            type: 'button',
            class: `bsm-seg-btn ${state.eventFilter === f.id ? 'is-active' : ''}`,
            text: f.label,
            onClick: () => {
              state.eventFilter = f.id
              render()
            },
          }),
        ),
      ),
      filtered.length === 0
        ? el('div', { class: 'bsm-empty', text: 'No security events match this filter.' })
        : el('div', { class: 'bsm-table-wrap' }, [
            el('table', { class: 'bsm-table' }, [
              el('thead', {}, [
                el('tr', {}, [
                  el('th', { text: 'Time' }),
                  el('th', { text: 'Level · Kind' }),
                  el('th', { text: 'Context' }),
                  el('th', { text: 'Message' }),
                ]),
              ]),
              el(
                'tbody',
                {},
                filtered.map((ev) => {
                  const sevColor =
                    ev.severity === 'error'
                      ? 'var(--bsm-err)'
                      : ev.severity === 'warn'
                        ? 'var(--bsm-warn)'
                        : 'var(--bsm-ok)'
                  const ctxParts = [ev.account_label, ev.key_name, ev.profile].filter(Boolean)
                  return el('tr', {}, [
                    el('td', {
                      class: 'bsm-mono',
                      style: 'white-space:nowrap;',
                      text: new Date(ev.time).toLocaleTimeString(),
                    }),
                    el('td', { style: 'white-space:nowrap;' }, [
                      el('span', { style: `color:${sevColor};font-weight:500;`, text: ev.severity }),
                      el('span', { class: 'bsm-meta-sep', text: ` · ${ev.kind}` }),
                    ]),
                    el('td', {
                      class: 'bsm-mono',
                      text: ctxParts.length ? ctxParts.join(' · ') : '—',
                    }),
                    el('td', { text: ev.message }),
                  ])
                }),
              ),
            ]),
          ]),
    ])
  }

  function render() {
    container.textContent = ''
    const root = el('div', { class: 'bsm-root' })
    root.appendChild(renderHeader(state.snapshot))

    const bodyInner = el('div', { class: 'bsm-body-inner' })
    if (state.error && !state.snapshot) {
      bodyInner.appendChild(
        el('div', { class: 'bsm-banner is-error' }, [
          el('span', { text: state.error }),
          el('button', {
            type: 'button',
            class: 'bsm-btn',
            text: 'Retry',
            onClick: () => void loadAll(),
          }),
        ]),
      )
    } else if (!state.snapshot) {
      bodyInner.appendChild(
        el('div', { class: 'bsm-empty', text: 'Loading Build Safe Mode plugin state...' }),
      )
    } else if (!state.snapshot.config.enabled || state.section === 'overview') {
      bodyInner.appendChild(renderOverview(state.snapshot))
    } else if (state.section === 'accounts') {
      bodyInner.appendChild(renderAccounts(state.snapshot))
    } else if (state.section === 'keys') {
      bodyInner.appendChild(renderKeysAndClients(state.snapshot))
    } else if (state.section === 'guardrails') {
      bodyInner.appendChild(renderGuardrails(state.snapshot))
    } else {
      bodyInner.appendChild(renderEvents(state.snapshot))
    }

    root.appendChild(el('div', { class: 'bsm-body' }, [bodyInner]))

    if (state.toast) {
      root.appendChild(
        el('div', {
          class: `bsm-toast ${state.toast.tone === 'error' ? 'is-error' : 'is-success'}`,
          role: 'status',
          text: state.toast.message,
        }),
      )
    }
    container.appendChild(root)
  }

  connectSse()
  void loadAll()

  return {
    refresh: () => void loadAll(),
    destroy: () => {
      if (sseSource) {
        sseSource.close()
        sseSource = null
      }
      if (state.toastTimer) clearTimeout(state.toastTimer)
      container.textContent = ''
    },
  }
}
