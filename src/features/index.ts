const flags = import.meta.glob('./installed/*.ts', { eager: true })

export function installed(feature: string) {
  return Object.hasOwn(flags, `./installed/${feature}.ts`)
}
