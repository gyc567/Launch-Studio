import { expect, type Page } from '@playwright/test'
import { fixture, seedIdentity } from '../commerce/tests/fixture.ts'
import { createTeam, inviteMember, removeMember } from '../src/commerce/accounts.ts'
import { token } from '../src/commerce/db.ts'
import { commerce } from '../src/commerce/worker.ts'
import { locales, messages } from '../src/commerce/messages.ts'
import { settingsCopy } from '../src/commerce/settings-copy.ts'
import { test } from './fixtures'
import site from '../site.config.json' with { type: 'json' }

test.skip('officialDemo' in site && site.officialDemo === true, 'Self-hosted accounts only.')

// Run the actual commerce handlers against an isolated database and an in-memory outbox.
// Context cookies travel through the browser. No requests leave the loopback fixture.
async function connect(page: Page, base: string) {
  const f = fixture()
  f.env.COMMERCE_ORIGIN = base
  f.env.COMMERCE_AGENT = 'false'
  f.sqlite.prepare('UPDATE starter_environment SET origin = ?').run(base)
  await page.context().route('**/api/commerce/**', async route => {
    const browser = route.request()
    const response = await commerce(new Request(browser.url(), {
      method: browser.method(), headers: await browser.allHeaders(), body: browser.postData(),
    }), f.env)
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() })
  })
  return f
}

type Local = ReturnType<typeof fixture>
const nameField = (page: Page) => page.locator('#profile input:not([type=checkbox])')
const currentSpace = (page: Page) => page.locator('.commerce-account-controls select')
const email = 'preview@example.test'

async function signIn(page: Page, f: Local, address = email) {
  await page.locator('input[type=email]').fill(address)
  await page.locator('input[type=email]').press('Enter')
  await expect(page.getByRole('status')).toHaveText(messages.en.sent)
  const link = new URL(f.passwordless.at(-1)!.text.split('\n\n')[1])
  await page.goto(link.href)
  await expect(page.getByRole('button', { name: messages.en.open })).toBeVisible()
  await expect.poll(() => new URL(page.url()).hash === '').toBe(true)
  await page.getByRole('button', { name: messages.en.open }).press('Enter')
}

test('sign-in, settings, actual charges, rollback and switching users in eight languages', async ({ page, baseURL }, info) => {
  test.setTimeout(90000)
  const f = await connect(page, baseURL!)
  await page.setViewportSize({ width: 1440, height: 940 })
  await page.goto('/account?lang=en')
  const login = page.locator('input[type=email]')
  await expect(login).toBeVisible()
  await expect(page.getByText(settingsCopy.en.google)).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('login-en.png') })
  await signIn(page, f)
  await expect(nameField(page)).toBeVisible()
  await expect(page.locator('#orders')).toContainText(messages.en.emptyOrders)
  await expect(page.locator('#keys')).toHaveCount(0)
  await nameField(page).fill('Studio')
  await page.locator('#profile input[type=checkbox]').press('Space')
  await page.locator('#profile button').press('Enter')
  await expect(page.locator('.commerce-warning')).toBeVisible()
  await page.screenshot({ path: info.outputPath('profile-en.png') })
  f.sqlite.exec("CREATE TRIGGER deny_change BEFORE UPDATE ON starter_preferences BEGIN SELECT RAISE(ABORT, 'offline'); END;")
  await nameField(page).fill('Unsaved')
  await page.locator('#profile button').click()
  await expect(page.locator('.commerce-note')).toContainText(messages.en.error)
  await expect(nameField(page)).toHaveValue('Studio')
  f.sqlite.exec('DROP TRIGGER deny_change')
  f.sqlite.exec(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units,
    minor_amount, currency, status, created, subscription_status)
    SELECT 'sample-order', id, personal_user, 'internal', 'stripe', 'test', 'pro-monthly', 'internal', 'subscription',
      100, 1000, 'USD', 'paid', unixepoch(), 'paused' FROM starter_accounts WHERE kind = 'personal';
    INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
      VALUES ('sample-charge', 'sample-order', 'stripe', 'test', 'internal', 'internal', 750, 'USD', 100);
    INSERT INTO starter_credit_batches(id, account_id, units, starts)
      SELECT 'sample-charge', account_id, 100, unixepoch() FROM starter_orders WHERE id = 'sample-order'`)
  await page.locator('.commerce-note button').click()
  await page.locator('#orders summary').press('Enter')
  await expect(page.locator('#orders')).toContainText('$7.50')
  await expect(page.locator('#orders')).toContainText(settingsCopy.en.paused)
  await expect(page.locator('#orders button')).toHaveCount(0)
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 })
    for (const lang of locales) {
      await page.locator('header select').selectOption(lang)
      await expect(page.locator('html')).toHaveAttribute('lang', lang)
      await expect(page.locator('#profile h2')).toHaveText(settingsCopy[lang].profile)
      await expect(page.locator('#orders')).toContainText(settingsCopy[lang].receipts)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    }
  }
  await page.locator('header select').selectOption('zh')
  await page.locator('#orders h2').click()
  await page.screenshot({ path: info.outputPath('settings-zh-390.png'), fullPage: true })
  await page.locator('header select').selectOption('en')
  await nameField(page).fill('Private draft')
  await page.getByRole('button', { name: settingsCopy.en.switchUser }).click()
  await expect(login).toHaveValue('')
  await signIn(page, f, 'another@example.test')
  await expect(nameField(page)).toHaveValue('')
  await expect(page.locator('#orders')).toContainText(messages.en.emptyOrders)
  await page.locator('.commerce-account-controls button').click()
  await expect(login).toHaveValue('')
  await signIn(page, f)
  await expect(nameField(page)).toHaveValue('Studio')
  await expect(page.locator('#orders details')).not.toHaveAttribute('open', '')
})

test('team entry, exit, remote removal and logout invalidate other tabs without rebroadcasting', async ({ page, baseURL }) => {
  test.setTimeout(90000)
  const f = await connect(page, baseURL!)
  const owner = await seedIdentity(f.sqlite, 'team-owner')
  const teamId = await createTeam(f.db, owner.context, token())
  f.sqlite.prepare('UPDATE starter_sessions SET account_id = ? WHERE token_hash = ?').run(teamId, owner.context.credential)
  const team = { ...owner.context, accountId: teamId, kind: 'team' as const }
  await page.goto('/account?lang=en')
  await signIn(page, f)
  await expect(page.locator('#orders')).toBeVisible()
  const second = await page.context().newPage()
  await second.goto('/account?lang=en')
  const join = async () => {
    const invite = await inviteMember(f.db, f.env, team, email)
    await page.locator('#teams input').fill(invite)
    await page.locator('#teams input').press('Enter')
    await expect(currentSpace(page).locator('option')).toHaveCount(2)
    await nameField(second).fill('Discard me')
    await currentSpace(page).selectOption(teamId)
    await expect(currentSpace(second)).toHaveValue(teamId)
    await expect(nameField(second)).toHaveValue('')
    await expect(second.locator('#credits, #orders')).toHaveCount(0)
  }
  await join()
  await page.getByRole('button', { name: messages.en.leave }).click()
  await expect(currentSpace(second).locator('option')).toHaveCount(1)
  await expect(second.locator('#orders')).toBeVisible()
  await join()
  await nameField(second).fill('Another draft')
  const member = f.sqlite.prepare("SELECT user_id AS id FROM starter_members WHERE role = 'member'").get()!
  await removeMember(f.db, team, member.id)
  await second.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(currentSpace(second).locator('option')).toHaveCount(1)
  await expect(nameField(second)).toHaveValue('')
  await expect(second.locator('#orders')).toBeVisible()
  await second.locator('.commerce-account-controls button').click()
  await expect(page.locator('input[type=email]')).toHaveValue('')
  await expect(page.locator('#profile')).toHaveCount(0)
  await second.close()
})

test('login returns to the product or a permitted section and invalid links are recoverable', async ({ page, baseURL }) => {
  const f = await connect(page, baseURL!)
  await page.goto('/account?lang=en&returnTo=%2F')
  await signIn(page, f)
  await expect(page).toHaveURL(baseURL! + '/')
  await page.goto('/account?lang=en')
  await page.locator('.commerce-account-controls button').click()
  await expect(page.locator('input[type=email]')).toBeVisible()
  const old = new URL(f.passwordless.at(-1)!.text.split('\n\n')[1])
  await page.goto(old.href)
  await page.getByRole('button', { name: messages.en.open }).click()
  await expect(page.locator('.commerce-note')).toContainText(messages.en.invalid)
  await expect(page.locator('input[type=email]')).toBeVisible()
  await page.goto('/account?lang=en#orders')
  await signIn(page, f)
  await expect(page.locator('#orders')).toBeVisible()
  await expect(page).toHaveURL(/#orders$/)
})

test('revoking another login and signing out removes the workspace result, editor and balance', async ({ page, baseURL }) => {
  test.setTimeout(75000)
  const f = await connect(page, baseURL!)
  await page.goto('/account?lang=en')
  await signIn(page, f)
  await expect(nameField(page)).toBeVisible()
  // Start another independent login, keeping its cookie in memory only.
  const post = (path: string, form: object) => commerce(new Request(baseURL + '/api/commerce/' + path, {
    method: 'POST', headers: { origin: baseURL!, 'Content-Type': 'application/json' }, body: JSON.stringify(form),
  }), f.env)
  await post('login', { email, language: 'en' })
  const link = new URL(f.passwordless.at(-1)!.text.split('\n\n')[1])
  const other = await post('redeem', { token: link.hash.slice(7) })
  const check = () => commerce(new Request(baseURL + '/api/commerce/account', {
    headers: { Cookie: other.headers.get('set-cookie')!.split(';')[0] },
  }), f.env)
  expect((await check()).status).toBe(200)
  await page.reload()
  await page.getByRole('button', { name: settingsCopy.en.revoke }).click()
  await expect(page.getByRole('button', { name: settingsCopy.en.revoke })).toHaveCount(0)
  expect((await check()).status).toBe(401)

  const studio = await page.context().newPage()
  await studio.route('**/api/config', route => route.fulfill({
    json: { signedIn: true, access: 'local', protected: false, analytics: null, mode: 'demo' },
  }))
  await studio.route('**/api/generate', route => route.fulfill({ json: { mode: 'demo', id: 'example', assets: [] } }))
  await studio.goto('/')
  const nav = studio.locator('#account-tools nav')
  await expect(nav).toContainText(messages.en.credits)
  await studio.locator('#brief').fill('Discard this example')
  await studio.locator('#brief').press('Control+Enter')
  await expect(studio.locator('.result')).toBeVisible()
  await page.locator('.commerce-account-controls button').click()
  await expect(nav).toBeVisible()
  await expect(nav).not.toContainText(messages.en.credits)
  await expect(studio.locator('#brief')).toHaveValue('')
  await expect(studio.locator('.result')).toHaveCount(0)
  await expect(studio.getByText('Discard this example')).toHaveCount(0)
  await studio.close()
})

test('the account page can be skipped without a mailbox, identity provider or payment channel', async ({ page, baseURL }) => {
  const f = await connect(page, baseURL!)
  f.env.COMMERCE_EMAIL = undefined
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/account?lang=zh')
  await expect(page.locator('.commerce-hint')).toBeVisible()
  await expect(page.locator('.commerce-login button, input[type=email], #orders, #credits')).toHaveCount(0)
  await page.locator('.commerce-return').press('Enter')
  await expect(page).toHaveURL(baseURL! + '/')
  expect(f.passwordless.length).toBe(0)
})

test('Turnstile resets single-use tokens on failed submit and mode switches across login and sign-up forms', async ({ page, baseURL }) => {
  test.setTimeout(60000)
  const f = fixture()
  const host = 'starter.example.test'
  const env = {
    ...f.env,
    COMMERCE_ORIGIN: baseURL!,
    COMMERCE_AGENT: 'false',
    COMMERCE_PASSWORD_AUTH: 'true',
    TURNSTILE_SITE_KEY: '0x4AAAAAA_e2e_site',
    TURNSTILE_SECRET_KEY: '0x4AAAAAA_e2e_secret',
    TURNSTILE_HOSTNAMES: host,
  }
  f.sqlite.prepare('UPDATE starter_environment SET origin = ?').run(baseURL!)

  const consumed = new Set<string>()
  const verifiedTokens: Array<{ token: string; action: string }> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { response: string }
      const match = /^ts-(login|signup)-\d+$/.exec(payload.response ?? '')
      if (!match || consumed.has(payload.response)) {
        return Response.json({ success: false, action: '', hostname: host })
      }
      consumed.add(payload.response)
      verifiedTokens.push({ token: payload.response, action: match[1]! })
      return Response.json({ success: true, action: match[1]!, hostname: host })
    }
    return origFetch(input, init)
  }) as typeof fetch

  try {
    // Seed an existing password user directly through commerce worker using a one-time signup token
    const seeded = await commerce(new Request(baseURL + '/api/commerce/auth/password/register', {
      method: 'POST',
      headers: { Origin: baseURL!, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'retry@example.test',
        password: 'ValidPassword123!',
        language: 'en',
        turnstileToken: 'ts-signup-0',
      }),
    }), env)
    expect(seeded.status).toBe(201)

    await page.addInitScript(() => {
      let seq = 0
      const widgets = new Map<string, { action: string; callback: (token: string) => void }>()
      ;(window as unknown as {
        __tsEvents: string[]
        turnstile: {
          render: (el: HTMLElement, opts: { action: string; callback: (token: string) => void }) => string
          reset: (id?: string) => void
          remove: (id?: string) => void
        }
      }).__tsEvents = []
      ;(window as unknown as { turnstile: unknown }).turnstile = {
        render(_el: HTMLElement, opts: { action: string; callback: (token: string) => void }) {
          const id = 'w-' + (++seq)
          widgets.set(id, { action: opts.action, callback: opts.callback })
          const tok = `ts-${opts.action}-${seq}`
          ;(window as unknown as { __tsEvents: string[] }).__tsEvents.push(`render:${opts.action}:${tok}`)
          queueMicrotask(() => opts.callback(tok))
          return id
        },
        reset(id?: string) {
          const entry = id ? widgets.get(id) : undefined
          if (!entry) return
          const tok = `ts-${entry.action}-${++seq}`
          ;(window as unknown as { __tsEvents: string[] }).__tsEvents.push(`reset:${entry.action}:${tok}`)
          queueMicrotask(() => entry.callback(tok))
        },
        remove(id?: string) {
          if (id) widgets.delete(id)
        },
      }
    })

    await page.context().route('**/api/commerce/**', async route => {
      const browser = route.request()
      const response = await commerce(new Request(browser.url(), {
        method: browser.method(),
        headers: await browser.allHeaders(),
        body: browser.postData(),
      }), env)
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      })
    })

    await page.goto('/account?lang=en')
    // Both email magic-link form and password login form render independent Turnstile login widgets
    await expect(page.locator('.cf-turnstile[data-action="login"]')).toHaveCount(2)

    // 1) Password login fails on wrong password -> widget automatically resets single-use token -> retry succeeds with a fresh token
    const passwordForm = page.locator('.commerce-login form').nth(1)
    await passwordForm.locator('input[name="email"]').fill('retry@example.test')
    await passwordForm.locator('input[name="password"]').fill('WrongPassword999!')
    await passwordForm.locator('button[type="submit"]').click()
    await expect(page.locator('.commerce-note')).toContainText(messages.en.error)

    await passwordForm.locator('input[name="password"]').fill('ValidPassword123!')
    await passwordForm.locator('button[type="submit"]').click()
    await expect(nameField(page)).toBeVisible()

    // Verify two distinct single-use login tokens were consumed (never replayed)
    const loginTokens = verifiedTokens.filter(v => v.action === 'login').map(v => v.token)
    expect(loginTokens.length).toBe(2)
    expect(loginTokens[0]).not.toBe(loginTokens[1])

    // 2) Sign out, switch password form to forgot (no Turnstile on password form), then switch to register (signup action)
    await page.locator('.commerce-account-controls button').click()
    await expect(page.locator('.cf-turnstile[data-action="login"]')).toHaveCount(2)
    await page.getByRole('button', { name: settingsCopy.en.forgotPassword }).click()
    await expect(page.locator('.cf-turnstile[data-action="login"]')).toHaveCount(1)
    await expect(page.locator('.cf-turnstile[data-action="signup"]')).toHaveCount(0)

    await page.getByRole('button', { name: settingsCopy.en.passwordSignUp }).click()
    await expect(page.locator('.cf-turnstile[data-action="signup"]')).toHaveCount(1)
    const registerForm = page.locator('.commerce-login form').nth(1)
    await registerForm.locator('input[name="email"]').fill('fresh-signup@example.test')
    await registerForm.locator('input[name="password"]').fill('StrongSignUp123!')
    await registerForm.locator('button[type="submit"]').click()
    await expect(nameField(page)).toBeVisible()

    // 3) Sign out and verify magic-link email login form submits its own independent login token
    await page.locator('.commerce-account-controls button').click()
    const magicForm = page.locator('.commerce-login form').nth(0)
    await magicForm.locator('input[name="email"]').fill('magic-ts@example.test')
    await magicForm.locator('button[type="submit"]').click()
    await expect(page.getByRole('status')).toHaveText(messages.en.sent)
  } finally {
    globalThis.fetch = origFetch
  }
})
