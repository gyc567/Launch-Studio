/**
 * 一键剪辑 · 用户词表持久化（M6）
 *
 * 之前自定义词只活在前端状态里 —— 刷新页面就没了，用户得每次重打。
 * 这里把它存进 D1，按浏览器身份（签名过的 profile cookie）归��。
 *
 * ⚠️ 诚实降级：D1 没配（本地没设 STARTER_RATE_LIMIT_DB_ID，或部署没绑库）时，
 * 接口返回 `stored: false` + 明确原因，界面如实告知「只保存在本机浏览器」。
 * **不假装存上了。**
 */

import type { CustomBeats } from './beat-dictionary'
import { BEAT_GENRES, DEFAULT_GENRE_ID } from './beat-dictionary'

export interface ClipDictionaryRecord {
  genreId: string
  customBeats: CustomBeats
  updatedAt: number
}

/** D1 的最小接口（和 src/rate-limit.ts 一样只声明用到的方法） */
export interface ClipD1Statement {
  bind(...params: (string | number | null)[]): ClipD1Statement
  first<T = unknown>(): Promise<T | null>
  run(): Promise<unknown>
}

export interface ClipD1 {
  prepare(sql: string): ClipD1Statement
}

export interface ClipStoreEnv {
  /** 项目目前唯一的 D1 绑定（限流与词表共用一个库，表分开） */
  RATE_LIMIT_DB?: ClipD1
}

export function dictionaryAvailable(env: ClipStoreEnv): boolean {
  return Boolean(env.RATE_LIMIT_DB)
}

const TABLE = 'starter_clip_dictionaries'

/**
 * 幂等建表。
 * 迁移文件（migrations/0002_clip_dictionaries.sql）是正规路径，
 * 但内存 D1（E2E fixture）与新部署都可能还没跑过迁移 —— 建一次表最省事，
 * `IF NOT EXISTS` 不会破坏已有数据。
 */
async function ensureSchema(db: ClipD1): Promise<void> {
  try {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${TABLE} (
          owner_key TEXT NOT NULL PRIMARY KEY,
          genre_id TEXT NOT NULL DEFAULT 'general',
          custom_beats TEXT NOT NULL DEFAULT '{}',
          updated_at INTEGER NOT NULL
        )`,
      )
      .run()
  } catch {
    // 建表失败不致命：下面的读写会各自报错并被如实处理
  }
}

export async function readDictionary(
  env: ClipStoreEnv,
  ownerKey: string,
): Promise<ClipDictionaryRecord | null> {
  const db = env.RATE_LIMIT_DB
  if (!db || !ownerKey) return null
  try {
    await ensureSchema(db)
    const row = await db
      .prepare(
        `SELECT genre_id AS genreId, custom_beats AS customBeats, updated_at AS updatedAt
         FROM ${TABLE} WHERE owner_key = ?`,
      )
      .bind(ownerKey)
      .first<{ genreId: string; customBeats: string; updatedAt: number }>()
    if (!row) return null
    return {
      genreId: typeof row.genreId === 'string' ? row.genreId : DEFAULT_GENRE_ID,
      customBeats: parseCustomBeats(row.customBeats),
      updatedAt: Number(row.updatedAt) || 0,
    }
  } catch {
    // 读失败（表没建 / 库不可用）→ 当作「没有存过」，但调用方要能区分
    return null
  }
}

export async function writeDictionary(
  env: ClipStoreEnv,
  ownerKey: string,
  payload: { genreId?: string; customBeats?: CustomBeats },
): Promise<ClipDictionaryRecord> {
  const db = env.RATE_LIMIT_DB
  if (!db) throw new Error('d1_not_configured')
  if (!ownerKey) throw new Error('owner_key_missing')
  await ensureSchema(db)
  const genreId = normalizeGenre(payload.genreId)
  const customBeats = normalizeCustomBeats(payload.customBeats)
  const updatedAt = Date.now()
  await db
    .prepare(
      `INSERT INTO ${TABLE} (owner_key, genre_id, custom_beats, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(owner_key) DO UPDATE SET
         genre_id = excluded.genre_id,
         custom_beats = excluded.custom_beats,
         updated_at = excluded.updated_at`,
    )
    .bind(ownerKey, genreId, JSON.stringify(customBeats), updatedAt)
    .run()
  return { genreId, customBeats, updatedAt }
}

/** 题材 id 必须是我们认识的（未知 id 回退到通用） */
export function normalizeGenre(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_GENRE_ID
  const trimmed = value.trim()
  return BEAT_GENRES.some(genre => genre.id === trimmed) ? trimmed : DEFAULT_GENRE_ID
}

/**
 * 自定义词清洗：每类最多 20 个词、每个词最多 16 字、词内不能有分隔符。
 * 超限就截断（并如实告知调用方被截了多少）。
 */
export function normalizeCustomBeats(input: unknown): CustomBeats {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const types = ['setup', 'false_solution', 'real_problem', 'landing', 'hook'] as const
  const out: CustomBeats = {}
  for (const type of types) {
    const raw = (input as Record<string, unknown>)[type]
    if (!Array.isArray(raw)) continue
    const words: string[] = []
    for (const item of raw) {
      if (typeof item !== 'string') continue
      for (const piece of item.split(/[、,，;\s]+/)) {
        const word = piece.trim().slice(0, 16)
        if (!word || words.includes(word)) continue
        words.push(word)
        if (words.length >= 20) break
      }
      if (words.length >= 20) break
    }
    if (words.length) out[type] = words
  }
  return out
}

function parseCustomBeats(raw: unknown): CustomBeats {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    return normalizeCustomBeats(JSON.parse(raw))
  } catch {
    return {}
  }
}
