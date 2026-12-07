export type BuildClientId =
  | 'opencode'
  | 'opendevin'
  | 'claude-code'
  | 'codex'
  | 'cherry-studio'
  | 'curl'

export type BuildAddressingMode = 'unified_suffix' | 'dedicated_prefix'

export interface BuildClientSnippetInput {
  client: BuildClientId
  addressing: BuildAddressingMode
  origin: string
  apiKey: string
  baseModel: string
  scope: 'hybrid' | 'build_only'
  allowCodingAgent: boolean
  agentToolMode?: 'ask_question' | 'text_protocol' | 'mcp_tunnel'
}

export interface BuildClientSnippet {
  title: string
  filename: string
  language: string
  code: string
  note: string
}

export function generateBuildClientSnippet(input: BuildClientSnippetInput): BuildClientSnippet {
  const origin = input.origin.replace(/\/+$/, '') || 'http://127.0.0.1:2080'
  const apiKey = input.apiKey.trim() || 'bld_your_managed_key_here'
  const baseModel = input.baseModel.replace(/-build-agent$|-build$/, '') || 'gemini-2.5-pro'
  const safeModel = `${baseModel}-build`
  const agentModel = `${baseModel}-build-agent`
  const unifiedBaseUrl = `${origin}/v1`
  const safePrefixUrl = `${origin}/build/v1`
  const agentPrefixUrl = `${origin}/build/agent/v1`

  const effectiveSafeBase = input.addressing === 'dedicated_prefix' ? safePrefixUrl : unifiedBaseUrl
  const effectiveAgentBase =
    input.addressing === 'dedicated_prefix' ? agentPrefixUrl : unifiedBaseUrl
  const effectiveSafeModel = input.addressing === 'dedicated_prefix' ? baseModel : safeModel
  const effectiveAgentModel = input.addressing === 'dedicated_prefix' ? baseModel : agentModel

  switch (input.client) {
    case 'opencode': {
      const modelsObj: Record<string, { name: string }> = {}
      if (input.scope === 'hybrid') {
        modelsObj[baseModel] = { name: `${baseModel} (Playground Worker)` }
      }
      modelsObj[effectiveSafeModel] = { name: `${baseModel} (Build Safe Chat)` }
      if (input.allowCodingAgent) {
        modelsObj[effectiveAgentModel] = { name: `${baseModel} (Build Coding Agent)` }
      }
      const config = {
        $schema: 'https://opencode.ai/config.json',
        provider: {
          aistudio_build: {
            npm: '@ai-sdk/openai-compatible',
            name: 'AIStudio2API Build Safe',
            options: {
              baseURL: effectiveSafeBase,
              apiKey,
            },
            models: modelsObj,
          },
        },
        model: `aistudio_build/${input.allowCodingAgent ? effectiveAgentModel : effectiveSafeModel}`,
        small_model: `aistudio_build/${input.scope === 'hybrid' ? baseModel : effectiveSafeModel}`,
      }
      return {
        title: 'OpenCode',
        filename: 'opencode.json',
        language: 'json',
        code: JSON.stringify(config, null, 2),
        note:
          input.addressing === 'unified_suffix'
            ? 'Uses one Hybrid /v1 endpoint so Planner can use -build, Coding Agent can use -build-agent, and high-volume workers can stay on Playground.'
            : 'Uses dedicated /build/v1 prefix so clients that reject custom model suffixes can send clean base model IDs.',
      }
    }

    case 'opendevin': {
      const targetModel = input.allowCodingAgent ? effectiveAgentModel : effectiveSafeModel
      const targetUrl = input.allowCodingAgent ? effectiveAgentBase : effectiveSafeBase
      const code = [
        '[llm]',
        `model = "openai/${targetModel}"`,
        `base_url = "${targetUrl}"`,
        `api_key = "${apiKey}"`,
        'temperature = 0.2',
        '',
        '# Optional dedicated Safe Chat planner profile:',
        '[llm.planner]',
        `model = "openai/${effectiveSafeModel}"`,
        `base_url = "${effectiveSafeBase}"`,
        `api_key = "${apiKey}"`,
      ].join('\n')
      return {
        title: 'OpenDevin / OpenHands CLI',
        filename: 'config.toml',
        language: 'toml',
        code,
        note: 'Route OpenHands planning to Safe Chat (-build) and keep heavy bash/test loops on Playground when using a Hybrid key.',
      }
    }

    case 'claude-code': {
      const targetModel = input.allowCodingAgent ? effectiveAgentModel : effectiveSafeModel
      const targetOrigin =
        input.addressing === 'dedicated_prefix'
          ? input.allowCodingAgent
            ? `${origin}/build/agent`
            : `${origin}/build`
          : origin
      const code = [
        `export ANTHROPIC_BASE_URL="${targetOrigin}"`,
        `export ANTHROPIC_AUTH_TOKEN="${apiKey}"`,
        `export ANTHROPIC_MODEL="${targetModel}"`,
        `export ANTHROPIC_SMALL_FAST_MODEL="${input.scope === 'hybrid' ? baseModel : effectiveSafeModel}"`,
        'claude',
      ].join('\n')
      return {
        title: 'Claude Code',
        filename: 'claude-code.sh',
        language: 'bash',
        code,
        note: 'Anthropic Messages API requests are transparently guarded and translated by the Build Safe Mode sidecar.',
      }
    }

    case 'codex': {
      const targetModel = input.allowCodingAgent ? effectiveAgentModel : effectiveSafeModel
      const targetUrl = input.allowCodingAgent ? effectiveAgentBase : effectiveSafeBase
      const code = [
        `model = "${targetModel}"`,
        'model_provider = "aistudio_build"',
        '',
        '[model_providers.aistudio_build]',
        'name = "AIStudio2API Build Safe"',
        `base_url = "${targetUrl}"`,
        'env_key = "AISTUDIO_BUILD_API_KEY"',
        'wire_api = "chat"',
        '',
        `# export AISTUDIO_BUILD_API_KEY="${apiKey}"`,
      ].join('\n')
      return {
        title: 'Codex CLI',
        filename: '~/.codex/config.toml',
        language: 'toml',
        code,
        note: 'Set AISTUDIO_BUILD_API_KEY in your shell environment and use Coding Agent mode (text_protocol recommended) for tool calls.',
      }
    }

    case 'cherry-studio': {
      const code = [
        `Provider Type : OpenAI Compatible`,
        `API Host      : ${effectiveSafeBase}`,
        `API Key       : ${apiKey}`,
        `Safe Chat ID  : ${effectiveSafeModel}`,
        ...(input.allowCodingAgent ? [`Agent ID      : ${effectiveAgentModel}`] : []),
        ...(input.scope === 'hybrid' ? [`Playground ID : ${baseModel}`] : []),
      ].join('\n')
      return {
        title: 'Cherry Studio',
        filename: 'cherry-studio.txt',
        language: 'text',
        code,
        note: 'Paste API Host and API Key in Settings -> Model Providers -> OpenAI Compatible, then click Fetch Models.',
      }
    }

    case 'curl':
    default: {
      const code = [
        `curl -sS "${effectiveSafeBase}/chat/completions" \\`,
        `  -H "Authorization: Bearer ${apiKey}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{`,
        `    "model": "${effectiveSafeModel}",`,
        `    "messages": [`,
        `      {"role": "user", "content": "Review this architecture plan for edge cases."}`,
        `    ]`,
        `  }'`,
      ].join('\n')
      return {
        title: 'cURL / SDK',
        filename: 'request.sh',
        language: 'bash',
        code,
        note: 'Verify live route authorization, pacing, and model isolation directly from your terminal.',
      }
    }
  }
}
