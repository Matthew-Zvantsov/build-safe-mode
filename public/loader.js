import { mountBuildSafeApp } from './ui.js'

const NAV_BTN_ID = 'bsm-plugin-nav-button'
const VIEW_HOST_ID = 'bsm-plugin-view-host'
const FLOATING_BTN_ID = 'bsm-plugin-floating-launcher'

let pluginActive = false
let mountedApp = null
let hiddenHostChildren = []

function createNavIcon() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.style.flexShrink = '0'
  const p1 = document.createElementNS(ns, 'path')
  p1.setAttribute('d', 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z')
  const p2 = document.createElementNS(ns, 'path')
  p2.setAttribute('d', 'm9 12 2 2 4-4')
  svg.appendChild(p1)
  svg.appendChild(p2)
  return svg
}

function findHostNav() {
  return document.querySelector('aside nav')
}

function findHostMain() {
  return document.querySelector('main')
}

function setNativeActiveStylesHidden(hide) {
  const nav = findHostNav()
  if (!nav) return
  for (const btn of nav.querySelectorAll('button')) {
    if (btn.id === NAV_BTN_ID) continue
    if (hide) {
      if (btn.classList.contains('bg-blue-600')) {
        btn.dataset.bsmPrevActive = '1'
        btn.classList.remove('bg-blue-600', 'text-white')
        btn.classList.add('text-gray-400')
      }
    } else if (btn.dataset.bsmPrevActive === '1') {
      delete btn.dataset.bsmPrevActive
      btn.classList.add('bg-blue-600', 'text-white')
      btn.classList.remove('text-gray-400')
    }
  }
}

function deactivatePluginView() {
  if (!pluginActive) return
  pluginActive = false
  const navBtn = document.getElementById(NAV_BTN_ID)
  if (navBtn) navBtn.classList.remove('is-active')
  setNativeActiveStylesHidden(false)

  const host = document.getElementById(VIEW_HOST_ID)
  if (host) {
    if (mountedApp) {
      mountedApp.destroy()
      mountedApp = null
    }
    host.remove()
  }
  for (const child of hiddenHostChildren) {
    if (child && child.style) {
      child.style.display = child.dataset.bsmPrevDisplay ?? ''
      delete child.dataset.bsmPrevDisplay
    }
  }
  hiddenHostChildren = []
}

function activatePluginView() {
  const main = findHostMain()
  if (!main) {
    window.location.assign('/_build_safe_plugin/')
    return
  }
  if (pluginActive) return
  pluginActive = true

  const navBtn = document.getElementById(NAV_BTN_ID)
  if (navBtn) navBtn.classList.add('is-active')
  setNativeActiveStylesHidden(true)

  hiddenHostChildren = []
  for (const child of Array.from(main.children)) {
    if (child.id === VIEW_HOST_ID) continue
    child.dataset.bsmPrevDisplay = child.style.display
    child.style.display = 'none'
    hiddenHostChildren.push(child)
  }

  let viewHost = document.getElementById(VIEW_HOST_ID)
  if (!viewHost) {
    viewHost = document.createElement('div')
    viewHost.id = VIEW_HOST_ID
    viewHost.style.width = '100%'
    viewHost.style.height = '100%'
    viewHost.style.minHeight = '0'
    viewHost.style.display = 'flex'
    viewHost.style.flexDirection = 'column'
    main.appendChild(viewHost)
  }
  mountedApp = mountBuildSafeApp(viewHost)

  try {
    const url = new URL(window.location.href)
    url.searchParams.set('plugin_tab', 'build')
    window.history.replaceState(window.history.state, '', url.toString())
  } catch {
    // ignore history error
  }
}

function injectSidebarTab() {
  const nav = findHostNav()
  if (!nav) {
    ensureFallbackLauncher()
    return
  }
  removeFallbackLauncher()

  if (document.getElementById(NAV_BTN_ID)) return

  const btn = document.createElement('button')
  btn.id = NAV_BTN_ID
  btn.type = 'button'
  btn.className = 'bsm-host-nav-btn'
  btn.appendChild(createNavIcon())
  const label = document.createElement('span')
  label.textContent = 'Build Safe Mode'
  btn.appendChild(label)
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation()
    activatePluginView()
  })

  // Insert right after the 3rd nav button (Logs, Accounts, Access -> Build Safe Mode)
  const existingButtons = Array.from(nav.querySelectorAll(':scope > button'))
  if (existingButtons.length >= 3 && existingButtons[2]?.nextSibling) {
    nav.insertBefore(btn, existingButtons[2].nextSibling)
  } else {
    nav.appendChild(btn)
  }

  // Whenever any native sidebar button is clicked, restore the host Vue view cleanly
  if (!nav.dataset.bsmBound) {
    nav.dataset.bsmBound = '1'
    nav.addEventListener('click', (ev) => {
      const clicked = ev.target instanceof Element ? ev.target.closest('button') : null
      if (clicked && clicked.id !== NAV_BTN_ID && pluginActive) {
        try {
          const url = new URL(window.location.href)
          url.searchParams.delete('plugin_tab')
          window.history.replaceState(window.history.state, '', url.toString())
        } catch {
          // ignore
        }
        deactivatePluginView()
      }
    })
  }

  // Auto-open Build Safe Mode if deep-linked via ?plugin_tab=build or ?tab=build
  try {
    const params = new URLSearchParams(window.location.search)
    if (params.get('plugin_tab') === 'build' || params.get('tab') === 'build') {
      activatePluginView()
    }
  } catch {
    // ignore
  }
}

function ensureFallbackLauncher() {
  if (document.getElementById(FLOATING_BTN_ID) || document.getElementById(NAV_BTN_ID)) return
  // Don't show floating launcher on login screens if no main console yet
  if (!document.querySelector('main')) return
  const btn = document.createElement('button')
  btn.id = FLOATING_BTN_ID
  btn.type = 'button'
  btn.className = 'bsm-floating-launcher'
  btn.textContent = 'Build Safe Mode'
  btn.addEventListener('click', () => {
    window.location.assign('/_build_safe_plugin/')
  })
  document.body.appendChild(btn)
}

function removeFallbackLauncher() {
  const existing = document.getElementById(FLOATING_BTN_ID)
  if (existing) existing.remove()
}

const observer = new MutationObserver(() => {
  injectSidebarTab()
})

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    injectSidebarTab()
    observer.observe(document.body, { childList: true, subtree: true })
  })
} else {
  injectSidebarTab()
  observer.observe(document.body, { childList: true, subtree: true })
}
