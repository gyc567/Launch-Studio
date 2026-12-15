import { starter } from '../starter-meta'
import { json } from '../request'
import { object } from './contracts'
import type { liveTools } from './http'

const protocolVersion = '2025-11-25'
type RpcId = string | number | null

function result(id: RpcId, value: unknown) {
  return json({ jsonrpc: '2.0', id, result: value })
}

function error(id: RpcId, code: number, message: string, status = 200) {
  return json({ jsonrpc: '2.0', id, error: { code, message } }, status)
}

export async function liveMcpResponse(message: Record<string, unknown> | null, headerVersion: string | null,
  live: ReturnType<typeof liveTools>) {
  if (!message) return error(null, -32700, 'Invalid JSON', 400)
  const { jsonrpc, method, id } = message
  if (jsonrpc !== '2.0' || typeof method !== 'string') return error(null, -32600, 'Invalid request', 400)
  const requestId = typeof id === 'string' || (typeof id === 'number' && Number.isInteger(id)) ? id : null
  if (headerVersion && headerVersion !== protocolVersion) return error(requestId, -32600, 'Unsupported protocol version', 400)
  if (id === undefined && (method === 'notifications/initialized' || method === 'notifications/cancelled')) {
    return new Response(null, { status: 202 })
  }
  if (requestId === null) return error(null, -32600, 'Invalid request id', 400)
  const params = object(message.params)
  switch (method) {
    case 'initialize':
      if (typeof params?.protocolVersion !== 'string') return error(requestId, -32602, 'Protocol version required')
      return result(requestId, { protocolVersion, capabilities: { tools: { listChanged: false } },
        serverInfo: { name: live.name, version: starter.version } })
    case 'ping':
      return result(requestId, {})
    case 'tools/list':
      return result(requestId, { tools: live.tools })
    case 'tools/call': {
      const name = params?.name
      if (typeof name !== 'string' || !live.tools.some(option => option.name === name)) {
        return error(requestId, -32602, 'Unknown tool')
      }
      const args = params?.arguments === undefined ? {} : object(params.arguments)
      if (!args) return error(requestId, -32602, 'Invalid tool arguments')
      const output = await live.call(name, args)
      return result(requestId, { content: [{ type: 'text', text: JSON.stringify(output.value) }],
        structuredContent: output.value, isError: output.error ?? false })
    }
    default:
      return error(requestId, -32601, 'Method not found')
  }
}
