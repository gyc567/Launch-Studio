export const defaultEvoLinkOutputHosts = Object.freeze(['files.evolink.ai', 'cdn.evolink.ai'])

const hostname = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i

export function outputHosts(value: unknown): readonly string[] | null {
  if (value === undefined) return defaultEvoLinkOutputHosts
  if (!Array.isArray(value) || !value.length ||
      value.some(host => typeof host !== 'string' || host.length > 253 || !hostname.test(host))) return null
  return [...new Set(value.map(host => host.toLowerCase()))]
}
