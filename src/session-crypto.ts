/**
 * cookie 签名工具（HMAC-SHA256）。
 *
 * 原来这些函数是 server.ts 的私有实现，一键剪辑的「浏览器身份 cookie」也需要用，
 * 就抽到这里 —— 免得 clip-api 反向 import server.ts 造成循环依赖。
 */

const encoder = new TextEncoder()

async function key(secret: string) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

function decode(value: string) {
  try { return Uint8Array.from(atob(value), char => char.charCodeAt(0)) }
  catch { return new Uint8Array() }
}

export async function sign(secret: string, body: string) {
  const signature = await crypto.subtle.sign('HMAC', await key(secret), encoder.encode(body))
  return btoa(String.fromCharCode(...new Uint8Array(signature)))
}

export async function verify(secret: string, body: string, signature: string) {
  return crypto.subtle.verify('HMAC', await key(secret), decode(signature), encoder.encode(body))
}
