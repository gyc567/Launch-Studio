import { mode, type Adapters, type BillingEnv, type Mode, type PaymentAdapter } from '../billing.ts'
import { dodoAdapter } from './dodo.ts'
import { stripeAdapter } from './stripe.ts'
import { waffoAdapter } from './waffo.ts'

export type ProviderFactory = (env: BillingEnv, environment: Mode) => PaymentAdapter | undefined

const factories = new Map<string, ProviderFactory>([
  ['stripe', (env, environment) => {
    const stripe = env.STRIPE_SECRET_KEY
    if ((env.STRIPE_ENABLED === 'true' || env.STRIPE_KEEP_EXISTING === 'true') &&
        stripe?.startsWith(environment === 'test' ? 'sk_test_' : 'sk_live_') &&
        env.STRIPE_WEBHOOK_SECRET?.startsWith('whsec_')) {
      const adapter = stripeAdapter(environment, stripe, env.STRIPE_WEBHOOK_SECRET)
      adapter.checkoutEnabled = env.STRIPE_ENABLED === 'true'
      return adapter
    }
    return undefined
  }],
  ['dodo', (env, environment) => {
    if ((env.DODO_ENABLED === 'true' || env.DODO_KEEP_EXISTING === 'true') &&
        env.DODO_API_KEY && env.DODO_WEBHOOK_SECRET && env.DODO_BUSINESS_ID) {
      const adapter = dodoAdapter(environment, env.DODO_API_KEY, env.DODO_WEBHOOK_SECRET, env.DODO_BUSINESS_ID, env)
      adapter.checkoutEnabled = env.DODO_ENABLED === 'true'
      return adapter
    }
    return undefined
  }],
  ['waffo', (env, environment) => {
    if ((env.WAFFO_ENABLED === 'true' || env.WAFFO_KEEP_EXISTING === 'true') &&
        env.WAFFO_MERCHANT_ID && env.WAFFO_PRIVATE_KEY && env.WAFFO_STORE_ID) {
      const adapter = waffoAdapter(environment, env.WAFFO_MERCHANT_ID, env.WAFFO_PRIVATE_KEY, env.WAFFO_STORE_ID, env.WAFFO_WEBHOOK_PUBLIC_KEY)
      adapter.checkoutEnabled = env.WAFFO_ENABLED === 'true'
      return adapter
    }
    return undefined
  }],
])

export function registerPaymentProvider(name: string, factory: ProviderFactory) {
  factories.set(name, factory)
}

export function adapters(env: BillingEnv): Adapters {
  const result: Adapters = {}
  const environment = mode(env)
  if (!environment || !env.COMMERCE_ORIGIN?.startsWith('https://')) return result
  for (const [name, factory] of factories.entries()) {
    const adapter = factory(env, environment)
    if (adapter) result[name] = adapter
  }
  return result
}
