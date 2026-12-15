import {
  assertUserActive, emailAddress, issueSessionForUser, loginHash, scopeGuard, sendVerificationEmailForUser,
  type AccountContext, type IdentityEnv,
} from './accounts.ts'
import { bytes, CommerceError, digest, hex, now, same, sql, token, validToken, type Database } from './db.ts'
import { renderMailTemplate, resolveMailProvider } from './mail/index.ts'
import { locale } from './messages.ts'
import { enforceRateLimit, RATE_LIMITS } from './rate-limit.ts'

// Cloudflare Workers Web Crypto PBKDF2 supports up to 100,000 iterations.
export const PBKDF2_ITERATIONS = 100_000
const SALT_BYTES = 16
const DERIVED_BITS = 256
const DUMMY_SALT = '00112233445566778899aabbccddeeff'
const DUMMY_HASH = '0'.repeat(64)

export function passwordAuthEnabled(env: IdentityEnv): boolean {
  return env.COMMERCE_PASSWORD_AUTH === 'true'
}

export function validatePasswordStrength(input: unknown): string {
  if (typeof input !== 'string' || input.length < 10 || input.length > 128) {
    throw new CommerceError('weak_password', 400)
  }
  const hasLetter = /[A-Za-z]/.test(input)
  const hasDigit = /\d/.test(input)
  if (!hasLetter || !hasDigit) {
    throw new CommerceError('weak_password', 400)
  }
  return input
}

function fromHex(value: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(value.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export async function hashPassword(password: string, saltHex?: string, iterations = PBKDF2_ITERATIONS) {
  const saltBytes = saltHex ? fromHex(saltHex) : crypto.getRandomValues(new Uint8Array(SALT_BYTES))
  const salt = saltHex ?? hex(saltBytes)
  const keyMaterial = await crypto.subtle.importKey('raw', bytes(password), 'PBKDF2', false, ['deriveBits'])
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    keyMaterial,
    DERIVED_BITS,
  )
  return { hash: hex(derived), salt, iterations }
}

export async function verifyPassword(password: string, stored: { password_hash: string; salt: string; iterations: number } | null) {
  const salt = stored?.salt ?? DUMMY_SALT
  const iterations = stored?.iterations ?? PBKDF2_ITERATIONS
  const expected = stored?.password_hash ?? DUMMY_HASH
  const derived = await hashPassword(password, salt, iterations)
  return Boolean(stored) && same(derived.hash, expected)
}

export async function registerWithPassword(
  db: Database,
  env: IdentityEnv,
  request: Request,
  data: Record<string, unknown>,
): Promise<{ setCookie: string; emailVerified: false; verificationEmailSent: boolean; mailConfigured: boolean }> {
  if (!passwordAuthEnabled(env)) throw new CommerceError('not_found', 404)
  const address = emailAddress(data.email)
  const password = validatePasswordStrength(data.password)
  const key = await loginHash(env, `email:${address}`)
  await enforceRateLimit(db, env, request, RATE_LIMITS.passwordAuth, key)

  const existing = await sql(db, 'SELECT id FROM starter_users WHERE login_hash = ?', key).first<{ id: string }>()
  if (existing) {
    await assertUserActive(db, existing.id)
    const hasCred = await sql(db, 'SELECT 1 FROM starter_password_credentials WHERE user_id = ?', existing.id).first()
    if (hasCred) throw new CommerceError('account_exists', 409)
    // Existing passwordless user must authenticate first and use /auth/password/change to prevent takeover.
    throw new CommerceError('account_exists', 409)
  }

  const userId = crypto.randomUUID()
  const accountId = crypto.randomUUID()
  const hashed = await hashPassword(password)
  const timestamp = now()
  await db.batch([
    sql(db, 'INSERT INTO starter_users(id, login_hash, email_verified) VALUES (?, ?, 0)', userId, key),
    sql(db, "INSERT INTO starter_accounts(id, kind, personal_user) VALUES (?, 'personal', ?)", accountId, userId),
    sql(db, "INSERT INTO starter_members(account_id, user_id, role) VALUES (?, ?, 'owner')", accountId, userId),
    sql(db, `INSERT INTO starter_password_credentials(user_id, password_hash, salt, iterations, updated_at)
      VALUES (?, ?, ?, ?, ?)`, userId, hashed.hash, hashed.salt, hashed.iterations, timestamp),
  ])
  const setCookie = await issueSessionForUser(db, userId, new URL(request.url), request)
  const delivery = await sendVerificationEmailForUser(db, env, userId, address, key, 'verify_email', data.language)
  return {
    setCookie,
    emailVerified: false,
    verificationEmailSent: delivery.sent,
    mailConfigured: delivery.mailConfigured,
  }
}

export async function loginWithPassword(
  db: Database,
  env: IdentityEnv,
  request: Request,
  data: Record<string, unknown>,
): Promise<string> {
  if (!passwordAuthEnabled(env)) throw new CommerceError('not_found', 404)
  const address = emailAddress(data.email)
  const password = typeof data.password === 'string' && data.password.length <= 128 ? data.password : ''
  if (!password) throw new CommerceError('invalid_credentials', 401)

  const key = await loginHash(env, 'email:' + address)
  await enforceRateLimit(db, env, request, RATE_LIMITS.passwordAuth, key)

  const row = await sql(db, `SELECT u.id, c.password_hash, c.salt, c.iterations
    FROM starter_users u
    LEFT JOIN starter_password_credentials c ON c.user_id = u.id
    WHERE u.login_hash = ?`, key)
    .first<{ id: string; password_hash: string | null; salt: string | null; iterations: number | null }>()

  const stored = row?.password_hash && row.salt && row.iterations
    ? { password_hash: row.password_hash, salt: row.salt, iterations: row.iterations }
    : null
  const matched = await verifyPassword(password, stored)
  if (!matched || !row) throw new CommerceError('invalid_credentials', 401)
  await assertUserActive(db, row.id)
  return issueSessionForUser(db, row.id, new URL(request.url), request)
}

export async function requestPasswordReset(
  db: Database,
  env: IdentityEnv,
  request: Request,
  data: Record<string, unknown>,
): Promise<void> {
  if (!passwordAuthEnabled(env)) throw new CommerceError('not_found', 404)
  const address = emailAddress(data.email)
  const provider = resolveMailProvider(env)
  if (!provider || !env.COMMERCE_EMAIL_FROM || !env.COMMERCE_ORIGIN) {
    throw new CommerceError('mail_unavailable', 503)
  }
  const key = await loginHash(env, 'email:' + address)
  await enforceRateLimit(db, env, request, RATE_LIMITS.passwordAuth, key)

  const user = await sql(db, 'SELECT id FROM starter_users WHERE login_hash = ?', key).first<{ id: string }>()
  // Always succeed silently to prevent email enumeration.
  if (!user) return
  try {
    await assertUserActive(db, user.id)
  } catch {
    return
  }

  const raw = token()
  const hash = await digest(raw)
  const when = now()
  await db.batch([
    sql(db, 'DELETE FROM starter_password_resets WHERE expires <= ?', when),
    sql(db, 'INSERT INTO starter_password_resets(token_hash, user_id, expires, consumed_by) VALUES (?, ?, ?, NULL)',
      hash, user.id, when + 900),
  ])

  const lang = locale(data.language)
  const link = new URL('/account', env.COMMERCE_ORIGIN)
  link.searchParams.set('lang', lang)
  link.hash = 'reset=' + raw
  const rendered = renderMailTemplate('password_reset', lang, { actionUrl: link.href })
  try {
    await provider.send({
      from: env.COMMERCE_EMAIL_FROM,
      to: address,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    })
  } catch {
    await sql(db, 'DELETE FROM starter_password_resets WHERE token_hash = ?', hash).run()
    throw new CommerceError('mail_unavailable', 503)
  }
}

export async function resetPasswordWithToken(
  db: Database,
  env: IdentityEnv,
  request: Request,
  data: Record<string, unknown>,
): Promise<void> {
  if (!passwordAuthEnabled(env)) throw new CommerceError('not_found', 404)
  await enforceRateLimit(db, env, request, RATE_LIMITS.passwordAuth)
  if (!validToken(data.token)) throw new CommerceError('invalid_link', 401)
  const password = validatePasswordStrength(data.password)
  const hash = await digest(data.token)
  const claim = token()

  const claimed = await sql(db, `UPDATE starter_password_resets SET consumed_by = ?
    WHERE token_hash = ? AND expires > unixepoch() AND consumed_by IS NULL
    RETURNING user_id`, claim, hash).first<{ user_id: string }>()
  if (!claimed) throw new CommerceError('invalid_link', 401)
  await assertUserActive(db, claimed.user_id)

  const hashed = await hashPassword(password)
  await db.batch([
    sql(db, `INSERT INTO starter_password_credentials(user_id, password_hash, salt, iterations, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET password_hash = excluded.password_hash,
        salt = excluded.salt, iterations = excluded.iterations, updated_at = excluded.updated_at`,
    claimed.user_id, hashed.hash, hashed.salt, hashed.iterations, now()),
    // Completing an email-delivered reset link proves ownership of the registered mailbox.
    sql(db, 'UPDATE starter_users SET email_verified = 1 WHERE id = ?', claimed.user_id),
    // Revoke all existing sessions after a password reset.
    sql(db, 'DELETE FROM starter_sessions WHERE user_id = ?', claimed.user_id),
    sql(db, 'DELETE FROM starter_password_resets WHERE user_id = ? AND token_hash <> ?', claimed.user_id, hash),
  ])
}

export async function changePassword(
  db: Database,
  env: IdentityEnv,
  request: Request,
  context: AccountContext,
  data: Record<string, unknown>,
): Promise<void> {
  if (!passwordAuthEnabled(env)) throw new CommerceError('not_found', 404)
  if (context.source !== 'session') throw new CommerceError('forbidden', 403)
  await enforceRateLimit(db, env, request, RATE_LIMITS.passwordAuth, context.userId)
  const newPassword = validatePasswordStrength(data.newPassword)

  const guard = scopeGuard(context)
  const user = await sql(db, `SELECT u.id, u.login_hash, c.password_hash, c.salt, c.iterations
    FROM starter_users u
    LEFT JOIN starter_password_credentials c ON c.user_id = u.id
    WHERE u.id = ? AND ${guard.condition}`, context.userId, ...guard.values)
    .first<{ id: string; login_hash: string; password_hash: string | null; salt: string | null; iterations: number | null }>()
  if (!user) throw new CommerceError('scope_changed', 409)
  if (user.login_hash === 'starter-local-preview-user' || user.login_hash.startsWith('google:')) {
    throw new CommerceError('email_verification_required', 400)
  }

  if (user.password_hash && user.salt && user.iterations) {
    const current = typeof data.currentPassword === 'string' ? data.currentPassword : ''
    const ok = await verifyPassword(current, {
      password_hash: user.password_hash,
      salt: user.salt,
      iterations: user.iterations,
    })
    if (!ok) throw new CommerceError('invalid_credentials', 401)
  }

  const hashed = await hashPassword(newPassword)
  const revokeOthers = data.revokeOtherSessions !== false
  const statements = [
    sql(db, `INSERT INTO starter_password_credentials(user_id, password_hash, salt, iterations, updated_at)
      SELECT ?, ?, ?, ?, ? WHERE ${guard.condition}
      ON CONFLICT(user_id) DO UPDATE SET password_hash = excluded.password_hash,
        salt = excluded.salt, iterations = excluded.iterations, updated_at = excluded.updated_at`,
    context.userId, hashed.hash, hashed.salt, hashed.iterations, now(), ...guard.values),
  ]
  if (revokeOthers) {
    statements.push(sql(db, 'DELETE FROM starter_sessions WHERE user_id = ? AND token_hash <> ?', context.userId, context.credential))
  }
  const results = await db.batch(statements) as Array<{ meta: { changes: number } }>
  if (!results[0].meta.changes) throw new CommerceError('scope_changed', 409)
}
