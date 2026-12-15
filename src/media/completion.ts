import * as analytics from '../analytics'
import type { MediaView } from './contracts'

const storageKey = 'starter.liveCompletion'
const reported = new Set<string>()

export function reportCompletion(previous: MediaView | undefined, current: MediaView, siteKey: string) {
  if (!previous || previous.taskId !== current.taskId || previous.mode !== 'live' ||
      ['succeeded', 'failed', 'canceled'].includes(previous.status) ||
      current.kind !== 'launch-assistant' || current.mode !== 'live' || current.status !== 'succeeded' ||
      !current.taskId || !current.assets.some(file => file.asset === 'film')) return
  if (!('recordRealCompletion' in analytics) || typeof analytics.recordRealCompletion !== 'function') return
  const taskId = current.taskId
  if (reported.has(taskId)) return
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? '[]')
    const recent: unknown[] = Array.isArray(value) ? value : []
    if (recent.includes(taskId)) return
    if (!analytics.recordRealCompletion(siteKey)) return
    reported.add(taskId)
    window.localStorage.setItem(storageKey, JSON.stringify([taskId, ...recent.slice(0, 79)]))
  } catch {
    if (!reported.has(taskId) && analytics.recordRealCompletion(siteKey)) reported.add(taskId)
  }
}
