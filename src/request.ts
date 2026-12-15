export const jsonHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

export function json(value: unknown, status = 200, headers?: HeadersInit) {
  return Response.json(value, { status, headers: { ...jsonHeaders, ...headers } })
}

export async function readJson(request: Request) {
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
      if (total > 8192) {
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
