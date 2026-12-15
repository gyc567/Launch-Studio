import { generateDemo } from './live-provider'
import { starter } from './starter-meta'

const protocolVersion = '2025-11-25'
const toolName = 'preview_launch'
const tool = {
  name: toolName,
  description: 'Preview a pre-made product launch sample.',
  inputSchema: {
    type: 'object',
    properties: { intro: { type: 'string', minLength: 1, maxLength: 500 } },
    required: ['intro'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
}
const responseHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
type RpcId = string | number | null

function result(id: RpcId, value: unknown) {
  return Response.json({ jsonrpc: '2.0', id, result: value }, { headers: responseHeaders })
}

function error(id: RpcId, code: number, message: string, status = 200) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status, headers: responseHeaders })
}

function record(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function mcpResponse(message: Record<string, unknown> | null, headerVersion: string | null, hasLaunchKit: boolean) {
  if (!message) return error(null, -32700, 'Invalid JSON', 400)
  const { jsonrpc, method, id } = message
  if (jsonrpc !== '2.0' || typeof method !== 'string') return error(null, -32600, 'Invalid request', 400)
  const requestId = typeof id === 'string' || (typeof id === 'number' && Number.isInteger(id)) ? id : null
  if (headerVersion && headerVersion !== protocolVersion) return error(requestId, -32600, 'Unsupported protocol version', 400)
  if (id === undefined && (method === 'notifications/initialized' || method === 'notifications/cancelled')) {
    return new Response(null, { status: 202, headers: responseHeaders })
  }
  if (requestId === null) return error(null, -32600, 'Invalid request id', 400)

  const params = record(message.params)
  switch (method) {
    case 'initialize':
      if (typeof params?.protocolVersion !== 'string') return error(requestId, -32602, 'Protocol version required')
      return result(requestId, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'launch-studio-demo', version: starter.version },
      })
    case 'ping':
      return result(requestId, {})
    case 'tools/list':
      return result(requestId, { tools: [tool] })
    case 'tools/call': {
      if (params?.name !== toolName) return error(requestId, -32602, 'Unknown tool')
      const args = record(params.arguments)
      const intro = args?.intro
      if (!args || Object.keys(args).length !== 1 || typeof intro !== 'string' || !intro.trim() || intro.length > 500) {
        return error(requestId, -32602, 'Provide one product description of at most 500 characters')
      }
      const sample = generateDemo({ kind: hasLaunchKit ? 'launch-assistant' : 'agent-api', intro })
      const preview = {
        mode: sample.mode,
        assets: sample.assets.map(asset => ({ asset, path: '/api/assets/' + asset })),
      }
      return result(requestId, {
        content: [{ type: 'text', text: JSON.stringify(preview) }],
        structuredContent: preview,
      })
    }
    default:
      return error(requestId, -32601, 'Method not found')
  }
}
