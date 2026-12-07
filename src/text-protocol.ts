import crypto from 'node:crypto'

export interface NormalizedToolDef {
  name: string
  description: string
  parameters?: Record<string, unknown>
}

export interface ParsedToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface TextProtocolEvent {
  kind: 'text' | 'tool_call'
  text?: string
  call?: ParsedToolCall
}

const WORKSPACE_BUILTIN_TOOLS = new Set([
  'ask_question',
  'read_file',
  'write_file',
  'edit_file',
  'delete_file',
  'list_files',
  'run_command',
  'search_web',
  'search_files',
  'grep_search',
  'create_file',
  'update_file',
  'view_file',
])

const MAX_SCHEMA_BYTES = 14000
const MAX_FUNC_DESC = 140
const MAX_PARAM_DESC = 80
const FAKE_RESULT_OPEN = '<tool_result'
const FAKE_RESULT_CLOSE = '</tool_result>'

export class ToolAliasMap {
  private readonly toAlias = new Map<string, string>()
  private readonly toOriginal = new Map<string, string>()
  private readonly declared = new Set<string>()
  private readonly paramTypes = new Map<string, Map<string, string>>()

  constructor(functions: NormalizedToolDef[]) {
    const used = new Set(functions.map((f) => f.name))
    for (const fn of functions) {
      this.declared.add(fn.name)
      let alias = fn.name
      if (WORKSPACE_BUILTIN_TOOLS.has(fn.name)) {
        alias = `client_${fn.name}`
        while (used.has(alias) || WORKSPACE_BUILTIN_TOOLS.has(alias)) {
          alias += '_tool'
        }
        used.add(alias)
      }
      this.toAlias.set(fn.name, alias)
      this.toOriginal.set(alias, fn.name)
      this.paramTypes.set(fn.name, extractParamTypes(fn.parameters))
    }
  }

  aliasFor(original: string): string {
    return this.toAlias.get(original) ?? original
  }

  resolveName(called: string): string | null {
    const trimmed = called.trim()
    if (!trimmed) return null
    const orig = this.toOriginal.get(trimmed)
    if (orig) return orig
    if (this.declared.has(trimmed)) return trimmed
    return null
  }

  paramType(originalTool: string, paramName: string): string {
    return this.paramTypes.get(originalTool)?.get(paramName) ?? ''
  }
}

export function deriveSessionNonce(apiKey: string, firstUserText: string): string {
  const cleanUser = firstUserText.trim()
  if (!cleanUser) {
    return crypto.randomBytes(3).toString('hex')
  }
  return crypto
    .createHash('sha256')
    .update('aistudio-xml-nonce\0')
    .update(apiKey)
    .update('\0')
    .update(cleanUser)
    .digest('hex')
    .slice(0, 6)
}

function compactOneLine(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  if (maxLen > 3 && collapsed.length > maxLen) {
    return `${collapsed.slice(0, maxLen - 3)}...`
  }
  return collapsed
}

function schemaPrimaryType(schema: Record<string, unknown>): string {
  if (typeof schema.type === 'string' && schema.type) {
    return schema.type.toLowerCase()
  }
  if (Array.isArray(schema.type)) {
    for (const item of schema.type) {
      if (typeof item === 'string' && item.toLowerCase() !== 'null') {
        return item.toLowerCase()
      }
    }
  }
  if (schema.properties && typeof schema.properties === 'object') return 'object'
  if (schema.items && typeof schema.items === 'object') return 'array'
  return ''
}

function extractParamTypes(schema?: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>()
  if (!schema || typeof schema !== 'object') return map
  const props = schema.properties
  if (!props || typeof props !== 'object') return map
  for (const [key, val] of Object.entries(props as Record<string, unknown>)) {
    if (val && typeof val === 'object') {
      map.set(key, schemaPrimaryType(val as Record<string, unknown>))
    }
  }
  return map
}

function formatTSPropKey(key: string): string {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key)
}

function renderSchemaType(schema: Record<string, unknown> | undefined, depth: number): string {
  if (!schema || depth > 3) return 'unknown'
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join(' | ')
  }
  for (const unionKey of ['anyOf', 'oneOf'] as const) {
    const branches = schema[unionKey]
    if (Array.isArray(branches) && branches.length > 0) {
      const rendered = branches
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object'))
        .map((b) => renderSchemaType(b, depth + 1))
      if (rendered.length > 0) return rendered.join(' | ')
    }
  }
  switch (schemaPrimaryType(schema)) {
    case 'string':
      return 'string'
    case 'integer':
    case 'number':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'null':
      return 'null'
    case 'array': {
      const items = schema.items
      if (items && typeof items === 'object') {
        const inner = renderSchemaType(items as Record<string, unknown>, depth + 1)
        return inner.includes(' | ') ? `(${inner})[]` : `${inner}[]`
      }
      return 'unknown[]'
    }
    case 'object': {
      const props = schema.properties
      if (!props || typeof props !== 'object' || Object.keys(props).length === 0) {
        return 'Record<string, unknown>'
      }
      const req = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : [])
      const fields = Object.keys(props)
        .sort()
        .map((k) => {
          const pm = (props as Record<string, unknown>)[k] as Record<string, unknown> | undefined
          return `${formatTSPropKey(k)}${req.has(k) ? '' : '?'}: ${renderSchemaType(pm, depth + 1)}`
        })
      return `{ ${fields.join('; ')} }`
    }
    default:
      return 'unknown'
  }
}

function renderSchemaObjectType(
  schema: Record<string, unknown> | undefined,
  includeComments: boolean,
): string {
  if (!schema || typeof schema !== 'object') return '{}'
  const props = schema.properties
  if (!props || typeof props !== 'object' || Object.keys(props).length === 0) return '{}'
  const req = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : [])
  const parts = Object.keys(props)
    .sort()
    .map((key) => {
      const pm = (props as Record<string, unknown>)[key] as Record<string, unknown> | undefined
      let field = `${formatTSPropKey(key)}${req.has(key) ? '' : '?'}: ${renderSchemaType(pm, 0)}`
      if (includeComments && typeof pm?.description === 'string') {
        const short = compactOneLine(pm.description, MAX_PARAM_DESC)
        if (short) field += ` /* ${short.replaceAll('*/', '* /')} */`
      }
      return field
    })
  return `{ ${parts.join('; ')} }`
}

function renderToolsTypeScript(
  functions: NormalizedToolDef[],
  aliases: ToolAliasMap,
  includeComments: boolean,
): string {
  const lines = ['```ts']
  for (const fn of functions) {
    const name = aliases.aliasFor(fn.name)
    const desc = compactOneLine(fn.description, MAX_FUNC_DESC)
    if (desc) lines.push(`// ${desc}`)
    const sig = renderSchemaObjectType(fn.parameters, includeComments)
    lines.push(sig === '{}' ? `declare function ${name}(): void;` : `declare function ${name}(args: ${sig}): void;`)
  }
  lines.push('```')
  return lines.join('\n')
}

export function compileToolsToTypeScript(
  functions: NormalizedToolDef[],
  aliases: ToolAliasMap,
  maxBytes = MAX_SCHEMA_BYTES,
): string {
  if (functions.length === 0) return ''
  const full = renderToolsTypeScript(functions, aliases, true)
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full
  const compact = renderToolsTypeScript(functions, aliases, false)
  if (Buffer.byteLength(compact, 'utf8') <= maxBytes) return compact

  // Trim by whole lines so we never cut mid-signature or drop the closing fence
  const lines = compact.split('\n')
  const footer = '\n// ... additional tools omitted due to schema budget\n```'
  const budget = Math.max(0, maxBytes - Buffer.byteLength(footer, 'utf8'))
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    if (line === '```' && kept.length > 0) break
    const add = Buffer.byteLength(kept.length > 0 ? `\n${line}` : line, 'utf8')
    if (used + add > budget) break
    kept.push(line)
    used += add
  }
  return `${kept.join('\n')}${footer}`
}

export function buildTextProtocolInstruction(
  functions: NormalizedToolDef[],
  aliases: ToolAliasMap,
  nonce: string,
): string {
  const tsSignatures = compileToolsToTypeScript(functions, aliases)
  const openTag = `<call_${nonce} name="<function name>">`
  const closeTag = `</call_${nonce}>`
  return [
    'You can call the following client functions. These functions execute on the user client machine, NOT in the remote Build workspace.',
    tsSignatures,
    'To call a client function, emit one or more XML call blocks directly in your reply using this exact tag format:',
    openTag,
    '  <arg name="<param>">RAW_VALUE</arg>',
    closeTag,
    'Rules:',
    '1. Put raw string values directly inside <arg name="...">...</arg> without JSON escaping or surrounding quotes. For number, boolean, array, or object parameters, put valid JSON inside <arg>.',
    `2. You may emit multiple ${openTag}...${closeTag} blocks in one turn for parallel calls.`,
    `3. After the final ${closeTag}, stop writing immediately and end your turn naturally. Do NOT call ask_question or any workspace tool.`,
    '4. Never write <tool_result> blocks yourself — the user client executes the calls and returns <tool_result> blocks in the next user message. Answer normally when no function is needed.',
  ].join('\n')
}

export function formatHistoryToolCall(
  name: string,
  argsObj: Record<string, unknown>,
  nonce: string,
  aliases: ToolAliasMap,
): string {
  const aliased = aliases.aliasFor(name)
  const lines = [`<call_${nonce} name=${JSON.stringify(aliased)}>`]
  for (const key of Object.keys(argsObj).sort()) {
    const val = argsObj[key]
    const raw = typeof val === 'string' ? val : JSON.stringify(val)
    lines.push(`  <arg name=${JSON.stringify(key)}>${raw}</arg>`)
  }
  lines.push(`</call_${nonce}>`)
  return lines.join('\n')
}

export function formatHistoryToolResult(
  name: string,
  content: unknown,
  aliases: ToolAliasMap,
): string {
  const aliased = aliases.aliasFor(name)
  const body = typeof content === 'string' ? content : JSON.stringify(content ?? {})
  return `<tool_result name=${JSON.stringify(aliased)}>\n${body}\n</tool_result>`
}

function trailingPrefixMatch(text: string, target: string): number {
  const maxCheck = Math.min(text.length, target.length - 1)
  for (let n = maxCheck; n > 0; n -= 1) {
    if (text.endsWith(target.slice(0, n))) return n
  }
  return 0
}

function extractXmlAttr(attrs: string, name: string): string | null {
  for (const quote of ['"', "'"] as const) {
    const prefix = `${name}=${quote}`
    const idx = attrs.indexOf(prefix)
    if (idx < 0) continue
    const rest = attrs.slice(idx + prefix.length)
    const end = rest.indexOf(quote)
    if (end < 0) continue
    return rest.slice(0, end)
  }
  return null
}

function coerceXmlArgValue(raw: string, schemaType: string): unknown {
  const trimmed = raw.trim()
  switch (schemaType) {
    case 'integer': {
      const n = Number.parseInt(trimmed, 10)
      if (!Number.isNaN(n) && String(n) === trimmed) return n
      const f = Number(trimmed)
      return Number.isFinite(f) ? f : raw
    }
    case 'number': {
      const f = Number(trimmed)
      return trimmed !== '' && Number.isFinite(f) ? f : raw
    }
    case 'boolean':
      if (trimmed.toLowerCase() === 'true') return true
      if (trimmed.toLowerCase() === 'false') return false
      return raw
    case 'null':
      if (trimmed.toLowerCase() === 'null' || trimmed === '') return null
      return raw
    case 'array':
    case 'object':
      try {
        return JSON.parse(trimmed)
      } catch {
        return raw
      }
    case 'string':
      return raw
    default:
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          return JSON.parse(trimmed)
        } catch {
          return raw
        }
      }
      return raw
  }
}

export class TextProtocolStreamParser {
  private readonly openMark: string
  private readonly closeMark: string
  private readonly aliases: ToolAliasMap
  private buf = ''
  private inCall = false
  private inFakeRes = false
  public called = false
  public malformed = false

  constructor(nonce: string, aliases: ToolAliasMap) {
    this.openMark = `<call_${nonce}`
    this.closeMark = `</call_${nonce}>`
    this.aliases = aliases
  }

  feed(delta: string): TextProtocolEvent[] {
    this.buf += delta
    const events: TextProtocolEvent[] = []
    const emitText = (text: string) => {
      if (text && !this.called) {
        events.push({ kind: 'text', text })
      }
    }

    while (true) {
      if (this.inFakeRes) {
        const endIdx = this.buf.indexOf(FAKE_RESULT_CLOSE)
        if (endIdx < 0) {
          const keep = Math.min(this.buf.length, FAKE_RESULT_CLOSE.length - 1)
          this.buf = this.buf.slice(this.buf.length - keep)
          return events
        }
        this.buf = this.buf.slice(endIdx + FAKE_RESULT_CLOSE.length)
        this.inFakeRes = false
        continue
      }

      if (this.inCall) {
        const endIdx = this.buf.indexOf(this.closeMark)
        if (endIdx < 0) return events
        const rawBlock = this.buf.slice(0, endIdx + this.closeMark.length)
        this.buf = this.buf.slice(endIdx + this.closeMark.length)
        this.inCall = false
        const parsed = this.parseCallBlock(rawBlock)
        if (parsed) {
          this.called = true
          events.push({ kind: 'tool_call', call: parsed })
        } else {
          this.malformed = true
        }
        continue
      }

      const callIdx = this.buf.indexOf(this.openMark)
      const resIdx = this.buf.indexOf(FAKE_RESULT_OPEN)
      if (callIdx < 0 && resIdx < 0) {
        const keep = Math.max(
          trailingPrefixMatch(this.buf, this.openMark),
          trailingPrefixMatch(this.buf, FAKE_RESULT_OPEN),
        )
        const flush = this.buf.slice(0, this.buf.length - keep)
        this.buf = this.buf.slice(this.buf.length - keep)
        emitText(flush)
        return events
      }

      if (resIdx >= 0 && (callIdx < 0 || resIdx < callIdx)) {
        emitText(this.buf.slice(0, resIdx))
        this.buf = this.buf.slice(resIdx)
        this.inFakeRes = true
        continue
      }

      emitText(this.buf.slice(0, callIdx))
      this.buf = this.buf.slice(callIdx)
      this.inCall = true
    }
  }

  flush(): TextProtocolEvent[] {
    if (this.inFakeRes) {
      this.buf = ''
      return []
    }
    if (this.inCall) {
      const raw = this.buf
      this.buf = ''
      this.inCall = false
      const parsed = this.parseCallBlock(raw + this.closeMark)
      if (parsed) {
        this.called = true
        return [{ kind: 'tool_call', call: parsed }]
      }
      this.malformed = true
      return []
    }
    if (!this.called && this.buf) {
      const rem = this.buf
      this.buf = ''
      if (!this.malformed || rem.trim() !== '') {
        return [{ kind: 'text', text: rem }]
      }
    }
    this.buf = ''
    return []
  }

  private parseCallBlock(block: string): ParsedToolCall | null {
    if (!block.startsWith(this.openMark)) return null
    const rest = block.slice(this.openMark.length)
    const gt = rest.indexOf('>')
    if (gt < 0) return null
    const attrs = rest.slice(0, gt)
    let inner = rest.slice(gt + 1)
    if (inner.endsWith(this.closeMark)) {
      inner = inner.slice(0, -this.closeMark.length)
    }
    const rawName = extractXmlAttr(attrs, 'name')
    if (!rawName) return null
    const originalName = this.aliases.resolveName(rawName)
    if (!originalName) return null
    const args = this.parseArgs(originalName, inner)
    if (!args) return null
    return {
      id: `call_${crypto.randomBytes(8).toString('hex')}`,
      name: originalName,
      arguments: args,
    }
  }

  private parseArgs(originalTool: string, inner: string): Record<string, unknown> | null {
    const trimmed = inner.trim()
    if (!trimmed) return {}

    if (trimmed.includes('<arg')) {
      const out: Record<string, unknown> = {}
      let cursor = inner
      let found = 0
      while (true) {
        const start = cursor.indexOf('<arg')
        if (start < 0) break
        const afterTag = cursor.slice(start + 4)
        const gt = afterTag.indexOf('>')
        if (gt < 0) return null
        const paramName = extractXmlAttr(afterTag.slice(0, gt), 'name')
        if (!paramName) return null
        const bodyStart = afterTag.slice(gt + 1)
        const closeIdx = bodyStart.indexOf('</arg>')
        if (closeIdx < 0) return null
        const rawVal = bodyStart.slice(0, closeIdx)
        out[paramName] = coerceXmlArgValue(rawVal, this.aliases.paramType(originalTool, paramName))
        found += 1
        cursor = bodyStart.slice(closeIdx + 6)
      }
      if (found > 0) return out
    }

    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // fall through
    }
    return null
  }
}

export type WireProtocolFormat = 'openai_chat' | 'openai_responses' | 'anthropic' | 'gemini'

export interface TextProtocolRewriteContext {
  format: WireProtocolFormat
  nonce: string
  aliases: ToolAliasMap
  tools: NormalizedToolDef[]
}

export function detectWireProtocol(pathname: string): WireProtocolFormat | null {
  if (pathname.endsWith('/chat/completions')) return 'openai_chat'
  if (pathname.endsWith('/responses')) return 'openai_responses'
  if (pathname.endsWith('/messages')) return 'anthropic'
  if (pathname.includes(':generateContent') || pathname.includes(':streamGenerateContent')) {
    return 'gemini'
  }
  return null
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return { raw }
    }
  }
  return {}
}

/**
 * Rewrites an OpenAI, Anthropic, or Gemini JSON payload so client tools are encoded
 * via Paradigm 1 (XML + TypeScript signatures + nonce) and stripped from the upstream
 * `tools` field — preventing unmodified upstream AIStudio2API from using `ask_question`.
 */
export function rewriteRequestForTextProtocol(
  format: WireProtocolFormat,
  body: Record<string, unknown>,
  apiKey: string,
): { body: Record<string, unknown>; context: TextProtocolRewriteContext | null } {
  const cloned = structuredClone(body)

  if (format === 'openai_chat') {
    const rawTools = Array.isArray(cloned.tools) ? cloned.tools : []
    const defs: NormalizedToolDef[] = []
    for (const item of rawTools) {
      if (item && typeof item === 'object') {
        const fn = (item as Record<string, unknown>).function as Record<string, unknown> | undefined
        if (fn && typeof fn.name === 'string') {
          defs.push({
            name: fn.name,
            description: typeof fn.description === 'string' ? fn.description : '',
            parameters: fn.parameters as Record<string, unknown> | undefined,
          })
        }
      }
    }
    if (defs.length === 0) return { body: cloned, context: null }

    const messages = Array.isArray(cloned.messages) ? (cloned.messages as Record<string, unknown>[]) : []
    const firstUser = messages.find((m) => m.role === 'user')
    const firstUserText =
      typeof firstUser?.content === 'string' ? firstUser.content : JSON.stringify(firstUser?.content ?? '')
    const aliases = new ToolAliasMap(defs)
    const nonce = deriveSessionNonce(apiKey, firstUserText)
    const protocolPrompt = buildTextProtocolInstruction(defs, aliases, nonce)

    const toolIdToName = new Map<string, string>()
    const rewrittenMessages: Record<string, unknown>[] = []
    for (const msg of messages) {
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const parts: string[] = []
        if (typeof msg.content === 'string' && msg.content.trim()) parts.push(msg.content)
        for (const tc of msg.tool_calls as Record<string, unknown>[]) {
          const fn = tc.function as Record<string, unknown> | undefined
          const fnName = typeof fn?.name === 'string' ? fn.name : ''
          if (!fnName) continue
          if (typeof tc.id === 'string') toolIdToName.set(tc.id, fnName)
          parts.push(formatHistoryToolCall(fnName, parseJsonObject(fn?.arguments), nonce, aliases))
        }
        rewrittenMessages.push({ role: 'assistant', content: parts.join('\n') })
      } else if (msg.role === 'tool') {
        const name =
          (typeof msg.name === 'string' && msg.name) ||
          (typeof msg.tool_call_id === 'string' ? toolIdToName.get(msg.tool_call_id) : '') ||
          'tool'
        rewrittenMessages.push({
          role: 'user',
          content: formatHistoryToolResult(name, msg.content, aliases),
        })
      } else {
        rewrittenMessages.push(msg)
      }
    }

    const sysIdx = rewrittenMessages.findIndex((m) => m.role === 'system' || m.role === 'developer')
    if (sysIdx >= 0) {
      const existing = rewrittenMessages[sysIdx]!
      const prevText = typeof existing.content === 'string' ? existing.content : ''
      existing.content = prevText ? `${prevText}\n\n${protocolPrompt}` : protocolPrompt
    } else {
      rewrittenMessages.unshift({ role: 'system', content: protocolPrompt })
    }

    cloned.messages = rewrittenMessages
    delete cloned.tools
    delete cloned.tool_choice
    delete cloned.parallel_tool_calls
    return { body: cloned, context: { format, nonce, aliases, tools: defs } }
  }

  if (format === 'anthropic') {
    const rawTools = Array.isArray(cloned.tools) ? cloned.tools : []
    const defs: NormalizedToolDef[] = []
    for (const item of rawTools) {
      if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).name === 'string') {
        const rec = item as Record<string, unknown>
        defs.push({
          name: String(rec.name),
          description: typeof rec.description === 'string' ? rec.description : '',
          parameters: rec.input_schema as Record<string, unknown> | undefined,
        })
      }
    }
    if (defs.length === 0) return { body: cloned, context: null }

    const messages = Array.isArray(cloned.messages) ? (cloned.messages as Record<string, unknown>[]) : []
    const firstUser = messages.find((m) => m.role === 'user')
    const firstUserText =
      typeof firstUser?.content === 'string' ? firstUser.content : JSON.stringify(firstUser?.content ?? '')
    const aliases = new ToolAliasMap(defs)
    const nonce = deriveSessionNonce(apiKey, firstUserText)
    const protocolPrompt = buildTextProtocolInstruction(defs, aliases, nonce)

    const toolIdToName = new Map<string, string>()
    cloned.messages = messages.map((msg) => {
      if (!Array.isArray(msg.content)) return msg
      const textParts: string[] = []
      for (const block of msg.content as Record<string, unknown>[]) {
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'tool_use' && typeof block.name === 'string') {
          if (typeof block.id === 'string') toolIdToName.set(block.id, block.name)
          textParts.push(formatHistoryToolCall(block.name, parseJsonObject(block.input), nonce, aliases))
        } else if (block.type === 'tool_result') {
          const name =
            (typeof block.tool_use_id === 'string' ? toolIdToName.get(block.tool_use_id) : '') || 'tool'
          textParts.push(formatHistoryToolResult(name, block.content, aliases))
        }
      }
      return { role: msg.role, content: textParts.join('\n') }
    })

    if (typeof cloned.system === 'string' && cloned.system.trim()) {
      cloned.system = `${cloned.system}\n\n${protocolPrompt}`
    } else if (Array.isArray(cloned.system)) {
      cloned.system = [...cloned.system, { type: 'text', text: protocolPrompt }]
    } else {
      cloned.system = protocolPrompt
    }

    delete cloned.tools
    delete cloned.tool_choice
    return { body: cloned, context: { format, nonce, aliases, tools: defs } }
  }

  if (format === 'gemini') {
    const rawTools = Array.isArray(cloned.tools) ? cloned.tools : []
    const defs: NormalizedToolDef[] = []
    const keptTools: unknown[] = []
    for (const group of rawTools) {
      if (!group || typeof group !== 'object') continue
      const rec = { ...(group as Record<string, unknown>) }
      if (Array.isArray(rec.functionDeclarations)) {
        for (const fn of rec.functionDeclarations as Record<string, unknown>[]) {
          if (typeof fn?.name === 'string') {
            defs.push({
              name: fn.name,
              description: typeof fn.description === 'string' ? fn.description : '',
              parameters: (fn.parameters ?? fn.parametersJsonSchema) as Record<string, unknown> | undefined,
            })
          }
        }
        delete rec.functionDeclarations
      }
      if (Object.keys(rec).length > 0) keptTools.push(rec)
    }
    if (defs.length === 0) return { body: cloned, context: null }

    const contents = Array.isArray(cloned.contents) ? (cloned.contents as Record<string, unknown>[]) : []
    const firstUser = contents.find((c) => c.role === 'user')
    const firstUserText = JSON.stringify(firstUser?.parts ?? '')
    const aliases = new ToolAliasMap(defs)
    const nonce = deriveSessionNonce(apiKey, firstUserText)
    const protocolPrompt = buildTextProtocolInstruction(defs, aliases, nonce)

    cloned.contents = contents.map((turn) => {
      const parts = Array.isArray(turn.parts) ? (turn.parts as Record<string, unknown>[]) : []
      return {
        ...turn,
        parts: parts.map((p) => {
          if (p.functionCall && typeof p.functionCall === 'object') {
            const fc = p.functionCall as Record<string, unknown>
            return {
              text: formatHistoryToolCall(
                String(fc.name ?? ''),
                parseJsonObject(fc.args),
                nonce,
                aliases,
              ),
            }
          }
          if (p.functionResponse && typeof p.functionResponse === 'object') {
            const fr = p.functionResponse as Record<string, unknown>
            return {
              text: formatHistoryToolResult(String(fr.name ?? 'tool'), fr.response, aliases),
            }
          }
          return p
        }),
      }
    })

    const sys = cloned.systemInstruction as Record<string, unknown> | undefined
    const sysParts = Array.isArray(sys?.parts) ? [...(sys.parts as Record<string, unknown>[])] : []
    sysParts.push({ text: protocolPrompt })
    cloned.systemInstruction = { parts: sysParts }

    if (keptTools.length > 0) {
      cloned.tools = keptTools
    } else {
      delete cloned.tools
    }
    delete cloned.toolConfig
    return { body: cloned, context: { format, nonce, aliases, tools: defs } }
  }

  return { body: cloned, context: null }
}

/**
 * Strips client tools for Safe Chat (`safe_chat_tool_policy: "strip"`).
 */
export function stripClientToolsFromPayload(
  format: WireProtocolFormat | null,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const cloned = structuredClone(body)
  if (format === 'gemini' && Array.isArray(cloned.tools)) {
    const kept = cloned.tools
      .map((item) => {
        if (!item || typeof item !== 'object') return item
        const copy = { ...(item as Record<string, unknown>) }
        delete copy.functionDeclarations
        return copy
      })
      .filter((item) => item && typeof item === 'object' && Object.keys(item as object).length > 0)
    if (kept.length > 0) cloned.tools = kept
    else delete cloned.tools
    delete cloned.toolConfig
    return cloned
  }
  delete cloned.tools
  delete cloned.tool_choice
  delete cloned.functions
  delete cloned.function_call
  return cloned
}

/**
 * Strips web search tools (Google Search grounding / web_search) when a key has `allow_web_search: false`.
 */
export function stripWebSearchFromPayload(
  format: WireProtocolFormat | null,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const cloned = structuredClone(body)
  if (Array.isArray(cloned.tools)) {
    const kept = cloned.tools
      .map((item) => {
        if (!item || typeof item !== 'object') return item
        const rec = { ...(item as Record<string, unknown>) }
        if (format === 'gemini') {
          delete rec.googleSearch
          delete rec.google_search
          delete rec.googleSearchRetrieval
          return rec
        }
        const typeStr = typeof rec.type === 'string' ? rec.type.toLowerCase() : ''
        const nameStr = typeof rec.name === 'string' ? rec.name.toLowerCase() : ''
        if (typeStr.includes('web_search') || nameStr === 'web_search') {
          return null
        }
        return rec
      })
      .filter((item) => item && typeof item === 'object' && Object.keys(item as object).length > 0)
    if (kept.length > 0) cloned.tools = kept
    else delete cloned.tools
  }
  return cloned
}

/**
 * Transforms a non-streaming JSON response from upstream into native tool calls
 * when Paradigm 1 (`text_protocol`) is active.
 */
export function transformNonStreamResponseForTextProtocol(
  ctx: TextProtocolRewriteContext,
  payload: Record<string, unknown>,
): { body: Record<string, unknown>; malformed: boolean } {
  const parser = new TextProtocolStreamParser(ctx.nonce, ctx.aliases)
  const cloned = structuredClone(payload)

  if (ctx.format === 'openai_chat') {
    const choices = Array.isArray(cloned.choices) ? (cloned.choices as Record<string, unknown>[]) : []
    const first = choices[0]
    const msg = first?.message as Record<string, unknown> | undefined
    if (msg && typeof msg.content === 'string') {
      const events = [...parser.feed(msg.content), ...parser.flush()]
      const calls = events.filter((e) => e.kind === 'tool_call' && e.call).map((e) => e.call!)
      if (calls.length > 0) {
        const text = events
          .filter((e) => e.kind === 'text' && e.text)
          .map((e) => e.text)
          .join('')
          .trim()
        msg.content = text || null
        msg.tool_calls = calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.arguments) },
        }))
        first!.finish_reason = 'tool_calls'
      }
    }
    return { body: cloned, malformed: parser.malformed }
  }

  if (ctx.format === 'anthropic') {
    const content = Array.isArray(cloned.content) ? (cloned.content as Record<string, unknown>[]) : []
    const textJoined = content
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => String(b.text))
      .join('')
    if (textJoined) {
      const events = [...parser.feed(textJoined), ...parser.flush()]
      const calls = events.filter((e) => e.kind === 'tool_call' && e.call).map((e) => e.call!)
      if (calls.length > 0) {
        const nonText = content.filter((b) => b.type !== 'text')
        const cleanText = events
          .filter((e) => e.kind === 'text' && e.text)
          .map((e) => e.text)
          .join('')
          .trim()
        const nextContent: Record<string, unknown>[] = [...nonText]
        if (cleanText) nextContent.push({ type: 'text', text: cleanText })
        for (const c of calls) {
          nextContent.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments })
        }
        cloned.content = nextContent
        cloned.stop_reason = 'tool_use'
      }
    }
    return { body: cloned, malformed: parser.malformed }
  }

  if (ctx.format === 'gemini') {
    const candidates = Array.isArray(cloned.candidates)
      ? (cloned.candidates as Record<string, unknown>[])
      : []
    const cand = candidates[0]
    const content = cand?.content as Record<string, unknown> | undefined
    const parts = Array.isArray(content?.parts) ? (content.parts as Record<string, unknown>[]) : []
    const textJoined = parts
      .filter((p) => typeof p.text === 'string' && !p.thought)
      .map((p) => String(p.text))
      .join('')
    if (textJoined) {
      const events = [...parser.feed(textJoined), ...parser.flush()]
      const calls = events.filter((e) => e.kind === 'tool_call' && e.call).map((e) => e.call!)
      if (calls.length > 0) {
        const kept = parts.filter((p) => typeof p.text !== 'string' || p.thought)
        const cleanText = events
          .filter((e) => e.kind === 'text' && e.text)
          .map((e) => e.text)
          .join('')
          .trim()
        if (cleanText) kept.push({ text: cleanText })
        for (const c of calls) {
          kept.push({ functionCall: { name: c.name, args: c.arguments } })
        }
        if (content) content.parts = kept
      }
    }
    return { body: cloned, malformed: parser.malformed }
  }

  return { body: cloned, malformed: false }
}

/**
 * Stateful SSE frame transformer for OpenAI Chat Completions, Anthropic Messages,
 * and Gemini SSE streams under Paradigm 1 (`text_protocol`).
 */
export class TextProtocolSseTransformer {
  private readonly ctx: TextProtocolRewriteContext
  private readonly parser: TextProtocolStreamParser
  private toolIndex = 0
  private pendingLineBuf = ''
  private anthropicNextBlockIndex = 0
  private anthropicTextBlockIndex = -1
  private anthropicTextBlockOpen = false

  constructor(ctx: TextProtocolRewriteContext) {
    this.ctx = ctx
    this.parser = new TextProtocolStreamParser(ctx.nonce, ctx.aliases)
  }

  get malformed(): boolean {
    return this.parser.malformed
  }

  pushChunk(chunkText: string): string {
    this.pendingLineBuf += chunkText.replace(/\r\n/g, '\n')
    let out = ''
    while (true) {
      const sepIdx = this.pendingLineBuf.indexOf('\n\n')
      if (sepIdx < 0) break
      const frame = this.pendingLineBuf.slice(0, sepIdx)
      this.pendingLineBuf = this.pendingLineBuf.slice(sepIdx + 2)
      out += this.transformFrame(frame)
    }
    return out
  }

  finish(): string {
    let out = ''
    if (this.pendingLineBuf.trim()) {
      out += this.transformFrame(this.pendingLineBuf)
      this.pendingLineBuf = ''
    }
    const trailing = this.parser.flush()
    if (trailing.length > 0) {
      if (this.ctx.format === 'openai_chat') {
        out += this.renderOpenAiEvents(trailing, {
          id: 'chatcmpl-bsm',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {} }],
        })
      } else if (this.ctx.format === 'gemini') {
        out += this.renderGeminiEvents(trailing)
      } else if (this.ctx.format === 'anthropic') {
        out += this.renderAnthropicEvents(trailing)
      }
    }
    return out
  }

  private transformFrame(frame: string): string {
    const lines = frame.split('\n')
    const dataLines = lines.filter((l) => l.startsWith('data:'))
    if (dataLines.length === 0) return `${frame}\n\n`
    const payloadStr = dataLines.map((l) => l.slice(5).trimStart()).join('\n').trim()
    if (payloadStr === '[DONE]') {
      const flushed = this.parser.flush()
      let prefix = ''
      if (flushed.length > 0) {
        if (this.ctx.format === 'openai_chat') {
          prefix = this.renderOpenAiEvents(flushed, {
            id: 'chatcmpl-bsm',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {} }],
          })
        } else if (this.ctx.format === 'gemini') {
          prefix = this.renderGeminiEvents(flushed)
        }
      }
      return `${prefix}data: [DONE]\n\n`
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(payloadStr) as Record<string, unknown>
    } catch {
      return `${frame}\n\n`
    }

    if (this.ctx.format === 'openai_chat') {
      const choices = Array.isArray(parsed.choices) ? (parsed.choices as Record<string, unknown>[]) : []
      const first = choices[0]
      const delta = first?.delta as Record<string, unknown> | undefined
      if (delta && typeof delta.content === 'string') {
        const events = this.parser.feed(delta.content)
        if (events.length === 0) return ''
        return this.renderOpenAiEvents(events, parsed)
      }
      if (first && first.finish_reason === 'stop' && this.parser.called) {
        first.finish_reason = 'tool_calls'
        return `data: ${JSON.stringify(parsed)}\n\n`
      }
      return `${frame}\n\n`
    }

    if (this.ctx.format === 'anthropic') {
      const evType = typeof parsed.type === 'string' ? parsed.type : ''
      if (evType === 'content_block_start') {
        const idx = typeof parsed.index === 'number' ? parsed.index : this.anthropicNextBlockIndex
        this.anthropicNextBlockIndex = Math.max(this.anthropicNextBlockIndex, idx + 1)
        const block = parsed.content_block as Record<string, unknown> | undefined
        if (block?.type === 'text') {
          this.anthropicTextBlockIndex = idx
          this.anthropicTextBlockOpen = true
        }
        return `${frame}\n\n`
      }
      if (evType === 'content_block_delta') {
        const delta = parsed.delta as Record<string, unknown> | undefined
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          const events = this.parser.feed(delta.text)
          if (events.length === 0) return ''
          return this.renderAnthropicEvents(events)
        }
        return `${frame}\n\n`
      }
      if (evType === 'content_block_stop') {
        const idx = typeof parsed.index === 'number' ? parsed.index : -1
        if (idx === this.anthropicTextBlockIndex) {
          const flushed = this.parser.flush()
          let out = flushed.length > 0 ? this.renderAnthropicEvents(flushed) : ''
          if (this.anthropicTextBlockOpen) {
            this.anthropicTextBlockOpen = false
            out += `${frame}\n\n`
          }
          return out
        }
        return `${frame}\n\n`
      }
      if (evType === 'message_delta') {
        const flushed = this.parser.flush()
        let prefix = flushed.length > 0 ? this.renderAnthropicEvents(flushed) : ''
        if (this.anthropicTextBlockOpen && this.parser.called) {
          this.anthropicTextBlockOpen = false
          prefix =
            `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: this.anthropicTextBlockIndex })}\n\n` +
            prefix
        }
        const delta = parsed.delta as Record<string, unknown> | undefined
        if (delta && this.parser.called) {
          delta.stop_reason = 'tool_use'
          return `${prefix}event: message_delta\ndata: ${JSON.stringify(parsed)}\n\n`
        }
        return `${prefix}${frame}\n\n`
      }
      return `${frame}\n\n`
    }

    if (this.ctx.format === 'gemini') {
      const candidates = Array.isArray(parsed.candidates)
        ? (parsed.candidates as Record<string, unknown>[])
        : []
      const cand = candidates[0]
      const content = cand?.content as Record<string, unknown> | undefined
      const parts = Array.isArray(content?.parts) ? (content.parts as Record<string, unknown>[]) : []
      const textPart = parts.find((p) => typeof p.text === 'string' && !p.thought)
      if (textPart && typeof textPart.text === 'string') {
        const events = this.parser.feed(textPart.text)
        const nextParts = parts.filter((p) => p !== textPart)
        for (const ev of events) {
          if (ev.kind === 'text' && ev.text) nextParts.push({ text: ev.text })
          if (ev.kind === 'tool_call' && ev.call) {
            nextParts.push({ functionCall: { name: ev.call.name, args: ev.call.arguments } })
          }
        }
        if (nextParts.length === 0) return ''
        if (content) content.parts = nextParts
        return `data: ${JSON.stringify(parsed)}\n\n`
      }
    }

    return `${frame}\n\n`
  }

  private renderGeminiEvents(events: TextProtocolEvent[]): string {
    const parts: Record<string, unknown>[] = []
    for (const ev of events) {
      if (ev.kind === 'text' && ev.text) parts.push({ text: ev.text })
      if (ev.kind === 'tool_call' && ev.call) {
        parts.push({ functionCall: { name: ev.call.name, args: ev.call.arguments } })
      }
    }
    if (parts.length === 0) return ''
    return `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts } }] })}\n\n`
  }

  private renderAnthropicEvents(events: TextProtocolEvent[]): string {
    let out = ''
    for (const ev of events) {
      if (ev.kind === 'text' && ev.text) {
        if (!this.anthropicTextBlockOpen) {
          this.anthropicTextBlockIndex = this.anthropicNextBlockIndex++
          this.anthropicTextBlockOpen = true
          out += `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: this.anthropicTextBlockIndex,
            content_block: { type: 'text', text: '' },
          })}\n\n`
        }
        out += `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: this.anthropicTextBlockIndex,
          delta: { type: 'text_delta', text: ev.text },
        })}\n\n`
      } else if (ev.kind === 'tool_call' && ev.call) {
        if (this.anthropicTextBlockOpen) {
          this.anthropicTextBlockOpen = false
          out += `event: content_block_stop\ndata: ${JSON.stringify({
            type: 'content_block_stop',
            index: this.anthropicTextBlockIndex,
          })}\n\n`
        }
        const blockIdx = this.anthropicNextBlockIndex++
        out += `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: blockIdx,
          content_block: { type: 'tool_use', id: ev.call.id, name: ev.call.name, input: {} },
        })}\n\n`
        out += `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: blockIdx,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(ev.call.arguments) },
        })}\n\n`
        out += `event: content_block_stop\ndata: ${JSON.stringify({
          type: 'content_block_stop',
          index: blockIdx,
        })}\n\n`
      }
    }
    return out
  }

  private renderOpenAiEvents(
    events: TextProtocolEvent[],
    template: Record<string, unknown>,
  ): string {
    let out = ''
    for (const ev of events) {
      const frameObj = structuredClone(template)
      const choices = (frameObj.choices as Record<string, unknown>[]) ?? [{ index: 0, delta: {} }]
      const first = choices[0] ?? { index: 0, delta: {} }
      if (ev.kind === 'text' && ev.text) {
        first.delta = { content: ev.text }
        out += `data: ${JSON.stringify(frameObj)}\n\n`
      } else if (ev.kind === 'tool_call' && ev.call) {
        first.delta = {
          tool_calls: [
            {
              index: this.toolIndex++,
              id: ev.call.id,
              type: 'function',
              function: {
                name: ev.call.name,
                arguments: JSON.stringify(ev.call.arguments),
              },
            },
          ],
        }
        out += `data: ${JSON.stringify(frameObj)}\n\n`
      }
    }
    return out
  }
}
