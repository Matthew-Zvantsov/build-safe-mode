import { createBuildSafeSidecar } from './proxy.ts'

const HOST = process.env.PLUGIN_HOST ?? '0.0.0.0'
const PORT = Number(process.env.PLUGIN_PORT ?? '2049')
const UPSTREAM_URL = process.env.UPSTREAM_URL ?? 'http://127.0.0.1:2048'
const DATA_DIR = process.env.PLUGIN_DATA_DIR ?? './data'
const RUNTIME_DIR = process.env.UPSTREAM_RUNTIME_DIR ?? ''
const ADMIN_USERNAME = process.env.UPSTREAM_ADMIN_USERNAME ?? ''
const ADMIN_PASSWORD = process.env.UPSTREAM_ADMIN_PASSWORD ?? ''
const FALLBACK_STANDARD_KEYS = process.env.FALLBACK_STANDARD_API_KEYS ?? ''

const sidecar = createBuildSafeSidecar({
  upstreamUrl: UPSTREAM_URL,
  dataDir: DATA_DIR,
  runtimeDir: RUNTIME_DIR,
  adminUsername: ADMIN_USERNAME,
  adminPassword: ADMIN_PASSWORD,
  fallbackStandardKeys: FALLBACK_STANDARD_KEYS,
})

sidecar.server.listen(PORT, HOST, () => {
  console.log(
    `[Build Safe Mode Plugin] Listening on http://${HOST}:${PORT} -> upstream ${UPSTREAM_URL}`,
  )
})

const shutdown = () => {
  void sidecar.close().then(() => process.exit(0))
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
