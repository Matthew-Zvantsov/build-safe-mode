import { createBuildSafeSidecar } from './proxy.ts'

// Subset of WHATWG Fetch bad ports most likely to be picked near 2048
const BROWSER_BLOCKED_PORTS = new Set([2049, 4045, 6000, 6665, 6666, 6667, 6668, 6669, 6697])

const HOST = process.env.PLUGIN_HOST ?? '127.0.0.1'
const PORT = Number(process.env.PLUGIN_PORT ?? '2080')
const UPSTREAM_URL = process.env.UPSTREAM_URL ?? 'http://127.0.0.1:2048'
const DATA_DIR = process.env.PLUGIN_DATA_DIR ?? './data'
const RUNTIME_DIR = process.env.UPSTREAM_RUNTIME_DIR ?? ''
const ADMIN_USERNAME = process.env.UPSTREAM_ADMIN_USERNAME ?? ''
const ADMIN_PASSWORD = process.env.UPSTREAM_ADMIN_PASSWORD ?? ''
const FALLBACK_STANDARD_KEYS = process.env.FALLBACK_STANDARD_API_KEYS ?? ''
const TRUST_PROXY = process.env.TRUST_PROXY === 'true'

if (BROWSER_BLOCKED_PORTS.has(PORT)) {
  console.warn(
    `[Build Safe Mode Plugin] WARNING: Port ${PORT} is blocked by browsers and Node.js fetch() (WHATWG ERR_UNSAFE_PORT). Use a safe port like 2080.`,
  )
}

const sidecar = createBuildSafeSidecar({
  upstreamUrl: UPSTREAM_URL,
  dataDir: DATA_DIR,
  runtimeDir: RUNTIME_DIR,
  adminUsername: ADMIN_USERNAME,
  adminPassword: ADMIN_PASSWORD,
  fallbackStandardKeys: FALLBACK_STANDARD_KEYS,
  trustProxy: TRUST_PROXY,
})

sidecar.server.listen(PORT, HOST, () => {
  const browserHost = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST
  const bindNote = browserHost !== HOST ? ` (bound to ${HOST}:${PORT})` : ''
  console.log(
    `[Build Safe Mode Plugin] Open http://${browserHost}:${PORT}${bindNote} -> upstream ${UPSTREAM_URL}`,
  )
})

const shutdown = () => {
  void sidecar.close().then(() => process.exit(0))
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
