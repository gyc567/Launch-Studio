import { expect, test as base } from '@playwright/test'
import { fixtureOrigin } from './fixture-ready'

export const test = base.extend({
  baseURL: async ({}, use) => { await use(fixtureOrigin()) },
  context: async ({ context, baseURL }, use) => {
    const blocked: string[] = []
    await context.route('**/*', route => {
      const target = new URL(route.request().url())
      if (target.origin === baseURL) return route.continue()
      blocked.push(target.origin)
      return route.abort()
    })
    await use(context)
    expect(blocked, 'Unexpected external requests from the isolated browser').toEqual([])
  },
})
