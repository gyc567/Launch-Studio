export const jsonHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

export function json(value: unknown, status = 200, headers?: HeadersInit) {
  return Response.json(value, { status, headers: { ...jsonHeaders, ...headers } })
}

/**
 * 读 JSON 请求体。默认上限 8KB（普通表单级 payload）。
 * 需要传大对象（例如出片时把二创剧本一起带上）时显式放宽 maxBytes。
 */
export async function readJson(request: Request, maxBytes = 8192) {
  if (!request.headers.get('content-type')?.startsWith('application/json') || !request.body) return null
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
    const data: unknown = JSON.parse(text + decoder.decode())
    return data && typeof data === 'object' ? data as Record<string, unknown> : null
  } catch { return null }
  finally { reader.releaseLock() }
}
