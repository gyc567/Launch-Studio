export interface SelectableProduct {
  sku: string
  available: boolean
}

export type RequestedSkuResolution<T extends SelectableProduct> =
  | { status: 'none' }
  | { status: 'matched'; sku: string; product: T }
  | { status: 'unavailable'; sku: string }

/**
 * Resolves the `?sku=` query parameter on `/account` against the live available catalog.
 * - Valid available SKU (non-local): highlights and pre-selects the matching offer card for confirmation.
 * - Missing, disabled, or local-preview SKU: surfaces a clear unavailable notice without silent fallback.
 */
export function resolveRequestedSku<T extends SelectableProduct>(
  rawSku: string | null | undefined,
  products: readonly T[],
  localPreview: boolean,
): RequestedSkuResolution<T> {
  const sku = typeof rawSku === 'string' ? rawSku.trim() : ''
  if (!sku) return { status: 'none' }
  if (localPreview) return { status: 'unavailable', sku }
  const match = products.find(product => product.sku === sku && product.available)
  if (!match) return { status: 'unavailable', sku }
  return { status: 'matched', sku: match.sku, product: match }
}
